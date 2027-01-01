//! App-wide preferences stored in `app_settings`.
use crate::desktop::NotifySchedule;
use anyhow::Result;
use sqlx::{SqliteExecutor, SqlitePool};

const GMAIL_QUOTA: &str = "gmail_quota_per_minute";
const TRAY_ICON: &str = "tray_icon";
const NOTIFY_SCHEDULE: &str = "notify_schedule";
const TELEMETRY: &str = "telemetry";
const TELEMETRY_INSTALL_ID: &str = "telemetry_install_id";
const TELEMETRY_LAST_PING: &str = "telemetry_last_ping_ms";
const USAGE_REBOUND: &str = "usage_rebound";
const ASSISTANT_ENABLED: &str = "assistant_enabled";
const CALENDAR_REMINDERS: &str = "calendar_reminders";
const START_HIDDEN_UNTIL: &str = "start_hidden_until_ms";

/// The Gmail per-user limit the user entered (units per minute), if they changed it.
pub async fn gmail_quota(pool: &SqlitePool) -> Result<Option<u32>> {
    let value = sqlx::query_scalar!("SELECT value FROM app_settings WHERE key = ?", GMAIL_QUOTA)
        .fetch_optional(pool)
        .await?;
    Ok(value.and_then(|v| v.parse().ok()))
}

pub async fn set_gmail_quota(pool: &SqlitePool, per_minute: u32) -> Result<()> {
    let value = per_minute.to_string();
    sqlx::query!(
        "INSERT INTO app_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        GMAIL_QUOTA,
        value
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// Whether the menu bar / notification area icon is shown. On unless the user turned it off.
pub async fn tray_icon(pool: &SqlitePool) -> Result<bool> {
    let value = sqlx::query_scalar!("SELECT value FROM app_settings WHERE key = ?", TRAY_ICON)
        .fetch_optional(pool)
        .await?;
    Ok(value.as_deref() != Some("0"))
}

pub async fn set_tray_icon(pool: &SqlitePool, shown: bool) -> Result<()> {
    let value = if shown { "1" } else { "0" };
    sqlx::query!(
        "INSERT INTO app_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        TRAY_ICON,
        value
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// Whether the daily anonymous usage ping is sent. On unless the user turned it off.
pub async fn telemetry(pool: &SqlitePool) -> Result<bool> {
    Ok(get(pool, TELEMETRY).await?.as_deref() != Some("0"))
}

/// Turning the ping off forgets the install ID, when it last pinged and the usage counts not
/// yet sent, so turning it back on later starts a new, unrelated ID.
pub async fn set_telemetry(pool: &SqlitePool, enabled: bool) -> Result<()> {
    set(pool, TELEMETRY, if enabled { "1" } else { "0" }).await?;
    if !enabled {
        delete(pool, TELEMETRY_INSTALL_ID).await?;
        delete(pool, TELEMETRY_LAST_PING).await?;
        delete(pool, USAGE_REBOUND).await?;
        super::usage::clear(pool).await?;
    }
    Ok(())
}

/// The user's rebound shortcuts as the app last reported them (JSON `[{ id, key }]`), sent
/// with each day's usage report.
pub async fn usage_rebound(pool: &SqlitePool) -> Result<Option<String>> {
    get(pool, USAGE_REBOUND).await
}

pub async fn set_usage_rebound(pool: &SqlitePool, json: &str) -> Result<()> {
    set(pool, USAGE_REBOUND, json).await
}

/// The random install ID the ping carries, created on first use.
pub async fn telemetry_install_id(pool: &SqlitePool) -> Result<String> {
    if let Some(id) = get(pool, TELEMETRY_INSTALL_ID).await? {
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    set(pool, TELEMETRY_INSTALL_ID, &id).await?;
    Ok(id)
}

/// Ask the next launch to keep the window hidden, if it starts before `until_ms`: an update's
/// automatic restart from the tray. The deadline keeps a restart that never happened (a failed
/// install, a crash) from leaving a later launch invisible.
pub async fn set_start_hidden_until(pool: &SqlitePool, until_ms: i64) -> Result<()> {
    set(pool, START_HIDDEN_UNTIL, &until_ms.to_string()).await
}

/// Whether this launch should stay hidden (see [`set_start_hidden_until`]). Read once: the
/// request is removed either way.
pub async fn take_start_hidden(pool: &SqlitePool, now_ms: i64) -> Result<bool> {
    let until = get(pool, START_HIDDEN_UNTIL).await?;
    if until.is_some() {
        delete(pool, START_HIDDEN_UNTIL).await?;
    }
    Ok(until
        .and_then(|v| v.parse::<i64>().ok())
        .is_some_and(|until| now_ms <= until))
}

/// When the last ping was accepted (ms since the epoch).
pub async fn telemetry_last_ping(pool: &SqlitePool) -> Result<Option<i64>> {
    Ok(get(pool, TELEMETRY_LAST_PING)
        .await?
        .and_then(|v| v.parse().ok()))
}

pub async fn set_telemetry_last_ping(pool: &SqlitePool, at_ms: i64) -> Result<()> {
    set(pool, TELEMETRY_LAST_PING, &at_ms.to_string()).await
}

/// When alerts may appear. Missing or unreadable JSON reads as the default (any time).
pub async fn notify_schedule(pool: &SqlitePool) -> Result<NotifySchedule> {
    Ok(get(pool, NOTIFY_SCHEDULE)
        .await?
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default())
}

pub async fn set_notify_schedule(pool: &SqlitePool, schedule: &NotifySchedule) -> Result<()> {
    set(pool, NOTIFY_SCHEDULE, &serde_json::to_string(schedule)?).await
}

/// Whether event reminders pop up as desktop notifications. On unless the user turned it off.
pub async fn calendar_reminders(pool: &SqlitePool) -> Result<bool> {
    Ok(get(pool, CALENDAR_REMINDERS).await?.as_deref() != Some("0"))
}

pub async fn set_calendar_reminders(pool: &SqlitePool, enabled: bool) -> Result<()> {
    set(pool, CALENDAR_REMINDERS, if enabled { "1" } else { "0" }).await
}

/// Whether AI assistants may connect (the MCP server runs). Off unless the user turned it on.
pub async fn assistant_enabled(pool: &SqlitePool) -> Result<bool> {
    Ok(get(pool, ASSISTANT_ENABLED).await?.as_deref() == Some("1"))
}

pub async fn set_assistant_enabled(pool: &SqlitePool, enabled: bool) -> Result<()> {
    set(pool, ASSISTANT_ENABLED, if enabled { "1" } else { "0" }).await
}

fn assistant_allow_key(group: &str) -> String {
    format!("assistant_allow.{group}")
}

/// Whether assistants may use a group of write tools (`local_api::Permission`). Off unless the
/// user turned it on.
pub async fn assistant_allows(pool: &SqlitePool, group: &str) -> Result<bool> {
    Ok(get(pool, &assistant_allow_key(group)).await?.as_deref() == Some("1"))
}

pub async fn set_assistant_allows(pool: &SqlitePool, group: &str, allowed: bool) -> Result<()> {
    set(
        pool,
        &assistant_allow_key(group),
        if allowed { "1" } else { "0" },
    )
    .await
}

fn inbox_tabs_key(account_id: &str) -> String {
    format!("inbox_tabs.{account_id}")
}

/// The inbox tabs this account hides (their mail shows under Primary), in no particular
/// order. Anything that isn't one of [`crate::mail::OTHER_CATEGORIES`] is dropped.
pub async fn inbox_tabs(pool: &SqlitePool, account_id: &str) -> Result<Vec<String>> {
    let stored: Vec<String> = get(pool, &inbox_tabs_key(account_id))
        .await?
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default();
    Ok(stored
        .into_iter()
        .filter(|l| crate::mail::OTHER_CATEGORIES.contains(&l.as_str()))
        .collect())
}

pub async fn set_inbox_tabs(pool: &SqlitePool, account_id: &str, hidden: &[String]) -> Result<()> {
    set(
        pool,
        &inbox_tabs_key(account_id),
        &serde_json::to_string(hidden)?,
    )
    .await
}

pub async fn delete_inbox_tabs<'e>(ex: impl SqliteExecutor<'e>, account_id: &str) -> Result<()> {
    delete(ex, &inbox_tabs_key(account_id)).await
}

fn signatures_key(account_id: &str) -> String {
    format!("signatures.{account_id}")
}

/// The account's signature choices as Settings › Signatures saved them (JSON), if ever.
pub async fn signatures(pool: &SqlitePool, account_id: &str) -> Result<Option<String>> {
    get(pool, &signatures_key(account_id)).await
}

pub async fn set_signatures(pool: &SqlitePool, account_id: &str, json: &str) -> Result<()> {
    set(pool, &signatures_key(account_id), json).await
}

pub async fn delete_signatures<'e>(ex: impl SqliteExecutor<'e>, account_id: &str) -> Result<()> {
    delete(ex, &signatures_key(account_id)).await
}

/// `sync_state::progress` and migration 022 read the same keys in SQL (`'resync.' || a.id`,
/// `'resync_checked.' || a.id`); change them together.
fn resync_key(account_id: &str) -> String {
    format!("resync.{account_id}")
}

fn resync_checked_key(account_id: &str) -> String {
    format!("resync_checked.{account_id}")
}

/// Where the account's full resync (after Gmail's history expired) has got to: `None` when
/// none is in progress, else the id of the last cached message it re-read (empty when it has
/// only begun). It walks cached messages from the highest id down, so a quit or an error
/// resumes here instead of starting over. Beside it is how many cached ids are at or above
/// it, for the progress (counting them read the whole cache): slices add what they re-read,
/// and migration 022's triggers on `messages` add and remove mail cached or deleted up there.
pub async fn resync_position<'e>(
    ex: impl SqliteExecutor<'e>,
    account_id: &str,
) -> Result<Option<String>> {
    get(ex, &resync_key(account_id)).await
}

/// Start a full resync at the top of the cache, nothing re-read yet.
pub async fn start_resync<'e>(ex: impl SqliteExecutor<'e>, account_id: &str) -> Result<()> {
    let (position, checked) = (resync_key(account_id), resync_checked_key(account_id));
    sqlx::query!(
        "INSERT INTO app_settings (key, value) VALUES (?, ''), (?, '0')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        position,
        checked
    )
    .execute(ex)
    .await?;
    Ok(())
}

/// Record that the resync has re-read every cached message down to `through` (see
/// [`resync_position`]), `read` of them in this slice. Written in the transaction that
/// stores what it read.
pub async fn advance_resync<'e>(
    ex: impl SqliteExecutor<'e>,
    account_id: &str,
    through: &str,
    read: i64,
) -> Result<()> {
    let (position, checked) = (resync_key(account_id), resync_checked_key(account_id));
    let read = read.to_string();
    sqlx::query!(
        "INSERT INTO app_settings (key, value) VALUES (?, ?), (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = CASE WHEN key = ?
           THEN CAST(value AS INTEGER) + CAST(excluded.value AS INTEGER)
           ELSE excluded.value END",
        position,
        through,
        checked,
        read,
        checked
    )
    .execute(ex)
    .await?;
    Ok(())
}

/// The resync is finished (or the account starts over): forget its position and count.
pub async fn clear_resync<'e>(ex: impl SqliteExecutor<'e>, account_id: &str) -> Result<()> {
    let (position, checked) = (resync_key(account_id), resync_checked_key(account_id));
    sqlx::query!(
        "DELETE FROM app_settings WHERE key IN (?, ?)",
        position,
        checked
    )
    .execute(ex)
    .await?;
    Ok(())
}

async fn get<'e>(ex: impl SqliteExecutor<'e>, key: &str) -> Result<Option<String>> {
    Ok(
        sqlx::query_scalar!("SELECT value FROM app_settings WHERE key = ?", key)
            .fetch_optional(ex)
            .await?,
    )
}

async fn set<'e>(ex: impl SqliteExecutor<'e>, key: &str, value: &str) -> Result<()> {
    sqlx::query!(
        "INSERT INTO app_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        key,
        value
    )
    .execute(ex)
    .await?;
    Ok(())
}

async fn delete<'e>(ex: impl SqliteExecutor<'e>, key: &str) -> Result<()> {
    sqlx::query!("DELETE FROM app_settings WHERE key = ?", key)
        .execute(ex)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn start_hidden_is_read_once_and_expires() {
        let db = crate::db::test_support::TestDb::with_account("a").await;
        assert!(!take_start_hidden(&db.pool, 1_000).await.unwrap());
        set_start_hidden_until(&db.pool, 2_000).await.unwrap();
        assert!(take_start_hidden(&db.pool, 1_000).await.unwrap());
        assert!(
            !take_start_hidden(&db.pool, 1_000).await.unwrap(),
            "read once"
        );
        set_start_hidden_until(&db.pool, 2_000).await.unwrap();
        assert!(
            !take_start_hidden(&db.pool, 3_000).await.unwrap(),
            "expired"
        );
        assert!(
            !take_start_hidden(&db.pool, 1_000).await.unwrap(),
            "removed when expired"
        );
    }

    #[tokio::test]
    async fn notify_schedule_persists_and_bad_json_reads_as_default() {
        use crate::desktop::ScheduleMode;
        let db = crate::db::test_support::TestDb::with_account("a").await;
        assert_eq!(
            notify_schedule(&db.pool).await.unwrap(),
            NotifySchedule::default()
        );
        let off = NotifySchedule {
            mode: ScheduleMode::Off,
            ..Default::default()
        };
        set_notify_schedule(&db.pool, &off).await.unwrap();
        assert_eq!(notify_schedule(&db.pool).await.unwrap(), off);
        set(&db.pool, NOTIFY_SCHEDULE, "{").await.unwrap();
        assert_eq!(
            notify_schedule(&db.pool).await.unwrap(),
            NotifySchedule::default()
        );
    }

    #[tokio::test]
    async fn gmail_quota_persists() {
        let db = crate::db::test_support::TestDb::with_account("a").await;
        assert_eq!(gmail_quota(&db.pool).await.unwrap(), None);
        set_gmail_quota(&db.pool, 15_000).await.unwrap();
        set_gmail_quota(&db.pool, 12_000).await.unwrap();
        let reopened = crate::db::init_db(db.dir(), &crate::storage::test_key())
            .await
            .unwrap();
        assert_eq!(gmail_quota(&reopened).await.unwrap(), Some(12_000));
    }

    #[tokio::test]
    async fn tray_icon_defaults_on_and_persists() {
        let db = crate::db::test_support::TestDb::with_account("a").await;
        assert!(tray_icon(&db.pool).await.unwrap());
        set_tray_icon(&db.pool, false).await.unwrap();
        let reopened = crate::db::init_db(db.dir(), &crate::storage::test_key())
            .await
            .unwrap();
        assert!(!tray_icon(&reopened).await.unwrap());
        set_tray_icon(&reopened, true).await.unwrap();
        assert!(tray_icon(&reopened).await.unwrap());
    }

    #[tokio::test]
    async fn telemetry_defaults_on_and_turning_it_off_forgets_the_id() {
        let db = crate::db::test_support::TestDb::with_account("a").await;
        assert!(telemetry(&db.pool).await.unwrap());
        let id = telemetry_install_id(&db.pool).await.unwrap();
        assert_eq!(telemetry_install_id(&db.pool).await.unwrap(), id);
        set_telemetry_last_ping(&db.pool, 1234).await.unwrap();
        assert_eq!(telemetry_last_ping(&db.pool).await.unwrap(), Some(1234));

        set_telemetry(&db.pool, false).await.unwrap();
        let reopened = crate::db::init_db(db.dir(), &crate::storage::test_key())
            .await
            .unwrap();
        assert!(!telemetry(&reopened).await.unwrap());
        assert_eq!(telemetry_last_ping(&reopened).await.unwrap(), None);

        set_telemetry(&reopened, true).await.unwrap();
        assert!(telemetry(&reopened).await.unwrap());
        assert_ne!(telemetry_install_id(&reopened).await.unwrap(), id);
    }

    #[tokio::test]
    async fn assistant_defaults_off_and_persists() {
        let db = crate::db::test_support::TestDb::with_account("a").await;
        assert!(!assistant_enabled(&db.pool).await.unwrap());
        set_assistant_enabled(&db.pool, true).await.unwrap();
        let reopened = crate::db::init_db(db.dir(), &crate::storage::test_key())
            .await
            .unwrap();
        assert!(assistant_enabled(&reopened).await.unwrap());
        set_assistant_enabled(&reopened, false).await.unwrap();
        assert!(!assistant_enabled(&reopened).await.unwrap());

        assert!(!assistant_allows(&reopened, "organize").await.unwrap());
        set_assistant_allows(&reopened, "organize", true)
            .await
            .unwrap();
        assert!(assistant_allows(&reopened, "organize").await.unwrap());
        assert!(!assistant_allows(&reopened, "filters").await.unwrap());
        set_assistant_allows(&reopened, "organize", false)
            .await
            .unwrap();
        assert!(!assistant_allows(&reopened, "organize").await.unwrap());
    }

    #[tokio::test]
    async fn inbox_tabs_round_trip_and_drop_unknown() {
        let db = crate::db::test_support::TestDb::with_account("a").await;
        assert!(inbox_tabs(&db.pool, "a").await.unwrap().is_empty());
        let hidden = ["CATEGORY_SOCIAL", "CATEGORY_PERSONAL", "X"].map(String::from);
        set_inbox_tabs(&db.pool, "a", &hidden).await.unwrap();
        let reopened = crate::db::init_db(db.dir(), &crate::storage::test_key())
            .await
            .unwrap();
        assert_eq!(
            inbox_tabs(&reopened, "a").await.unwrap(),
            ["CATEGORY_SOCIAL"]
        );
        assert!(inbox_tabs(&reopened, "b").await.unwrap().is_empty());

        delete_inbox_tabs(&reopened, "a").await.unwrap();
        assert!(inbox_tabs(&reopened, "a").await.unwrap().is_empty());
    }
}
