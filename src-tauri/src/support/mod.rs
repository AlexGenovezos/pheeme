//! Send diagnostics: a scrubbed bundle of recent logs and sync state that the user uploads to
//! the developer (or saves to a file) from Settings › About. Nothing is sent unless they ask.
//! Tauri-free; the commands in `commands/support.rs` are thin adapters.

pub mod bundle;
pub mod email;
pub mod image_probe;
pub mod platform;
pub mod screenshot;
pub mod scrub;
pub mod upload;

use crate::accounts::AccountInfo;
use crate::db::{self, messages, sync_state, threads};
use crate::diagnostics::{OpenTiming, ShownOutcome, ShownTiming};
use crate::mods;
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::path::PathBuf;
use upload::UploadMeta;

/// Where bundles are uploaded; `PHEEME_DIAGNOSTICS_URL` overrides it (for testing).
pub const DIAGNOSTICS_URL: &str = "https://diagnostics.pheeme.email/v1/upload";

/// The Worker refuses uploads over 5 MB; stay under it.
pub const MAX_ZIP_BYTES: usize = 4_500_000;

/// The note is sent as typed, up to this many characters.
pub const MAX_NOTE_CHARS: usize = 2000;

/// Slowest recent opens listed in the notification email.
const HIGHLIGHTS: usize = 5;
/// Conversations that took longer than [`SLOW_SHOWN_MS`] to show, listed after them.
const SHOWN_HIGHLIGHTS: usize = 3;
const SLOW_SHOWN_MS: u64 = 1000;
/// Mods listed in the notification email, the costliest first.
const MOD_HIGHLIGHTS: usize = 3;
/// The Worker refuses a highlight longer than this.
const MAX_HIGHLIGHT_CHARS: usize = 500;

pub fn diagnostics_url() -> String {
    std::env::var("PHEEME_DIAGNOSTICS_URL").unwrap_or_else(|_| DIAGNOSTICS_URL.to_owned())
}

#[derive(Debug, thiserror::Error)]
pub enum SupportError {
    #[error("Too many diagnostics were sent recently. Please try again later.")]
    RateLimited,
    #[error("The diagnostics file is too large to send.")]
    TooLarge,
    #[error("The diagnostics service didn't accept the file (error {0}).")]
    Rejected(u16),
    /// The detail is for the log; it never carries the URL.
    #[error("Couldn't reach the diagnostics service. Check your connection and try again.")]
    Network(String),
    #[error("{0}")]
    Invalid(String),
    #[error("Couldn't save the file ({0}).")]
    Save(#[from] std::io::Error),
    #[error("Couldn't put the diagnostics together ({0}).")]
    Internal(String),
}

impl SupportError {
    pub fn code(&self) -> &str {
        match self {
            SupportError::RateLimited => "rate_limited",
            SupportError::TooLarge => "too_large",
            SupportError::Rejected(_) => "rejected",
            SupportError::Network(_) => "network",
            SupportError::Invalid(_) => "invalid_input",
            SupportError::Save(_) => "save_failed",
            SupportError::Internal(_) => "internal",
        }
    }
}

impl From<anyhow::Error> for SupportError {
    fn from(e: anyhow::Error) -> Self {
        SupportError::Internal(e.to_string())
    }
}

/// One account's sync state, without its address (accounts are told apart by position).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSummary {
    pub initial_sync_done: bool,
    pub backfill_complete: bool,
    pub messages: i64,
    pub messages_with_bodies: i64,
    pub last_synced_at: Option<i64>,
    pub threads: i64,
    pub inbox_threads: i64,
    pub unread_threads: i64,
    pub thread_label_rows: i64,
}

pub async fn account_summaries(
    db: &SqlitePool,
    accounts: &[AccountInfo],
) -> Result<Vec<AccountSummary>, SupportError> {
    let mut out = Vec::with_capacity(accounts.len());
    for account in accounts {
        let state = sync_state::get(db, &account.id).await?;
        let (messages, messages_with_bodies) = messages::body_counts(db, &account.id).await?;
        let shape = threads::mailbox_shape(db, &account.id).await?;
        out.push(AccountSummary {
            initial_sync_done: account.synced,
            backfill_complete: state.backfill_complete,
            messages,
            messages_with_bodies,
            last_synced_at: state.last_synced_at,
            threads: shape.threads,
            inbox_threads: shape.inbox_threads,
            unread_threads: shape.unread_threads,
            thread_label_rows: shape.thread_label_rows,
        });
    }
    Ok(out)
}

/// `summary.json`, less the note and reply address (the bundle adds those).
pub fn summary(
    accounts: &[AccountSummary],
    database_bytes: Option<i64>,
    quota_per_minute: u32,
    opens: &[OpenTiming],
    shown: &[ShownTiming],
    mods: Option<&mods::Report>,
) -> Value {
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "osVersion": platform::os_version(),
        "arch": std::env::consts::ARCH,
        "webview": platform::webview(),
        "generatedAt": chrono::Utc::now().to_rfc3339(),
        "accounts": accounts,
        "databaseBytes": database_bytes,
        "quotaPerMinute": quota_per_minute,
        "recentOpens": opens,
        "recentShown": shown,
        "mods": mods,
    })
}

/// The slowest recent opens, one line each, e.g.
/// `38.2 s from Gmail, 3 retries (429 rateLimitExceeded), sync busy`, then the conversations
/// slowest to show in the window, e.g.
/// `12.3 s to show, from memory: data 0.0 s, painted 0.4 s, 14 images 12.3 s (2 failed)`.
pub fn highlights(opens: &[OpenTiming], shown: &[ShownTiming]) -> Vec<String> {
    let mut lines = open_highlights(opens);
    let mut slow: Vec<&ShownTiming> = shown
        .iter()
        .filter(|t| t.total_ms > SLOW_SHOWN_MS)
        .collect();
    slow.sort_by_key(|t| std::cmp::Reverse(t.total_ms));
    lines.extend(slow.into_iter().take(SHOWN_HIGHLIGHTS).map(shown_line));
    lines
}

fn secs(ms: u64) -> String {
    format!("{:.1} s", ms as f64 / 1000.0)
}

fn shown_line(t: &ShownTiming) -> String {
    let at = |ms: Option<u64>| ms.map_or_else(|| "-".to_owned(), secs);
    let what = match t.outcome {
        ShownOutcome::Shown => "to show",
        ShownOutcome::Left => "and left before it showed",
        ShownOutcome::TimedOut => "and still not shown (gave up)",
    };
    let source = if t.from_memory {
        "from memory"
    } else {
        "from get_thread"
    };
    let mut line = format!(
        "{} {what}, {source}: data {}, painted {}",
        secs(t.total_ms),
        at(t.data_ms),
        at(t.paint_ms)
    );
    if t.images > 0 {
        line.push_str(&format!(", {} images {}", t.images, at(t.images_ms)));
        let mut why = Vec::new();
        if t.images_failed > 0 {
            why.push(format!("{} failed", t.images_failed));
        }
        if t.images_failed_http > 0 {
            why.push(format!("{} of them over plain http", t.images_failed_http));
        }
        if t.images_pending > 0 {
            why.push(format!("{} still loading", t.images_pending));
        }
        if !why.is_empty() {
            line.push_str(&format!(" ({})", why.join(", ")));
        }
    }
    line
}

fn open_highlights(opens: &[OpenTiming]) -> Vec<String> {
    let mut slowest: Vec<&OpenTiming> = opens.iter().collect();
    slowest.sort_by_key(|t| std::cmp::Reverse(t.total_ms));
    slowest
        .into_iter()
        .take(HIGHLIGHTS)
        .map(|t| {
            let source = if t.source == "gmail" {
                "Gmail"
            } else {
                t.source
            };
            let mut line = format!("{:.1} s from {source}", t.total_ms as f64 / 1000.0);
            if t.retries > 0 {
                let plural = if t.retries == 1 { "retry" } else { "retries" };
                line.push_str(&format!(", {} {plural}", t.retries));
                let why: Vec<String> = t
                    .last_status
                    .map(|s| s.to_string())
                    .into_iter()
                    .chain(t.last_reason.clone())
                    .collect();
                if !why.is_empty() {
                    line.push_str(&format!(" ({})", why.join(" ")));
                }
            }
            if t.sync_busy {
                line.push_str(", sync busy");
            }
            if t.outcome != "ok" {
                line.push_str(&format!(", failed: {}", t.outcome));
            }
            line
        })
        .collect()
}

/// The notification email's lines for mods, one per mod (the costliest [`MOD_HIGHLIGHTS`]), e.g.
/// `Mod Weather 1.2.0, running: script 4.1 s in 2.0 h (0.06%), slowest 180 ms, 2 over 100 ms, 28,800
/// messages (28,700 ticks); 40 host calls 0.1 s; 12 HTTP, 1 failed, slowest 1.2 s`. `None` is a
/// mod service that couldn't load.
pub fn mod_highlights(report: Option<&mods::Report>) -> Vec<String> {
    let Some(report) = report else {
        return vec!["Mods couldn't load (see the log)".into()];
    };
    if report.safe_mode {
        return vec![format!(
            "Mods off for this launch (--disable-mods), {} installed",
            report.mods.len()
        )];
    }
    let cost = |m: &mods::ModReport| m.usage.script_ms + m.usage.host_ms;
    let mut costliest: Vec<&mods::ModReport> = report.mods.iter().collect();
    costliest.sort_by_key(|m| std::cmp::Reverse(cost(m)));
    let uptime_ms = report.seconds_since_launch.saturating_mul(1000).max(1);
    let mut lines: Vec<String> = costliest
        .into_iter()
        .take(MOD_HIGHLIGHTS)
        .map(|m| {
            let u = &m.usage;
            // A failed upgrade puts the old version back running, its error kept.
            let state = match (&m.error, m.running, m.enabled) {
                (Some(error), true, _) => format!("running (last error: {error})"),
                (Some(error), false, _) => format!("stopped ({error})"),
                (None, true, _) => "running".into(),
                (None, false, true) => "enabled, not running".into(),
                (None, false, false) => "off".into(),
            };
            let mut line = format!("Mod {} {}, {state}", m.name, m.version);
            if u.messages > 0 {
                line.push_str(&format!(
                    ": script {} in {:.1} h ({:.2}%), slowest {} ms, {} over 100 ms, {} messages ({} ticks)",
                    secs(u.script_ms),
                    report.seconds_since_launch as f64 / 3600.0,
                    u.script_ms as f64 * 100.0 / uptime_ms as f64,
                    u.slowest_message_ms,
                    u.slow_messages,
                    u.messages,
                    u.ticks,
                ));
                let calls = u.renders + u.storage_calls + u.other_calls;
                line.push_str(&format!("; {calls} host calls {}", secs(u.host_ms)));
                if u.slow_host_calls > 0 {
                    line.push_str(&format!(" ({} slow)", u.slow_host_calls));
                }
                if u.http_requests > 0 {
                    line.push_str(&format!(
                        "; {} HTTP, {} failed, slowest {}",
                        u.http_requests,
                        u.http_failed,
                        secs(u.slowest_http_ms)
                    ));
                }
            }
            if u.stops > 0 {
                line.push_str(&format!("; stopped {}× since launch", u.stops));
            }
            line.chars().take(MAX_HIGHLIGHT_CHARS).collect()
        })
        .collect();
    let more = report.mods.len().saturating_sub(MOD_HIGHLIGHTS);
    if more > 0 {
        lines.push(format!("…and {more} more mods (summary.json)"));
    }
    lines
}

/// The notification email's line for the screenshots, e.g. `2 screenshots: 2560×1600, 1280×800`.
fn screenshot_highlight(shots: &[screenshot::Screenshot]) -> String {
    let sizes: Vec<String> = shots
        .iter()
        .map(|s| format!("{}×{}", s.width, s.height))
        .collect();
    let noun = if shots.len() == 1 {
        "screenshot"
    } else {
        "screenshots"
    };
    format!("{} {noun}: {}", shots.len(), sizes.join(", "))
}

/// What the user typed, ready to send: the note clipped to [`MAX_NOTE_CHARS`], an empty
/// reply address dropped, and anything that isn't an address refused.
fn clean_input(
    note: &str,
    reply_to: Option<&str>,
) -> Result<(String, Option<String>), SupportError> {
    let note: String = note.trim().chars().take(MAX_NOTE_CHARS).collect();
    let reply_to = reply_to.map(str::trim).filter(|r| !r.is_empty());
    if let Some(address) = reply_to {
        // Matches what the diagnostics Worker accepts: it puts the address in a Reply-To header.
        let plausible = address.len() <= 254
            && address.is_ascii()
            && !address.chars().any(|c| c.is_whitespace() || c.is_control())
            && address.split_once('@').is_some_and(|(local, domain)| {
                !local.is_empty()
                    && !domain.contains('@')
                    && domain.split('.').count() >= 2
                    && domain.split('.').all(|part| !part.is_empty())
            });
        if !plausible {
            return Err(SupportError::Invalid(
                "That doesn't look like an email address.".into(),
            ));
        }
    }
    Ok((note, reply_to.map(str::to_owned)))
}

/// Where Save writes the bundle: the path from the save dialog, as a `.zip`. The webview
/// supplies it, so it may only ever create or replace a zip.
pub fn save_path(path: &str) -> Result<PathBuf, SupportError> {
    let mut path = PathBuf::from(path);
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(SupportError::Invalid(
            "Choose where to save the file.".into(),
        ));
    }
    let is_zip = path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"));
    if !is_zip {
        path.as_mut_os_string().push(".zip");
    }
    Ok(path)
}

/// Everything the bundle is built from.
pub struct Sources<'a> {
    pub db: &'a SqlitePool,
    pub accounts: &'a [AccountInfo],
    pub quota_per_minute: u32,
    pub opens: Vec<OpenTiming>,
    pub shown: Vec<ShownTiming>,
    pub log_dir: Option<PathBuf>,
    /// The email on screen, when the user chose to include it.
    pub email: Option<email::EmailRequest>,
    /// Screenshots the user added, as the window holds them (cleaned again here).
    pub screenshots: Vec<Vec<u8>>,
    /// The installed mods and their cost; `None` when the mod service couldn't load.
    pub mods: Option<mods::Report>,
}

/// The upload's metadata and the zip. Scrubbing and zipping run off the async runtime.
pub async fn prepare(
    sources: Sources<'_>,
    note: &str,
    reply_to: Option<&str>,
) -> Result<(UploadMeta, Vec<u8>), SupportError> {
    let (note, reply_to) = clean_input(note, reply_to)?;
    // The window sends back what `prepare_screenshot` gave it, but it is cleaned again: only
    // a PNG written here ever goes in the zip.
    let shots = sources.screenshots;
    let screenshots = tokio::task::spawn_blocking(move || screenshot::clean_all(&shots))
        .await
        .map_err(|e| SupportError::Internal(e.to_string()))??;
    let summaries = account_summaries(sources.db, sources.accounts).await?;
    let database_bytes = db::database_bytes(sources.db).await.ok();
    let mut own_addresses: Vec<String> = sources.accounts.iter().map(|a| a.email.clone()).collect();
    own_addresses.extend(reply_to.clone());
    let email = match &sources.email {
        Some(request) => Some(
            email::collect(
                sources.db,
                sources.accounts,
                request,
                Some(&image_probe::client()),
            )
            .await?,
        ),
        None => None,
    };
    // A mod's name, version and error come from its package: scrubbed like the log.
    let mods = sources.mods.map(|mut report| {
        let home = std::env::home_dir();
        for m in &mut report.mods {
            for text in [&mut m.name, &mut m.version]
                .into_iter()
                .chain(m.error.as_mut())
            {
                *text = scrub::scrub(text, &own_addresses, home.as_deref());
            }
        }
        report
    });
    let mut highlights = highlights(&sources.opens, &sources.shown);
    let mut extra_files = Vec::new();
    if let Some(email) = email {
        highlights.push(email.highlight);
        extra_files = email.files;
    }
    if !screenshots.is_empty() {
        highlights.push(screenshot_highlight(&screenshots));
    }
    highlights.extend(mod_highlights(mods.as_ref()));
    let meta = UploadMeta {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        reply_to: reply_to.clone(),
        note: note.clone(),
        highlights,
    };
    let input = bundle::BundleInput {
        note,
        reply_to,
        summary: summary(
            &summaries,
            database_bytes,
            sources.quota_per_minute,
            &sources.opens,
            &sources.shown,
            mods.as_ref(),
        ),
        log_dir: sources.log_dir,
        own_addresses,
        extra_files,
        screenshots: screenshots.into_iter().map(|s| s.png).collect(),
        max_bytes: MAX_ZIP_BYTES,
    };
    let zip = tokio::task::spawn_blocking(move || bundle::build(&input))
        .await
        .map_err(|e| SupportError::Internal(e.to_string()))??;
    Ok((meta, zip))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_support::TestDb;
    use std::io::Read;

    fn timing(total_ms: u64) -> OpenTiming {
        OpenTiming {
            at_ms: 0,
            source: "gmail",
            total_ms,
            slot_wait_ms: 0,
            quota_wait_ms: 0,
            gmail_ms: 0,
            retries: 0,
            last_status: None,
            last_reason: None,
            messages_fetched: 1,
            sync_busy: false,
            outcome: "ok".into(),
        }
    }

    #[test]
    fn highlights_list_the_slowest_opens_and_why() {
        let mut slow = timing(38_200);
        slow.retries = 3;
        slow.last_status = Some(429);
        slow.last_reason = Some("rateLimitExceeded".into());
        slow.sync_busy = true;
        let mut failed = timing(900);
        failed.source = "cache";
        failed.outcome = "network".into();
        let mut opens: Vec<_> = (0..10).map(|n| timing(n * 10)).collect();
        opens.push(failed);
        opens.push(slow);

        let lines = highlights(&opens, &[]);

        assert_eq!(lines.len(), HIGHLIGHTS);
        assert_eq!(
            lines[0],
            "38.2 s from Gmail, 3 retries (429 rateLimitExceeded), sync busy"
        );
        assert_eq!(lines[1], "0.9 s from cache, failed: network");
        assert_eq!(lines[2], "0.1 s from Gmail");
    }

    fn shown(total_ms: u64) -> ShownTiming {
        ShownTiming {
            outcome: ShownOutcome::Shown,
            data_ms: Some(0),
            paint_ms: Some(40),
            total_ms,
            ..ShownTiming::default()
        }
    }

    #[test]
    fn highlights_add_conversations_slow_to_show_and_what_held_them() {
        let mut images = shown(12_300);
        images.from_memory = true;
        images.paint_ms = Some(400);
        images.images_ms = Some(12_300);
        images.images = 14;
        images.images_failed = 2;
        images.images_failed_http = 1;
        let mut left = shown(4_100);
        left.outcome = ShownOutcome::Left;
        left.data_ms = None;
        left.paint_ms = None;
        let fast = shown(300);

        let lines = highlights(&[timing(10)], &[fast, left, images]);

        assert_eq!(
            lines,
            [
                "0.0 s from Gmail",
                "12.3 s to show, from memory: data 0.0 s, painted 0.4 s, 14 images 12.3 s (2 failed, 1 of them over plain http)",
                "4.1 s and left before it showed, from get_thread: data -, painted -",
            ]
        );
    }

    fn mods_report(mods: Vec<mods::ModReport>) -> mods::Report {
        mods::Report {
            safe_mode: false,
            seconds_since_launch: 7200,
            mods,
        }
    }

    fn weather() -> mods::ModReport {
        mods::ModReport {
            id: "example.weather".into(),
            name: "Weather".into(),
            version: "1.2.0".into(),
            enabled: true,
            running: true,
            error: None,
            network_origins: 1,
            connections: 0,
            usage: mods::UsageReport {
                starts: 1,
                messages: 28_800,
                ticks: 28_700,
                script_ms: 4100,
                slowest_message_ms: 180,
                slow_messages: 2,
                renders: 30,
                storage_calls: 10,
                host_ms: 120,
                http_requests: 12,
                http_failed: 1,
                slowest_http_ms: 1200,
                ..Default::default()
            },
        }
    }

    #[test]
    fn mod_highlights_put_the_costliest_mods_first() {
        let stopped = mods::ModReport {
            id: "example.broken".into(),
            name: "Broken".into(),
            enabled: false,
            running: false,
            error: Some("Mod exceeded 120 API calls per second".into()),
            usage: mods::UsageReport {
                stops: 1,
                ..Default::default()
            },
            ..weather()
        };
        let off = mods::ModReport {
            id: "example.off".into(),
            name: "Off".into(),
            enabled: false,
            running: false,
            usage: mods::UsageReport::default(),
            ..weather()
        };
        let mut many = vec![off.clone(), stopped.clone(), weather(), off.clone()];
        many[3].name = "Off too".into();
        assert_eq!(
            mod_highlights(Some(&mods_report(many))),
            [
                "Mod Weather 1.2.0, running: script 4.1 s in 2.0 h (0.06%), slowest 180 ms, 2 over 100 ms, 28800 messages (28700 ticks); 40 host calls 0.1 s; 12 HTTP, 1 failed, slowest 1.2 s",
                "Mod Off 1.2.0, off",
                "Mod Broken 1.2.0, stopped (Mod exceeded 120 API calls per second); stopped 1× since launch",
                "…and 1 more mods (summary.json)",
            ]
        );
    }

    #[test]
    fn mod_highlights_say_when_mods_are_off_or_missing() {
        assert!(mod_highlights(Some(&mods_report(vec![]))).is_empty());
        let safe = mods::Report {
            safe_mode: true,
            ..mods_report(vec![weather()])
        };
        assert_eq!(
            mod_highlights(Some(&safe)),
            ["Mods off for this launch (--disable-mods), 1 installed"]
        );
        assert_eq!(mod_highlights(None), ["Mods couldn't load (see the log)"]);
        let restored = mods::ModReport {
            error: Some("Mod could not start: JavaScript failed".into()),
            usage: mods::UsageReport::default(),
            ..weather()
        };
        assert_eq!(
            mod_highlights(Some(&mods_report(vec![restored]))),
            ["Mod Weather 1.2.0, running (last error: Mod could not start: JavaScript failed)"]
        );
    }

    #[test]
    fn summary_lists_recent_shown_timings() {
        let value = summary(&[], None, 6000, &[], &[shown(1500)], None);
        assert_eq!(value["recentShown"][0]["totalMs"], 1500);
        assert_eq!(value["recentShown"][0]["outcome"], "shown");
    }

    #[test]
    fn input_is_clipped_and_checked() {
        let long = "x".repeat(MAX_NOTE_CHARS + 10);
        let (note, reply_to) = clean_input(&long, Some("  ")).unwrap();
        assert_eq!(note.chars().count(), MAX_NOTE_CHARS);
        assert_eq!(reply_to, None);
        assert_eq!(
            clean_input("", Some(" me@x.com ")).unwrap().1.as_deref(),
            Some("me@x.com")
        );
        for bad in [
            "me",
            "a@b@c",
            "me@x.com\r\nBcc: y@z",
            "@x.com",
            "me@localhost",
            "me@x..com",
            "jö@x.com",
        ] {
            let e = clean_input("", Some(bad)).unwrap_err();
            assert_eq!(e.code(), "invalid_input", "{bad}");
        }
    }

    #[test]
    fn saves_only_ever_write_zips() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        assert_eq!(
            save_path(&at("pheeme-diagnostics.zip")).unwrap(),
            dir.path().join("pheeme-diagnostics.zip")
        );
        assert_eq!(
            save_path(&at("report.ZIP")).unwrap(),
            dir.path().join("report.ZIP")
        );
        assert_eq!(
            save_path(&at(".bashrc")).unwrap(),
            dir.path().join(".bashrc.zip")
        );
        assert_eq!(
            save_path(&at("notes.txt")).unwrap(),
            dir.path().join("notes.txt.zip")
        );
        assert_eq!(
            save_path("relative.zip").unwrap_err().code(),
            "invalid_input"
        );
        assert_eq!(save_path("").unwrap_err().code(), "invalid_input");
    }

    #[tokio::test]
    async fn account_summaries_count_cached_bodies() {
        use crate::sync::fake::{FakeGmail, FakeMsg};
        use crate::sync::manager::SyncManager;
        use crate::sync::{MailApi, NoopEvents};
        use std::sync::Arc;

        let db = TestDb::with_account("a1").await;
        let fake = Arc::new(FakeGmail::new());
        fake.seed(FakeMsg::new("m1", "t1", &["INBOX"]));
        fake.seed(FakeMsg::new("m2", "t2", &["INBOX"]));
        let api = fake.clone();
        let sync = SyncManager::new(
            db.pool.clone(),
            Arc::new(move |_| api.clone() as Arc<dyn MailApi>),
            Arc::new(NoopEvents),
        );
        sync.engine("a1").run_initial_sync().await.unwrap();
        sqlx::query(
            "UPDATE messages SET fully_fetched = 0, body_text = NULL, body_html = NULL WHERE id = 'm2'",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let accounts: Vec<AccountInfo> = crate::db::accounts::list_accounts(&db.pool)
            .await
            .unwrap()
            .into_iter()
            .map(Into::into)
            .collect();

        let summaries = account_summaries(&db.pool, &accounts).await.unwrap();

        assert_eq!(summaries.len(), 1);
        assert!(summaries[0].initial_sync_done);
        assert_eq!(
            (summaries[0].messages, summaries[0].messages_with_bodies),
            (2, 1)
        );
        assert!(summaries[0].last_synced_at.is_some());
        assert_eq!(
            (
                summaries[0].threads,
                summaries[0].inbox_threads,
                summaries[0].unread_threads,
                summaries[0].thread_label_rows
            ),
            (2, 2, 0, 2)
        );
    }

    #[tokio::test]
    async fn prepare_summarizes_without_addresses_and_scrubs_logs() {
        let db = TestDb::with_account("a1").await;
        let accounts: Vec<AccountInfo> = crate::db::accounts::list_accounts(&db.pool)
            .await
            .unwrap()
            .into_iter()
            .map(Into::into)
            .collect();
        let logs = tempfile::tempdir().unwrap();
        std::fs::write(
            logs.path().join("pheeme.log"),
            "signed in as me@example.com, mail from bob@x.com\n",
        )
        .unwrap();

        let (meta, zip) = prepare(
            Sources {
                db: &db.pool,
                accounts: &accounts,
                quota_per_minute: 6000,
                opens: vec![timing(1500)],
                shown: vec![],
                log_dir: Some(logs.path().to_path_buf()),
                email: None,
                screenshots: vec![],
                mods: Some(mods_report(vec![mods::ModReport {
                    name: "Weather by bob@x.com".into(),
                    ..weather()
                }])),
            },
            " it hangs ",
            None,
        )
        .await
        .unwrap();

        assert_eq!(meta.note, "it hangs");
        assert_eq!(meta.reply_to, None);
        assert_eq!(meta.highlights.len(), 2);
        assert_eq!(meta.highlights[0], "1.5 s from Gmail");
        assert!(
            meta.highlights[1].starts_with("Mod Weather by <email> 1.2.0, running"),
            "{}",
            meta.highlights[1]
        );
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip)).unwrap();
        let mut text = String::new();
        archive
            .by_name("summary.json")
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        let summary: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            summary["accounts"],
            json!([{"initialSyncDone": false, "backfillComplete": false, "messages": 0,
                "messagesWithBodies": 0, "lastSyncedAt": null, "threads": 0,
                "inboxThreads": 0, "unreadThreads": 0, "threadLabelRows": 0}])
        );
        assert!(summary["databaseBytes"].as_i64().unwrap() > 0);
        assert_eq!(summary["quotaPerMinute"], 6000);
        assert_eq!(summary["recentOpens"][0]["totalMs"], 1500);
        assert_eq!(summary["note"], "it hangs");
        assert_eq!(summary["mods"]["mods"][0]["id"], "example.weather");
        assert_eq!(summary["mods"]["mods"][0]["usage"]["scriptMs"], 4100);
        assert!(!text.contains("me@example.com"), "{text}");
        let mut log = String::new();
        archive
            .by_name("logs/pheeme.log")
            .unwrap()
            .read_to_string(&mut log)
            .unwrap();
        assert_eq!(log, "signed in as me@example.com, mail from <email>\n");
    }

    #[tokio::test]
    async fn prepare_cleans_screenshots_into_the_zip_and_names_them_in_the_email() {
        use image::{DynamicImage, RgbImage};
        let db = TestDb::with_account("a1").await;
        let mut jpeg = std::io::Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(RgbImage::new(40, 25))
            .write_to(&mut jpeg, image::ImageFormat::Jpeg)
            .unwrap();
        let sources = |screenshots| Sources {
            db: &db.pool,
            accounts: &[],
            quota_per_minute: 6000,
            opens: vec![],
            shown: vec![],
            log_dir: None,
            email: None,
            screenshots,
            mods: Some(mods_report(vec![])),
        };

        let (meta, zip) = prepare(sources(vec![jpeg.into_inner()]), "", None)
            .await
            .unwrap();

        assert_eq!(meta.highlights, ["1 screenshot: 40×25"]);
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip)).unwrap();
        let mut png = Vec::new();
        archive
            .by_name("screenshots/1.png")
            .unwrap()
            .read_to_end(&mut png)
            .unwrap();
        assert!(png.starts_with(b"\x89PNG"));

        let refused = prepare(sources(vec![b"MZ\x90\x00".to_vec()]), "", None).await;
        assert_eq!(refused.unwrap_err().code(), "invalid_input");
    }
}
