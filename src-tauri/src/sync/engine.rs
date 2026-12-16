//! One account's sync: initial load, incremental sync from `history.list`, the
//! history-expiry reconcile, background backfill, and on-demand body loading.
//!
//! Every write goes through one transaction that also re-applies pending outbox ops
//! ([`outbox::rebase_threads`]), recomputes the touched threads, and confirms sends whose
//! message showed up ([`outbox::match_sends`]).

use super::api::MailApi;
use super::convert;
use super::events::{NewMail, SyncEvent, SyncEvents};
use super::outbox;
use crate::db::threads::{self, RecomputeResult};
use crate::db::{self, accounts, attachments, labels, messages, settings, sync_state};
use crate::gmail::types::{HistoryRecord, Message};
use crate::gmail::{background, GmailError, MessageFormat};
use crate::search;
use futures::stream::{self, StreamExt};
use sqlx::{SqliteConnection, SqlitePool};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

pub const INITIAL_THREADS: u32 = 50;
pub const FULL_BODY_DAYS: i64 = 180;
pub const BACKFILL_PAGE: u32 = 500;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
/// Concurrent `threads.get` calls; the client caps requests at 10 anyway.
const THREAD_FETCHES: usize = 10;
/// Messages per Gmail search page.
pub const SEARCH_PAGE: u32 = 50;
/// Messages one step of an incremental sync may touch. A longer history (a week away, Mark all
/// as read on another device) is applied in steps of about this many, each committed with the
/// cursor moved to its last record: memory and the write stay bounded, and a failure keeps
/// the steps before it.
pub const HISTORY_CHUNK: usize = 1000;
/// Cached messages a full resync re-reads per sync. Between two of them the queued changes
/// are sent and new mail is checked, so neither waits for the whole mailbox.
pub const RESYNC_CHUNK: usize = 200;

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error(transparent)]
    Gmail(#[from] GmailError),
    #[error("local cache error: {0}")]
    Db(#[from] anyhow::Error),
}

impl From<sqlx::Error> for SyncError {
    fn from(e: sqlx::Error) -> Self {
        SyncError::Db(e.into())
    }
}

impl SyncError {
    pub fn code(&self) -> &str {
        match self {
            SyncError::Gmail(e) => e.code(),
            SyncError::Db(_) => "internal",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackfillProgress {
    More,
    Done,
}

/// Whether `e` means Gmail answered but this one message can't be read: a response or a MIME
/// structure the parser doesn't understand. Asking again gives the same answer, so sync logs
/// the message and leaves it out instead of stopping at it for good. Network, server and
/// rate-limit errors are not this: they pass, and the sync is retried.
fn unreadable(account_id: &str, message_id: &str, e: &GmailError) -> bool {
    if !matches!(e, GmailError::Decode(_)) {
        return false;
    }
    tracing::warn!(account = account_id, message = message_id, error = %e, "skipping a message that can't be read");
    true
}

/// A fetched message as cache rows.
type Rows = (messages::DbMessage, Vec<attachments::DbAttachment>);

/// Batches of at least this many messages are parsed on a blocking thread: decoding a page of
/// bodies takes long enough to hold up the async runtime.
const BLOCKING_PARSE: usize = 32;

/// `msgs` as rows, leaving out (logged) the ones that can't be parsed, which every caller
/// keeps out of the cache. Each message is dropped once converted, so a page of bodies isn't
/// held twice.
fn parse_messages(
    account_id: &str,
    msgs: Vec<Message>,
    full: bool,
) -> Result<Vec<Rows>, SyncError> {
    let mut rows = Vec::with_capacity(msgs.len());
    for msg in msgs {
        match convert::message_rows(account_id, &msg, full) {
            Ok(r) => rows.push(r),
            Err(e) if unreadable(account_id, &msg.id, &e) => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(rows)
}

/// Take the labels in `deleted` off a parsed message: deleted while it was being fetched.
fn drop_labels(row: &mut messages::DbMessage, deleted: &BTreeSet<String>) {
    let mut labels = row.labels();
    let before = labels.len();
    labels.retain(|l| !deleted.contains(l));
    if labels.len() == before {
        return;
    }
    row.is_read = (!labels.iter().any(|l| l == "UNREAD")).into();
    row.is_starred = labels.iter().any(|l| l == "STARRED").into();
    row.label_ids = Some(serde_json::to_string(&labels).expect("strings serialize"));
}

/// Ids of the messages a history record mentions.
fn mentioned(record: &HistoryRecord) -> impl Iterator<Item = &str> {
    record
        .messages_added
        .iter()
        .chain(&record.messages_deleted)
        .map(|m| &m.message)
        .chain(
            record
                .labels_added
                .iter()
                .chain(&record.labels_removed)
                .map(|c| &c.message),
        )
        .map(|m| m.id.as_str())
}

/// Split history (oldest first) into runs that each mention about [`HISTORY_CHUNK`] messages.
/// Always at least one run, the last of which may be empty.
fn history_chunks(records: &[HistoryRecord]) -> Vec<&[HistoryRecord]> {
    let mut chunks = Vec::new();
    let mut start = 0;
    let mut seen: HashSet<&str> = HashSet::new();
    for (i, record) in records.iter().enumerate() {
        seen.extend(mentioned(record));
        // The cursor is committed at a run's last record, so that record needs an id.
        if seen.len() >= HISTORY_CHUNK && !record.id.is_empty() && i + 1 < records.len() {
            chunks.push(&records[start..=i]);
            start = i + 1;
            seen.clear();
        }
    }
    chunks.push(&records[start..]);
    chunks
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Cache writes of one account, serialized. The set holds messages deleted by sync while a
/// backfill may still hold an older copy (tombstones), so backfill never resurrects them.
pub type WriteLock = Arc<tokio::sync::Mutex<HashSet<String>>>;

/// Label metadata changes of one account, serialized: [`SyncEngine::sync_labels`] holds it
/// from `labels.list` through its commit, and every `LabelService` change holds it from
/// reading the cache, through its Gmail calls, to its cache write, so a sync can't commit a
/// label snapshot taken before a change that has since been cached. Sync only ever
/// `try_lock`s it (and skips the label refresh if a change holds it), so message sync never
/// waits on a label change; changes do wait for an in-flight label refresh.
///
/// Lock order: `label_lock` before `write_lock`; never take `label_lock` while holding
/// `write_lock`.
pub type LabelLock = Arc<tokio::sync::Mutex<()>>;

/// How long colours fetched with `labels.get` are trusted when `labels.list` omits them.
pub const COLOR_REFETCH: std::time::Duration = std::time::Duration::from_secs(15 * 60);
/// `labels.get` calls in flight at once while fetching colours.
const COLOR_FETCHES: usize = 4;

/// When an account last fetched label colours one by one (in memory, per launch), and the
/// clock it reads (a field so tests can move time).
pub struct ColorSync {
    last_fetch: std::sync::Mutex<Option<std::time::Instant>>,
    now: Box<dyn Fn() -> std::time::Instant + Send + Sync>,
}

impl Default for ColorSync {
    fn default() -> Self {
        Self::with_clock(std::time::Instant::now)
    }
}

impl ColorSync {
    pub fn with_clock(now: impl Fn() -> std::time::Instant + Send + Sync + 'static) -> Self {
        Self {
            last_fetch: Default::default(),
            now: Box::new(now),
        }
    }

    fn last(&self) -> Option<std::time::Instant> {
        *self.last_fetch.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn stamp(&self) {
        *self.last_fetch.lock().unwrap_or_else(|e| e.into_inner()) = Some((self.now)());
    }

    fn stale(&self) -> bool {
        self.last()
            .is_none_or(|t| (self.now)().saturating_duration_since(t) >= COLOR_REFETCH)
    }
}

/// Where one sync's time went, step by step, for the `slow sync` log line. Milliseconds; a step
/// that didn't run stays 0.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncPhases {
    /// Listing Gmail's history since the cursor (`history.list`, every page).
    pub history_ms: u64,
    pub history_pages: u32,
    pub history_records: usize,
    /// Fetching and writing the changes it listed.
    pub apply_ms: u64,
    /// The next slice of a full resync.
    pub resync_ms: u64,
    /// Refreshing labels and their counters (Gmail, then the cache).
    pub labels_ms: u64,
}

pub struct SyncEngine {
    db: SqlitePool,
    api: Arc<dyn MailApi>,
    account_id: String,
    events: Arc<dyn SyncEvents>,
    write_lock: WriteLock,
    label_lock: LabelLock,
    colors: Arc<ColorSync>,
    phases: std::sync::Mutex<SyncPhases>,
}

/// One cache write in progress: what the work handed to [`SyncEngine::write`] writes through.
pub(crate) struct CacheWrite<'a> {
    /// The write transaction (`BEGIN IMMEDIATE`), committed once the work succeeds.
    pub(crate) tx: sqlx::Transaction<'static, sqlx::Sqlite>,
    /// Messages sync deleted while a backfill may still hold an older copy (see [`WriteLock`]).
    pub(crate) tombstones: &'a mut HashSet<String>,
    engine: &'a SyncEngine,
    /// What to announce once committed: recomputed threads and confirmed sends.
    announce: Option<(RecomputeResult, Vec<String>)>,
    clear_tombstones: bool,
}

impl CacheWrite<'_> {
    /// The tail of a sync write: re-apply pending outbox ops to the `touched` threads,
    /// recompute them, and confirm sends whose message is now cached, all announced once the
    /// write commits. Returns whether any thread changed.
    pub(crate) async fn finish(&mut self, touched: &[String]) -> Result<bool, SyncError> {
        let (result, confirmed) = self.engine.finish_write(&mut self.tx, touched).await?;
        let changed = !result.is_empty();
        self.announce = Some((result, confirmed));
        Ok(changed)
    }

    /// Announce threads the work recomputed by its own rules (not through [`Self::finish`])
    /// once the write commits.
    pub(crate) fn announce(&mut self, result: RecomputeResult) {
        self.announce = Some((result, Vec::new()));
    }

    /// Empty the tombstones after the commit, before the write lock is released (the backfill
    /// has completed, so nothing can bring a deleted message back any more).
    fn clear_tombstones_after_commit(&mut self) {
        self.clear_tombstones = true;
    }
}

/// What history says should happen to one message.
#[derive(Debug, Clone)]
enum Intent {
    /// Cached; the label changes the records seen so far make to it, in order (`true` adds).
    /// Replayed onto its labels as they are when written, not as they were read here: a label
    /// deleted meanwhile must not come back.
    Labels {
        thread: String,
        changes: Vec<(String, bool)>,
    },
    /// Not cached. `new`: history added it (new mail), so it's fetched in full; otherwise
    /// only its labels changed, and it's fetched like the backfill would have.
    Fetch {
        thread: String,
        new: bool,
    },
    Delete {
        thread: String,
    },
}

impl SyncEngine {
    pub fn new(
        db: SqlitePool,
        api: Arc<dyn MailApi>,
        account_id: impl Into<String>,
        events: Arc<dyn SyncEvents>,
        write_lock: WriteLock,
    ) -> Self {
        Self {
            db,
            api,
            account_id: account_id.into(),
            events,
            write_lock,
            label_lock: Default::default(),
            colors: Default::default(),
            phases: Default::default(),
        }
    }

    /// Where this engine's syncs spent their time so far.
    pub fn phases(&self) -> SyncPhases {
        crate::lock::lock(&self.phases).clone()
    }

    fn note_phase(&self, note: impl FnOnce(&mut SyncPhases)) {
        note(&mut crate::lock::lock(&self.phases));
    }

    /// Run `step`, then add its duration with `note`, whether it succeeded or not.
    async fn timed<T>(
        &self,
        step: impl std::future::Future<Output = T>,
        note: impl FnOnce(&mut SyncPhases, u64),
    ) -> T {
        let started = std::time::Instant::now();
        let out = step.await;
        let ms = crate::diagnostics::ms_since(started);
        self.note_phase(|p| note(p, ms));
        out
    }

    /// Share the account's [`ColorSync`] (the manager does; a lone engine has its own).
    pub fn with_color_sync(mut self, colors: Arc<ColorSync>) -> Self {
        self.colors = colors;
        self
    }

    /// Share the account's [`LabelLock`] (the manager does; a lone engine has its own).
    pub fn with_label_lock(mut self, label_lock: LabelLock) -> Self {
        self.label_lock = label_lock;
        self
    }

    pub fn account_id(&self) -> &str {
        &self.account_id
    }

    /// The account's Gmail client.
    pub(crate) fn api(&self) -> &Arc<dyn MailApi> {
        &self.api
    }

    pub(super) fn db(&self) -> &SqlitePool {
        &self.db
    }

    /// The account's [`LabelLock`].
    pub(crate) fn label_lock(&self) -> &LabelLock {
        &self.label_lock
    }

    #[cfg(test)]
    pub(super) fn write_lock(&self) -> &WriteLock {
        &self.write_lock
    }

    #[cfg(test)]
    pub(super) fn set_color_sync(&mut self, colors: Arc<ColorSync>) {
        self.colors = colors;
    }

    pub(super) fn emit(&self, event: SyncEvent) {
        self.events.emit(event);
    }

    /// One write to the account's cache, the way every write goes: take the account's write
    /// lock, open a write transaction, run `work`, commit, release the lock, then announce what
    /// `work` recorded through [`CacheWrite::finish`] or [`CacheWrite::announce`]. When `work`
    /// fails nothing is committed or announced.
    ///
    /// Lock order: a caller may already hold the account's [`LabelLock`] (label changes do),
    /// never the write lock, which this takes; `work` must not take the label lock.
    pub(crate) async fn write<T>(
        &self,
        work: impl AsyncFnOnce(&mut CacheWrite<'_>) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let mut guard = self.write_lock.lock().await;
        let tx = db::begin_write(&self.db).await?;
        let mut write = CacheWrite {
            tx,
            tombstones: &mut guard,
            engine: self,
            announce: None,
            clear_tombstones: false,
        };
        let out = work(&mut write).await?;
        let CacheWrite {
            tx,
            announce,
            clear_tombstones,
            ..
        } = write;
        tx.commit().await?;
        if clear_tombstones {
            guard.clear();
        }
        drop(guard);
        if let Some((result, confirmed)) = announce {
            self.emit_write(result, confirmed);
        }
        Ok(out)
    }

    fn account(&self) -> String {
        self.account_id.clone()
    }

    /// First sync of an account: labels, then the newest Inbox threads in full.
    pub async fn run_initial_sync(&self) -> Result<(), SyncError> {
        self.emit(SyncEvent::Started {
            account_id: self.account(),
        });
        // Read the cursor before anything else: every later change is then replayed by
        // history.list, and replaying is idempotent.
        let profile = self.api.profile().await?;
        let history_id = profile.history_id;
        self.sync_labels().await?;
        let messages = self.inbox_first_page().await?;
        let rows = self.parse(messages, true).await?;

        self.write(async |w| {
            let touched = self.store_rows(&mut w.tx, &rows, true).await?;
            w.finish(&touched).await?;
            self.restart_at(&mut w.tx, &history_id, profile.messages_total)
                .await?;
            // A resync left unfinished by an account that was removed and added again.
            settings::clear_resync(&mut *w.tx, &self.account_id).await?;
            Ok(())
        })
        .await?;

        self.emit(SyncEvent::LabelsUpdated {
            account_id: self.account(),
        });
        self.emit(SyncEvent::Completed {
            account_id: self.account(),
        });
        Ok(())
    }

    /// Apply everything since the stored history id. When Gmail no longer has that history,
    /// starts a full resync instead ([`Self::begin_resync`]), which later syncs continue a
    /// slice at a time. Returns whether any thread changed.
    pub async fn run_incremental_sync(&self) -> Result<bool, SyncError> {
        Ok(self.incremental_sync(false).await?.unwrap_or(false))
    }

    /// [`Self::run_incremental_sync`] for a frequent new-mail check: when Gmail has no history
    /// since the cursor it stops after that one request, with no label refresh, and returns
    /// `None` (having done the next slice of a full resync, if one is in progress; otherwise
    /// with no write or events at all). Otherwise it syncs in full and returns whether any
    /// thread changed.
    pub async fn check_incremental_sync(&self) -> Result<Option<bool>, SyncError> {
        self.incremental_sync(true).await
    }

    async fn incremental_sync(&self, quiet_if_unchanged: bool) -> Result<Option<bool>, SyncError> {
        let account = accounts::get_account(&self.db, &self.account_id)
            .await?
            .ok_or_else(|| SyncError::Db(anyhow::anyhow!("account {} is gone", self.account_id)))?;
        let Some(start) = account.history_id else {
            self.run_initial_sync().await?;
            return Ok(Some(true));
        };

        // Read every page first: a failure while listing applies nothing.
        // Read before any history: a label gone by a write was deleted meanwhile, and a
        // `labelsAdded` record listed before then must not bring it back.
        let labels_before = self.label_ids(&self.db).await?;
        let mut records = Vec::new();
        let mut page_token: Option<String> = None;
        let listing = std::time::Instant::now();
        let latest = loop {
            self.note_phase(|p| p.history_pages += 1);
            let page = match self.api.list_history(&start, page_token.as_deref()).await {
                Ok(page) => page,
                Err(e) if e.is_history_expired() => {
                    let history_ms = crate::diagnostics::ms_since(listing);
                    self.note_phase(|p| p.history_ms += history_ms);
                    self.emit(SyncEvent::Started {
                        account_id: self.account(),
                    });
                    self.timed(
                        async {
                            self.begin_resync().await?;
                            self.resync_step().await
                        },
                        |p, ms| p.resync_ms += ms,
                    )
                    .await?;
                    self.emit(SyncEvent::LabelsUpdated {
                        account_id: self.account(),
                    });
                    self.emit(SyncEvent::Completed {
                        account_id: self.account(),
                    });
                    return Ok(Some(true));
                }
                Err(e) => {
                    let history_ms = crate::diagnostics::ms_since(listing);
                    self.note_phase(|p| p.history_ms += history_ms);
                    return Err(e.into());
                }
            };
            records.extend(page.history);
            page_token = page.next_page_token;
            if page_token.is_none() {
                break page.history_id.unwrap_or(start.clone());
            }
        };
        let history_ms = crate::diagnostics::ms_since(listing);
        self.note_phase(|p| {
            p.history_ms += history_ms;
            p.history_records += records.len();
        });
        let resyncing = settings::resync_position(&self.db, &self.account_id)
            .await?
            .is_some();
        let quiet = quiet_if_unchanged && records.is_empty();
        if quiet && !resyncing {
            return Ok(None);
        }
        self.emit(SyncEvent::Started {
            account_id: self.account(),
        });

        let mut changed = false;
        if !quiet {
            let applying = async {
                let mut changed = false;
                // Read before the writes open: hidden tabs' new mail alerts as Primary.
                let hidden_tabs = settings::inbox_tabs(&self.db, &self.account_id).await?;
                let chunks = history_chunks(&records);
                let last = chunks.len() - 1;
                for (n, chunk) in chunks.into_iter().enumerate() {
                    // A record's id is a valid place to resume from: Gmail lists what came after it.
                    let cursor = match chunk.last() {
                        Some(record) if n < last => record.id.as_str(),
                        _ => latest.as_str(),
                    };
                    changed |= self
                        .apply_history(chunk, cursor, &hidden_tabs, &labels_before)
                        .await?;
                }
                Ok::<_, SyncError>(changed)
            };
            changed |= self.timed(applying, |p, ms| p.apply_ms += ms).await?;
        }
        if resyncing {
            changed |= self
                .timed(self.resync_step(), |p, ms| p.resync_ms += ms)
                .await?;
        }
        if !quiet {
            // Labels (new ones, names, colours) are cheap to read, so refresh them each time; a
            // failure here leaves the cursor committed and heals on the next sync.
            self.timed(self.sync_labels(), |p, ms| p.labels_ms += ms)
                .await?;
            self.emit(SyncEvent::LabelsUpdated {
                account_id: self.account(),
            });
        }
        self.emit(SyncEvent::Completed {
            account_id: self.account(),
        });
        Ok((!quiet).then_some(changed))
    }

    /// Apply one run of history records and commit it with the cursor at `cursor`. Returns
    /// whether any thread changed.
    async fn apply_history(
        &self,
        records: &[HistoryRecord],
        cursor: &str,
        hidden_tabs: &[String],
        labels_before: &BTreeSet<String>,
    ) -> Result<bool, SyncError> {
        let intents = self.fold_history(records).await?;
        let fetch = |wanted: bool| -> Vec<String> {
            intents
                .iter()
                .filter(|(_, i)| matches!(i, Intent::Fetch { new, .. } if *new == wanted))
                .map(|(id, _)| id.clone())
                .collect()
        };
        let mut gone = BTreeSet::new();
        // New mail, in full.
        let mut full = self
            .fetch(&fetch(true), MessageFormat::Full, &mut gone)
            .await?;
        // Mail that isn't cached and only changed labels (archived or read elsewhere before
        // the backfill got to it) is cached now, with its current labels, as the backfill
        // would: headers first, and the body only for mail inside the body window. Leaving it
        // to the backfill isn't safe: a page it fetched before the change would be stored
        // after this sync, with the old labels and the cursor already past the change.
        let relabelled = fetch(false);
        let mut headers_only = Vec::new();
        if !relabelled.is_empty() {
            let cutoff = now_ms() - FULL_BODY_DAYS * DAY_MS;
            let mut recent = Vec::new();
            for msg in self
                .fetch(&relabelled, MessageFormat::Metadata, &mut gone)
                .await?
            {
                if msg.internal_date_ms().is_none_or(|d| d >= cutoff) {
                    recent.push(msg.id);
                } else {
                    headers_only.push(msg);
                }
            }
            if !recent.is_empty() {
                full.extend(self.fetch(&recent, MessageFormat::Full, &mut gone).await?);
            }
        }
        // Parsed before the write opens: decoding bodies under the write lock kept every
        // other write waiting.
        let mut full = self.parse(full, true).await?;
        let mut headers_only = self.parse(headers_only, false).await?;

        let (changed, new_mail) = self
            .write(async |w| {
                // Tombstones only matter while a backfill can still bring the message back; it
                // clears them when it completes, so after that they would pile up for good.
                let backfilling = !sync_state::get(&mut *w.tx, &self.account_id)
                    .await?
                    .backfill_complete;
                // Only history additions can notify. Check cache membership under the same write
                // lock as the cursor commit: initial sync, search, backfill, label changes and
                // replay stay silent.
                let added_ids: Vec<String> = records
                    .iter()
                    .flat_map(|r| &r.messages_added)
                    .map(|m| m.message.id.clone())
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect();
                let known = messages::existing_ids(&mut w.tx, &self.account_id, &added_ids).await?;
                let deleted = self.deleted_since(&mut w.tx, labels_before).await?;
                let relabelled: Vec<String> = intents
                    .iter()
                    .filter(
                        |(_, i)| matches!(i, Intent::Labels { changes, .. } if !changes.is_empty()),
                    )
                    .map(|(id, _)| id.clone())
                    .collect();
                let live = messages::label_map(&mut w.tx, &self.account_id, &relabelled).await?;
                let mut touched: Vec<String> = Vec::new();
                for (id, intent) in &intents {
                    match intent {
                        Intent::Delete { thread } => {
                            messages::delete_message(&mut *w.tx, &self.account_id, id).await?;
                            if backfilling {
                                w.tombstones.insert(id.clone());
                            }
                            touched.push(thread.clone());
                        }
                        Intent::Fetch { thread, .. } if gone.contains(id) => {
                            messages::delete_message(&mut *w.tx, &self.account_id, id).await?;
                            if backfilling {
                                w.tombstones.insert(id.clone());
                            }
                            touched.push(thread.clone());
                        }
                        Intent::Labels { thread, changes } if !changes.is_empty() => {
                            // Not cached any more (deleted meanwhile): nothing to change.
                            let Some((_, labels)) = live.get(id) else {
                                continue;
                            };
                            let mut labels = labels.clone();
                            for (l, adding) in changes {
                                labels.retain(|x| x != l);
                                if *adding && !deleted.contains(l) {
                                    labels.push(l.clone());
                                }
                            }
                            messages::set_labels(&mut w.tx, &self.account_id, id, &labels).await?;
                            touched.push(thread.clone());
                        }
                        Intent::Fetch { thread, .. } => touched.push(thread.clone()),
                        Intent::Labels { .. } => {}
                    }
                }
                if !deleted.is_empty() {
                    for (row, _) in full.iter_mut().chain(headers_only.iter_mut()) {
                        drop_labels(row, &deleted);
                    }
                }
                touched.extend(self.store_rows(&mut w.tx, &full, true).await?);
                touched.extend(self.store_rows(&mut w.tx, &headers_only, false).await?);
                let changed = w.finish(&touched).await?;
                // The alert comes from the parsed message, with its labels as cached now
                // (re-based queued changes may have archived or read it); its body stays unread.
                let new_ids: Vec<String> = added_ids
                    .into_iter()
                    .filter(|id| !known.contains(id))
                    .collect();
                let mut new_mail = Vec::new();
                if !new_ids.is_empty() {
                    // Only this write's rows can have cached them.
                    let live = messages::label_map(&mut w.tx, &self.account_id, &new_ids).await?;
                    let parsed: HashMap<&str, &messages::DbMessage> = full
                        .iter()
                        .chain(&headers_only)
                        .map(|(row, _)| (row.id.as_str(), row))
                        .collect();
                    for id in &new_ids {
                        // Not cached: gone from Gmail, or unreadable.
                        if let (Some((_, labels)), Some(row)) =
                            (live.get(id), parsed.get(id.as_str()))
                        {
                            new_mail.extend(NewMail::with_labels(row, labels, hidden_tabs));
                        }
                    }
                }
                accounts::update_history_id(&mut *w.tx, &self.account_id, cursor, now_ms() / 1000)
                    .await?;
                sync_state::touch(&mut w.tx, &self.account_id, now_ms()).await?;
                Ok((changed, new_mail))
            })
            .await?;

        if !new_mail.is_empty() {
            self.emit(SyncEvent::NewMail {
                account_id: self.account(),
                messages: new_mail,
            });
        }
        Ok(changed)
    }

    /// Fetch messages for a sync write. Ids Gmail no longer has go to `gone`. A message whose
    /// answer can't be decoded is asked for once more, then logged and left out; any other
    /// failure fails the fetch.
    async fn fetch(
        &self,
        ids: &[String],
        format: MessageFormat,
        gone: &mut BTreeSet<String>,
    ) -> Result<Vec<Message>, SyncError> {
        let mut fetched = Vec::new();
        let mut again = Vec::new();
        for (id, result) in self.api.batch_get_messages(ids, format).await {
            match result {
                Ok(msg) => fetched.push(msg),
                Err(e) if e.is_not_found() => {
                    gone.insert(id);
                }
                Err(GmailError::Decode(_)) => again.push(id),
                Err(e) => return Err(e.into()),
            }
        }
        if again.is_empty() {
            return Ok(fetched);
        }
        for (id, result) in self.api.batch_get_messages(&again, format).await {
            match result {
                Ok(msg) => fetched.push(msg),
                Err(e) if e.is_not_found() => {
                    gone.insert(id);
                }
                Err(e) if unreadable(&self.account_id, &id, &e) => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(fetched)
    }

    /// Reduce history records, in order, to one intent per message.
    async fn fold_history(
        &self,
        records: &[HistoryRecord],
    ) -> Result<BTreeMap<String, Intent>, SyncError> {
        let mentioned: Vec<String> = records
            .iter()
            .flat_map(mentioned)
            .map(str::to_owned)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let mut conn = self.db.acquire().await?;
        let cached = messages::label_map(&mut conn, &self.account_id, &mentioned).await?;
        drop(conn);

        let mut intents: BTreeMap<String, Intent> = BTreeMap::new();
        let current = |intents: &BTreeMap<String, Intent>, id: &str, thread: &str| {
            intents
                .get(id)
                .cloned()
                .unwrap_or_else(|| match cached.get(id) {
                    Some((t, _)) => Intent::Labels {
                        thread: t.clone(),
                        changes: Vec::new(),
                    },
                    None => Intent::Fetch {
                        thread: thread.to_owned(),
                        new: false,
                    },
                })
        };
        for record in records {
            for m in &record.messages_added {
                let msg = &m.message;
                intents.insert(
                    msg.id.clone(),
                    Intent::Fetch {
                        thread: msg.thread_id.clone(),
                        new: true,
                    },
                );
            }
            for m in &record.messages_deleted {
                let msg = &m.message;
                let thread = match current(&intents, &msg.id, &msg.thread_id) {
                    Intent::Labels { thread, .. } => thread,
                    _ => msg.thread_id.clone(),
                };
                intents.insert(msg.id.clone(), Intent::Delete { thread });
            }
            for (change, adding) in record
                .labels_added
                .iter()
                .map(|c| (c, true))
                .chain(record.labels_removed.iter().map(|c| (c, false)))
            {
                let msg = &change.message;
                let next = match current(&intents, &msg.id, &msg.thread_id) {
                    Intent::Labels {
                        thread,
                        mut changes,
                    } => {
                        changes.extend(change.label_ids.iter().map(|l| (l.clone(), adding)));
                        Intent::Labels { thread, changes }
                    }
                    other => other,
                };
                intents.insert(msg.id.clone(), next);
            }
        }
        Ok(intents)
    }

    /// History is gone (the app was closed for about a week): rebuild against Gmail while
    /// keeping what's cached, in one go. Sync itself does this a slice per sync instead
    /// ([`Self::begin_resync`], then [`Self::resync_step`]).
    pub async fn run_full_resync(&self) -> Result<(), SyncError> {
        self.emit(SyncEvent::Started {
            account_id: self.account(),
        });
        self.begin_resync().await?;
        while settings::resync_position(&self.db, &self.account_id)
            .await?
            .is_some()
        {
            self.resync_step().await?;
        }
        self.emit(SyncEvent::LabelsUpdated {
            account_id: self.account(),
        });
        self.emit(SyncEvent::Completed {
            account_id: self.account(),
        });
        Ok(())
    }

    /// Start a full resync: the fresh Inbox page is cached and shown at once, the cursor moves
    /// to Gmail's current history id (so new mail and other devices' changes sync as usual
    /// from here on), the backfill starts over to pick up mail that arrived meanwhile, and
    /// the resync's position is set to the top of the cache, all in one write.
    ///
    /// Every cached message is then re-read by [`Self::resync_step`]. Until one is, it shows
    /// its labels from before the gap; that is safe with the cursor already moved because a
    /// re-read message carries its labels as of the read, later changes to it are in history
    /// after a cursor that was current before the read, and replaying label changes onto a
    /// state that already has them changes nothing.
    async fn begin_resync(&self) -> Result<(), SyncError> {
        // Read the cursor before anything else, as the initial sync does.
        let profile = self.api.profile().await?;
        self.sync_labels().await?;
        let inbox = self.inbox_first_page().await?;
        let rows = self.parse(inbox, true).await?;

        self.write(async |w| {
            let touched = self.store_rows(&mut w.tx, &rows, true).await?;
            w.finish(&touched).await?;
            self.restart_at(&mut w.tx, &profile.history_id, profile.messages_total)
                .await?;
            settings::start_resync(&mut *w.tx, &self.account_id).await?;
            Ok(())
        })
        .await?;
        tracing::info!(account = %self.account_id, "Gmail's history expired; re-reading the cached mail");
        Ok(())
    }

    /// The next slice of a full resync: re-read the labels of up to [`RESYNC_CHUNK`] cached
    /// messages (highest id first), drop the ones Gmail no longer has, and commit that with
    /// the new position, so an error or a quit resumes here. Does nothing when no resync is
    /// in progress. Returns whether any thread changed.
    ///
    /// Must not run alongside an incremental sync of the same account (the manager's run lock
    /// sees to that): a slice writes labels it read a moment ago, which must not be older
    /// than what a sync has applied since.
    pub(crate) async fn resync_step(&self) -> Result<bool, SyncError> {
        let Some(position) = settings::resync_position(&self.db, &self.account_id).await? else {
            return Ok(false);
        };
        let below = Some(position.as_str()).filter(|p| !p.is_empty());
        let ids =
            messages::ids_below(&self.db, &self.account_id, below, RESYNC_CHUNK as i64).await?;
        let labels_before = self.label_ids(&self.db).await?;
        let mut fresh = Vec::new();
        let mut gone = Vec::new();
        // One failed read (usually a rate limit) keeps what the others returned: their labels
        // are stored, the position stays, and the retry re-reads only this slice.
        let mut failure = None;
        if !ids.is_empty() {
            for (id, result) in self
                .api
                .batch_get_messages(&ids, MessageFormat::Minimal)
                .await
            {
                match result {
                    Ok(msg) => fresh.push(msg),
                    Err(e) if e.is_not_found() => gone.push(id),
                    Err(e) if unreadable(&self.account_id, &id, &e) => {}
                    Err(e) => {
                        failure.get_or_insert(e);
                    }
                }
            }
        }

        let (changed, done) = self
            .write(async |w| {
                let backfilling = !sync_state::get(&mut *w.tx, &self.account_id)
                    .await?
                    .backfill_complete;
                // As cached now, under the write lock: only real differences are written, so
                // only threads that changed are rebased, recomputed and announced.
                let cached = messages::label_map(&mut w.tx, &self.account_id, &ids).await?;
                let deleted = self.deleted_since(&mut w.tx, &labels_before).await?;
                let mut touched = Vec::new();
                for msg in &mut fresh {
                    let Some((thread, labels)) = cached.get(&msg.id) else {
                        continue;
                    };
                    msg.label_ids.retain(|l| !deleted.contains(l));
                    let same = labels.len() == msg.label_ids.len()
                        && labels.iter().all(|l| msg.label_ids.contains(l));
                    if !same
                        && messages::set_labels(
                            &mut w.tx,
                            &self.account_id,
                            &msg.id,
                            &msg.label_ids,
                        )
                        .await?
                    {
                        touched.push(thread.clone());
                    }
                }
                for id in &gone {
                    let Some((thread, _)) = cached.get(id) else {
                        continue;
                    };
                    messages::delete_message(&mut *w.tx, &self.account_id, id).await?;
                    if backfilling {
                        w.tombstones.insert(id.clone());
                    }
                    touched.push(thread.clone());
                }
                let changed = w.finish(&touched).await?;
                let done = failure.is_none() && ids.len() < RESYNC_CHUNK;
                if done {
                    settings::clear_resync(&mut *w.tx, &self.account_id).await?;
                } else if let (None, Some(last)) = (&failure, ids.last()) {
                    // What the cursor now passes, as cached under the write lock: those Gmail
                    // no longer has are gone, and mail the backfill cached in this range while
                    // the slice read from Gmail is counted too (the triggers saw the old cursor).
                    let read =
                        messages::count_from(&mut *w.tx, &self.account_id, last, below).await?;
                    settings::advance_resync(&mut *w.tx, &self.account_id, last, read).await?;
                }
                Ok((changed, done))
            })
            .await?;
        if done {
            tracing::info!(account = %self.account_id, "cached mail re-read after Gmail's history expired");
        }

        match failure {
            Some(e) => Err(e.into()),
            None => Ok(changed),
        }
    }

    /// One page of the background walk over the whole mailbox (newest first). Bodies are
    /// fetched until the walk passes [`FULL_BODY_DAYS`]; metadata only after that.
    pub async fn backfill_step(&self) -> Result<BackfillProgress, SyncError> {
        let state = sync_state::get(&self.db, &self.account_id).await?;
        if state.backfill_complete {
            return Ok(BackfillProgress::Done);
        }
        // Accounts upgraded during a backfill have no saved mailbox size yet.
        let total = if sync_state::mailbox_total(&self.db, &self.account_id)
            .await?
            .is_none()
        {
            Some(background(self.api.profile()).await?.messages_total)
        } else {
            None
        };
        let page = background(
            self.api
                .list_messages(state.backfill_page_token.as_deref(), BACKFILL_PAGE),
        )
        .await?;
        let ids: Vec<String> = page.messages.iter().map(|m| m.id.clone()).collect();
        let mut conn = self.db.acquire().await?;
        let cached = messages::existing_ids(&mut conn, &self.account_id, &ids).await?;
        drop(conn);
        let wanted: Vec<String> = ids
            .iter()
            .filter(|id| !cached.contains(*id))
            .cloned()
            .collect();
        let full = !state.backfill_bodies_done;
        let format = if full {
            MessageFormat::Full
        } else {
            MessageFormat::Metadata
        };
        let mut fetched = Vec::new();
        // One failed fetch (usually a rate limit) mustn't throw away the rest of the page:
        // what arrived is saved, the page stays current, and the retry skips cached ids.
        let mut failure = None;
        for (id, result) in background(self.api.batch_get_messages(&wanted, format)).await {
            match result {
                Ok(msg) => fetched.push(msg),
                Err(e) if e.is_not_found() => {}
                // Left out, so the page completes and the walk moves on.
                Err(e) if unreadable(&self.account_id, &id, &e) => {}
                Err(e) => {
                    failure.get_or_insert(e);
                }
            }
        }

        let mut fetched = self.parse(fetched, full).await?;

        // `None` when the page is stale; otherwise whether the walk is complete.
        let saved = self
            .write(async |w| {
                // A reset (initial sync or reconcile) while this page was in flight makes it
                // stale. Nothing has been written yet, so the commit leaves the cache as it is.
                let now_state = sync_state::get(&mut *w.tx, &self.account_id).await?;
                if now_state.backfill_generation != state.backfill_generation {
                    return Ok(None);
                }
                if let Some(total) = total {
                    sync_state::set_mailbox_total(&mut w.tx, &self.account_id, total).await?;
                }
                let mut touched = Vec::new();
                let mut oldest = messages::oldest_date(&mut w.tx, &self.account_id, &ids).await?;
                // Taken, so each page's rows are gone before the threads are recomputed.
                for (row, atts) in std::mem::take(&mut fetched) {
                    // Checked under the write lock, right before inserting: sync may have deleted
                    // this message after we fetched it.
                    if w.tombstones.contains(&row.id) {
                        continue;
                    }
                    oldest = match (oldest, row.date) {
                        (Some(a), Some(b)) => Some(a.min(b)),
                        (a, b) => a.or(b),
                    };
                    self.insert_absent(&mut w.tx, &row, &atts, &mut touched)
                        .await?;
                }
                w.finish(&touched).await?;
                if failure.is_some() {
                    // Keep the page token and flags: the page isn't done.
                    return Ok(Some(false));
                }
                let cutoff = now_ms() - FULL_BODY_DAYS * DAY_MS;
                let bodies_done = state.backfill_bodies_done || oldest.is_some_and(|d| d < cutoff);
                let next = page.next_page_token.as_deref();
                let complete = next.is_none();
                sync_state::save_backfill(&mut w.tx, &self.account_id, next, bodies_done, complete)
                    .await?;
                if complete {
                    w.clear_tombstones_after_commit();
                }
                Ok(Some(complete))
            })
            .await?;
        let Some(complete) = saved else {
            return Ok(BackfillProgress::More);
        };
        if let Some(e) = failure {
            return Err(e.into());
        }
        Ok(if complete {
            BackfillProgress::Done
        } else {
            BackfillProgress::More
        })
    }

    /// Fetch bodies the cache doesn't have yet for one thread (older mail outside the
    /// body window). Labels and flags are left to sync and the outbox.
    pub async fn load_thread_bodies(&self, thread_id: &str) -> Result<(), SyncError> {
        self.load_thread_bodies_with_priority(thread_id, false)
            .await
    }

    pub async fn load_thread_bodies_with_priority(
        &self,
        thread_id: &str,
        preload: bool,
    ) -> Result<(), SyncError> {
        let ids = messages::unfetched_in_thread(&self.db, &self.account_id, thread_id).await?;
        if ids.is_empty() {
            return Ok(());
        }
        let mut messages = Vec::new();
        let results = if preload {
            background(self.api.batch_get_messages(&ids, MessageFormat::Full)).await
        } else {
            self.api.batch_get_messages(&ids, MessageFormat::Full).await
        };
        for (id, result) in results {
            match result {
                Ok(msg) => messages.push(msg),
                Err(e) if e.is_not_found() => {}
                Err(e) if unreadable(&self.account_id, &id, &e) => {}
                Err(e) => return Err(e.into()),
            }
        }
        // One that can't be parsed stays without a body; the rest get theirs.
        let fetched = self.parse(messages, true).await?;
        // Nothing changed (the messages are gone from Gmail; sync removes them): no event,
        // so an open view that refreshes on `messages_updated` doesn't ask again in a loop.
        if fetched.is_empty() {
            return Ok(());
        }
        // Only bodies change: the threads are recomputed, with no outbox ops to re-apply and no
        // sends to confirm.
        self.write(async |w| {
            for (row, atts) in &fetched {
                messages::set_body(&mut w.tx, row).await?;
                attachments::replace_for_message(&mut w.tx, &self.account_id, &row.id, atts)
                    .await?;
            }
            let result =
                threads::recompute_threads(&mut w.tx, &self.account_id, &[thread_id.to_owned()])
                    .await?;
            // A preload's caller gets the bodies in its answer. Announcing them would make the
            // app evict that answer and reload the list for every thread preloaded cold.
            if !preload {
                w.announce(result);
            }
            Ok(())
        })
        .await
    }

    /// One page of a Gmail search. Threads with matches the cache doesn't have yet are
    /// fetched in full and cached like backfill does (backfill skips cached messages, so
    /// they get their bodies now). Returns the matching thread ids in Gmail's order
    /// (newest first) and the next page token.
    pub async fn search_gmail(
        &self,
        q: &str,
        page_token: Option<&str>,
    ) -> Result<(Vec<String>, Option<String>), SyncError> {
        let (q, spam_trash) = search::gmail_query(q);
        let page = self
            .api
            .search_messages(&q, spam_trash, page_token, SEARCH_PAGE)
            .await?;
        let ids: Vec<String> = page.messages.iter().map(|m| m.id.clone()).collect();
        let mut conn = self.db.acquire().await?;
        let cached = messages::existing_ids(&mut conn, &self.account_id, &ids).await?;
        drop(conn);
        let mut thread_ids = Vec::new();
        let mut missing = Vec::new();
        for m in &page.messages {
            if !thread_ids.contains(&m.thread_id) {
                thread_ids.push(m.thread_id.clone());
            }
            if !cached.contains(&m.id) && !missing.contains(&m.thread_id) {
                missing.push(m.thread_id.clone());
            }
        }
        if missing.is_empty() {
            return Ok((thread_ids, page.next_page_token));
        }

        let results: Vec<_> = stream::iter(missing)
            .map(|id| async move { self.api.get_thread(&id, MessageFormat::Full).await })
            .buffer_unordered(THREAD_FETCHES)
            .collect()
            .await;
        let mut fetched = Vec::new();
        for result in results {
            match result {
                Ok(thread) => fetched.extend(thread.messages),
                Err(e) if e.is_not_found() => {}
                Err(e) => return Err(e.into()),
            }
        }

        let fetched = self.parse(fetched, true).await?;

        self.write(async |w| {
            let mut touched = Vec::new();
            for (row, atts) in &fetched {
                // Sync may have deleted it since; don't bring it back.
                if w.tombstones.contains(&row.id) {
                    continue;
                }
                self.insert_absent(&mut w.tx, row, atts, &mut touched)
                    .await?;
            }
            w.finish(&touched).await?;
            Ok(())
        })
        .await?;
        Ok((thread_ids, page.next_page_token))
    }

    /// The account's labels, as `labels.list` has them.
    /// Skipped while a label change holds `label_lock`: message sync never waits on one, the
    /// change writes its own result to the cache, and the next sync refreshes labels.
    pub(crate) async fn sync_labels(&self) -> Result<(), SyncError> {
        let Ok(held) = self.label_lock.try_lock() else {
            tracing::debug!(account = %self.account_id, "label change in progress; label refresh skipped");
            return Ok(());
        };
        self.refresh_labels(&held).await
    }

    /// [`Self::sync_labels`] for a caller that already holds `label_lock` (`held`).
    pub(crate) async fn refresh_labels(
        &self,
        _held: &tokio::sync::MutexGuard<'_, ()>,
    ) -> Result<(), SyncError> {
        let list = self.api.list_labels().await?;
        if list.is_empty() {
            // Gmail always lists its system labels. An empty answer is a fault, and taking it
            // at its word would strip every label from the cache.
            tracing::warn!(account = %self.account_id, "Gmail listed no labels; label refresh skipped");
            return Ok(());
        }
        // No `labels.get` for Inbox's and the tabs' counters: the window and the assistants
        // count conversations from the cache (`label_thread_counts`, `inbox_unread_counts`), so
        // those six requests on every sync went unread.
        let mut rows: Vec<_> = list
            .iter()
            .map(|l| convert::to_db_label(&self.account_id, l))
            .collect();
        self.fill_missing_colors(&mut rows).await?;
        let mut tx = db::begin_write(&self.db).await?;
        let purged = labels::replace_labels(&mut tx, &self.account_id, &rows).await?;
        let result = threads::recompute_threads(&mut tx, &self.account_id, &purged).await?;
        tx.commit().await?;
        if !result.is_empty() {
            self.emit(SyncEvent::messages_updated(&self.account_id, result));
        }
        Ok(())
    }

    /// `labels.list` sometimes omits colours. When it returns user labels and none has one,
    /// fetch each with `labels.get` (a few at a time) if this launch hasn't yet, the set of
    /// user labels (ids or names) differs from the cache, or the last fetch is 15 minutes
    /// old; otherwise carry the cached colours over so the refresh doesn't wipe them.
    async fn fill_missing_colors(&self, rows: &mut [labels::DbLabel]) -> Result<(), SyncError> {
        let is_user = |l: &labels::DbLabel| l.label_type == "user";
        let any_user = rows.iter().any(is_user);
        if !any_user
            || rows
                .iter()
                .any(|l| is_user(l) && l.color_background.is_some())
        {
            return Ok(());
        }
        let cached: std::collections::HashMap<String, labels::DbLabel> =
            labels::get_labels(&self.db, &self.account_id)
                .await?
                .into_iter()
                .filter(is_user)
                .map(|l| (l.id.clone(), l))
                .collect();
        let same_set = cached.len() == rows.iter().filter(|l| is_user(l)).count()
            && rows
                .iter()
                .filter(|l| is_user(l))
                .all(|l| cached.get(&l.id).is_some_and(|c| c.name == l.name));
        let fetch = !same_set || self.colors.stale();
        let ids: Vec<String> = rows
            .iter()
            .filter(|l| is_user(l))
            .map(|l| l.id.clone())
            .collect();
        let mut fetched = Vec::new();
        if fetch {
            for chunk in ids.chunks(COLOR_FETCHES) {
                let results =
                    futures::future::join_all(chunk.iter().map(|id| self.api.get_label(id))).await;
                fetched.extend(chunk.iter().zip(results));
            }
        }
        let mut failed = false;
        let mut colors = std::collections::HashMap::new();
        for (id, result) in fetched {
            match result {
                Ok(label) => {
                    if let Some(c) = label.color {
                        colors.insert(id.clone(), (c.background_color, c.text_color));
                    }
                }
                // Deleted since the list: nothing to colour.
                Err(e) if e.is_not_found() => {}
                Err(e) => {
                    tracing::warn!(account = %self.account_id, label = %id, error = %e, "couldn't fetch a label colour");
                    failed = true;
                }
            }
        }
        if fetch && !failed {
            self.colors.stamp();
        }
        for row in rows.iter_mut().filter(|l| is_user(l)) {
            let fresh = fetch.then(|| colors.remove(&row.id)).flatten();
            let (bg, text) = match fresh {
                Some((bg, text)) => (Some(bg), Some(text)),
                // Not fetched, or the fetch failed: keep what the cache has.
                None if !fetch || failed => cached
                    .get(&row.id)
                    .map(|c| (c.color_background.clone(), c.color_text.clone()))
                    .unwrap_or((None, None)),
                None => (None, None),
            };
            row.color_background = bg;
            row.color_text = text;
        }
        Ok(())
    }

    /// The newest Inbox threads, every message in full.
    async fn inbox_first_page(&self) -> Result<Vec<Message>, SyncError> {
        let list = self
            .api
            .list_threads("INBOX", None, INITIAL_THREADS)
            .await?;
        let results: Vec<_> = stream::iter(list.threads)
            .map(|t| async move { self.api.get_thread(&t.id, MessageFormat::Full).await })
            .buffer_unordered(THREAD_FETCHES)
            .collect()
            .await;
        let mut messages = Vec::new();
        for result in results {
            match result {
                Ok(thread) => messages.extend(thread.messages),
                Err(e) if e.is_not_found() => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(messages)
    }

    /// Stores a fetched message the cache doesn't hold yet, with its attachments, and notes its
    /// thread. One that is already cached is left as it is.
    async fn insert_absent(
        &self,
        tx: &mut SqliteConnection,
        row: &messages::DbMessage,
        atts: &[attachments::DbAttachment],
        touched: &mut Vec<String>,
    ) -> Result<(), SyncError> {
        if messages::insert_message_if_absent(tx, row).await? {
            // A message that wasn't cached has no attachment rows to replace.
            if !atts.is_empty() {
                attachments::replace_for_message(tx, &self.account_id, &row.id, atts).await?;
            }
            touched.push(row.thread_id.clone());
        }
        Ok(())
    }

    /// Fetched messages as rows, parsed before a write opens (see [`parse_messages`]): a big
    /// batch on a blocking thread.
    async fn parse(&self, msgs: Vec<Message>, full: bool) -> Result<Vec<Rows>, SyncError> {
        if msgs.len() < BLOCKING_PARSE {
            return parse_messages(&self.account_id, msgs, full);
        }
        let account_id = self.account_id.clone();
        match tokio::task::spawn_blocking(move || parse_messages(&account_id, msgs, full)).await {
            Ok(rows) => rows,
            Err(e) if e.is_panic() => std::panic::resume_unwind(e.into_panic()),
            Err(e) => Err(SyncError::Db(anyhow::anyhow!(
                "parsing messages stopped: {e}"
            ))),
        }
    }

    /// The ids of the account's cached labels.
    async fn label_ids<'e>(
        &self,
        ex: impl sqlx::SqliteExecutor<'e>,
    ) -> Result<BTreeSet<String>, SyncError> {
        Ok(labels::get_labels(ex, &self.account_id)
            .await?
            .into_iter()
            .map(|l| l.id)
            .collect())
    }

    /// The labels of `before` no longer cached: deleted since, so mail read from Gmail before
    /// then must not bring them back. A label created meanwhile is in neither and is kept.
    async fn deleted_since(
        &self,
        conn: &mut SqliteConnection,
        before: &BTreeSet<String>,
    ) -> Result<BTreeSet<String>, SyncError> {
        let now = self.label_ids(&mut *conn).await?;
        Ok(before.difference(&now).cloned().collect())
    }

    /// Upsert parsed messages (and, for `full` copies, their attachments); returns their
    /// thread ids.
    async fn store_rows(
        &self,
        conn: &mut SqliteConnection,
        rows: &[Rows],
        full: bool,
    ) -> Result<Vec<String>, SyncError> {
        let mut touched = Vec::new();
        for (row, atts) in rows {
            messages::upsert_message_tx(conn, row).await?;
            if full {
                attachments::replace_for_message(conn, &self.account_id, &row.id, atts).await?;
            }
            touched.push(row.thread_id.clone());
        }
        Ok(touched)
    }

    /// Move the cursor to `history_id` and start the backfill over for a mailbox of
    /// `messages_total` messages: the shared part of the initial sync's write and a resync's
    /// first one.
    async fn restart_at(
        &self,
        conn: &mut SqliteConnection,
        history_id: &str,
        messages_total: u64,
    ) -> Result<(), SyncError> {
        accounts::update_history_id(&mut *conn, &self.account_id, history_id, now_ms() / 1000)
            .await?;
        sync_state::reset_backfill(conn, &self.account_id).await?;
        sync_state::set_mailbox_total(conn, &self.account_id, messages_total).await?;
        sync_state::touch(conn, &self.account_id, now_ms()).await?;
        Ok(())
    }

    /// Re-apply pending ops, recompute threads, confirm sends — the tail of every write.
    async fn finish_write(
        &self,
        conn: &mut SqliteConnection,
        touched: &[String],
    ) -> Result<(RecomputeResult, Vec<String>), SyncError> {
        outbox::rebase_threads(conn, &self.account_id, touched, &BTreeSet::new()).await?;
        let result = threads::recompute_threads(conn, &self.account_id, touched).await?;
        let confirmed = outbox::match_sends(conn, &self.account_id).await?;
        Ok((result, confirmed))
    }

    fn emit_write(&self, result: RecomputeResult, confirmed: Vec<String>) {
        for op_id in confirmed {
            self.emit(SyncEvent::SendStatus {
                account_id: self.account(),
                op_id,
                status: "sent".into(),
            });
        }
        if !result.is_empty() {
            self.emit(SyncEvent::messages_updated(&self.account_id, result));
        }
    }
}
