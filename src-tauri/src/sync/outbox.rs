//! The outbox: optimistic label/trash changes and sends, persisted and replayed in order.
//!
//! A queued change is applied to the cache at once. Until Gmail accepts it, every sync
//! that touches its thread re-applies it on top of the server state ([`rebase_threads`]),
//! so the history record our own change produces is a no-op and other devices' unrelated
//! changes survive. Network trouble keeps it queued; only a definitive Gmail rejection
//! rolls it back.
//!
//! Sends are never retried automatically once Gmail may have received them: they're
//! marked `checking` before the request goes out and then confirmed by finding the
//! message in Sent (cache, search with backoff, or incoming sync). A send may wait for an
//! undo window (`next_attempt_at`); until it's claimed it can be cancelled. Once Gmail has a
//! send that came from a saved draft, its op stays as a `cleanup` follow-up, holding only the
//! draft's id, until that draft is deleted.

mod payload;
mod send;

use super::engine::{now_ms, SyncEngine, SyncError};
use super::events::SyncEvent;
use crate::db::outbox::{self as store, DbOp, DbOpMessage, OpProgress};
use crate::db::threads::{self, RecomputeResult};
use crate::db::{self, messages};
use crate::gmail::{GmailError, MessageFormat};
use crate::shutdown::Stop;
use futures::stream::{self, StreamExt};
use sqlx::{SqliteConnection, SqlitePool};
use std::collections::{BTreeSet, HashMap};
use std::future::Future;

use payload::{LabelChange, Payload, Scrubbed, TrashThreads};
pub use payload::{OpKind, OpStatus, CHECKING, CLEANUP, UNCONFIRMED};
pub use send::{
    cancel_send, failed_sends, match_sends, move_to_drafts, queue_send, sends_draft, FailedSend,
    ReturnedDraft, SendOptions, CHECK_DELAYS_MS,
};
use send::{check_send, delete_source_draft, send, send_status};

const BACKOFF_BASE_MS: i64 = 5_000;
const BACKOFF_MAX_MS: i64 = 5 * 60_000;

/// Threads named in one log line; the rest are counted.
const LOGGED_IDS: usize = 10;

/// `ids` for the diagnostic log: the first [`LOGGED_IDS`], comma-separated, then how many more.
pub(crate) fn id_sample(ids: &[String]) -> String {
    let shown = ids[..ids.len().min(LOGGED_IDS)].join(",");
    match ids.len().saturating_sub(LOGGED_IDS) {
        0 => shown,
        more => format!("{shown} (+{more} more)"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnqueueResult {
    pub op_id: String,
    pub threads: RecomputeResult,
}

/// Queue a label change on whole threads and apply it to the cache now.
/// `None` when none of the threads has cached messages.
pub async fn enqueue_modify(
    pool: &SqlitePool,
    account_id: &str,
    thread_ids: &[String],
    add: &[String],
    remove: &[String],
) -> Result<Option<EnqueueResult>, SyncError> {
    let payload = Payload::Modify(LabelChange {
        thread_ids: thread_ids.to_vec(),
        add: add.to_vec(),
        remove: remove.to_vec(),
        sweep: None,
    });
    enqueue(pool, account_id, payload).await
}

/// Queue a label change on every message a Gmail search finds: `thread_ids` are cached
/// threads to change now; Gmail gets the change for every message `sweep` finds (see
/// [`LabelChange::sweep`]), so mail not cached yet changes too. Queued even when nothing is cached.
pub async fn enqueue_sweep(
    pool: &SqlitePool,
    account_id: &str,
    thread_ids: &[String],
    add: &[String],
    remove: &[String],
    sweep: &str,
) -> Result<Option<EnqueueResult>, SyncError> {
    let payload = Payload::Modify(LabelChange {
        thread_ids: thread_ids.to_vec(),
        add: add.to_vec(),
        remove: remove.to_vec(),
        sweep: Some(sweep.to_owned()),
    });
    enqueue(pool, account_id, payload).await
}

/// Queue moving whole threads to Trash and apply it to the cache now.
pub async fn enqueue_trash(
    pool: &SqlitePool,
    account_id: &str,
    thread_ids: &[String],
) -> Result<Option<EnqueueResult>, SyncError> {
    let payload = Payload::Trash(TrashThreads {
        thread_ids: thread_ids.to_vec(),
    });
    enqueue(pool, account_id, payload).await
}

/// Queue a label or trash change (`payload`) and apply it to the cache now.
async fn enqueue(
    pool: &SqlitePool,
    account_id: &str,
    mut payload: Payload,
) -> Result<Option<EnqueueResult>, SyncError> {
    // A thread named twice would be recorded twice, which `outbox_messages` refuses.
    payload.dedup_threads();
    let kind = payload.kind().as_str();
    let mut tx = db::begin_write(pool).await?;
    let op_id = uuid::Uuid::new_v4().to_string();
    let mut targets = Vec::new();
    // One read for every thread, not one per thread inside the write.
    let mut cached =
        messages::labels_for_threads(&mut tx, account_id, payload.thread_ids()).await?;
    for thread_id in payload.thread_ids() {
        for msg in cached.remove(thread_id).unwrap_or_default() {
            targets.push((msg.id, thread_id.clone(), msg.labels));
        }
    }
    if targets.is_empty() && payload.sweep().is_none() {
        return Ok(None);
    }
    let now = now_ms();
    let op = DbOp {
        seq: 0,
        id: op_id.clone(),
        account_id: account_id.to_owned(),
        kind: kind.to_owned(),
        payload: payload.to_json()?,
        status: OpStatus::Pending.as_str().into(),
        attempts: 0,
        next_attempt_at: 0,
        checks_done: 0,
        rfc822_message_id: None,
        last_error: None,
        created_at: now,
        updated_at: now,
    };
    let rows: Vec<DbOpMessage> = targets
        .iter()
        .map(|(message_id, thread_id, labels)| DbOpMessage {
            op_id: op_id.clone(),
            account_id: account_id.to_owned(),
            message_id: message_id.clone(),
            thread_id: thread_id.clone(),
            prior_label_ids: serde_json::to_string(labels).expect("strings serialize"),
        })
        .collect();
    store::insert(&mut tx, &op, &rows).await?;
    for (message_id, _, labels) in &targets {
        let next = payload.apply(labels);
        messages::set_labels(&mut tx, account_id, message_id, &next).await?;
    }
    let result = threads::recompute_threads(&mut tx, account_id, payload.thread_ids()).await?;
    tx.commit().await?;
    // The record of what the user changed, so "did my move go through?" has an answer: thread
    // ids (no content), matched to `op` again when Gmail applies it or refuses it.
    tracing::info!(
        account = account_id,
        op = %op_id,
        kind = %kind,
        threads = %id_sample(payload.thread_ids()),
        messages = targets.len(),
        add = ?payload.label_changes().0,
        remove = ?payload.label_changes().1,
        whole_mailbox = payload.sweep().is_some(),
        "change queued"
    );
    Ok(Some(EnqueueResult {
        op_id,
        threads: result,
    }))
}

/// Re-apply pending label/trash ops (oldest first) to their messages in `thread_ids`.
/// Runs inside every sync write, before threads are recomputed.
///
/// An op covers the messages of its threads cached when it was queued, plus any older
/// message cached since (backfill), which is recorded as a target now; mail that arrived
/// after the user acted is left alone. `restored` (after a rollback put these messages back
/// to a base state) re-takes each op's rollback labels for them just before replaying it.
pub async fn rebase_threads(
    conn: &mut SqliteConnection,
    account_id: &str,
    thread_ids: &[String],
    restored: &BTreeSet<String>,
) -> Result<(), SyncError> {
    if thread_ids.is_empty() {
        return Ok(());
    }
    let wanted: BTreeSet<&String> = thread_ids.iter().collect();
    for op in store::pending_touching_threads(conn, account_id, thread_ids).await? {
        let payload = Payload::of(&op)?;
        let recorded: BTreeSet<String> = store::messages_of(&mut *conn, &op.id)
            .await?
            .into_iter()
            .map(|t| t.message_id)
            .collect();
        for thread_id in payload.thread_ids().iter().filter(|t| wanted.contains(t)) {
            for msg in messages::labels_for_thread(&mut *conn, account_id, thread_id).await? {
                let labels = msg.labels;
                let target = DbOpMessage {
                    op_id: op.id.clone(),
                    account_id: account_id.to_owned(),
                    message_id: msg.id.clone(),
                    thread_id: thread_id.clone(),
                    prior_label_ids: serde_json::to_string(&labels).expect("strings serialize"),
                };
                let is_recorded = recorded.contains(&msg.id);
                if !covers(&op, is_recorded, msg.date) {
                    continue;
                }
                if !is_recorded {
                    store::add_target(&mut *conn, &target).await?;
                } else if restored.contains(&msg.id) {
                    store::set_prior(&mut *conn, &target).await?;
                }
                let next = payload.apply(&labels);
                if next != labels {
                    messages::set_labels(conn, account_id, &msg.id, &next).await?;
                }
            }
        }
    }
    Ok(())
}

/// Whether a label/trash op applies to a message: one it recorded as a target, or one
/// dated no later than the op (older mail cached or found since). Mail that arrived after
/// the user acted is left alone. Used for both the cache and the Gmail request.
fn covers(op: &DbOp, recorded: bool, date_ms: Option<i64>) -> bool {
    recorded || date_ms.is_some_and(|d| d <= op.created_at)
}

/// Gmail definitively refused (not a network, auth, rate-limit or server problem).
fn is_rejection(e: &GmailError) -> bool {
    matches!(e, GmailError::Api { status, .. } if (400..500).contains(status) && *status != 401 && *status != 429)
}

fn backoff(attempts: i64) -> i64 {
    let exp = attempts.clamp(0, 16) as u32;
    BACKOFF_BASE_MS.saturating_mul(1 << exp).min(BACKOFF_MAX_MS)
}

/// Push the account's queued changes to Gmail, oldest first. A change that hits a network
/// problem ends this pass; while it backs off, later changes to the same conversations (and,
/// behind a send, later sends) wait for it and the rest go ahead. Two exceptions: sends being
/// confirmed don't block anything, and a whole-mailbox change that fails or is waiting holds up
/// later label and trash changes but never a send. Returns whether any op finished.
pub async fn process(engine: &SyncEngine, now: i64) -> Result<bool, SyncError> {
    let shutdown = crate::shutdown::Shutdown::default();
    process_until(engine, now, &shutdown.track().unwrap()).await
}

pub(super) async fn process_until(
    engine: &SyncEngine,
    now: i64,
    stop: &Stop,
) -> Result<bool, SyncError> {
    let Some(queue) = stop
        .until(store::queue(engine.db(), engine.account_id(), now))
        .await
    else {
        return Ok(false);
    };
    let mut progressed = false;
    // Conversations of earlier changes still waiting for Gmail. A later change to none of them
    // goes ahead, so a big job waiting out a refusal doesn't hold up the user's next click.
    let mut waiting: BTreeSet<String> = BTreeSet::new();
    let mut send_waiting = false;
    // A whole-mailbox change is waiting: it may touch any conversation, so no later label or
    // trash change overtakes it. Sends change no labels and go ahead.
    let mut sweep_waiting = false;
    // Sends that can't leave now come without their message (see `store::queue`).
    for op in queue? {
        if stop.stopping() {
            break;
        }
        match (op.op_kind(), op.op_status()) {
            (Some(OpKind::Send), Some(OpStatus::Checking)) => {
                if op.next_attempt_at <= now {
                    let Some(checked) = stop.until(check_send(engine, &op, now, stop)).await else {
                        break;
                    };
                    progressed |= checked?;
                }
            }
            (Some(OpKind::Send), Some(OpStatus::Unconfirmed | OpStatus::Failed)) => {}
            (Some(OpKind::Send), Some(OpStatus::Cleanup)) => {
                if op.next_attempt_at <= now {
                    let Some(payload) = readable_payload(engine, &op).await? else {
                        continue;
                    };
                    let draft = match &payload {
                        Payload::Send(p) => p.draft_id.as_deref(),
                        _ => None,
                    };
                    let cleanup = async {
                        match draft {
                            Some(draft) => {
                                delete_source_draft(engine, &op.id, draft, op.attempts, now).await
                            }
                            None => Ok(store::delete(engine.db(), &op.id).await?),
                        }
                    };
                    if let Some(result) = stop.until(cleanup).await {
                        result?;
                    }
                }
            }
            (kind, Some(OpStatus::Pending)) => {
                let is_send = kind == Some(OpKind::Send);
                // A send waiting out its undo window holds nothing else up.
                if op.next_attempt_at > now && is_send && op.attempts == 0 {
                    continue;
                }
                let Some(payload) = readable_payload(engine, &op).await? else {
                    continue;
                };
                let waits = op.next_attempt_at > now
                    || (is_send && send_waiting)
                    || payload.touched_threads().any(|t| waiting.contains(t));
                let held = waits || (!is_send && sweep_waiting);
                let is_sweep = payload.sweep().is_some();
                if is_sweep && (held || !waiting.is_empty() || send_waiting) {
                    // A whole-mailbox change may touch any conversation: no label or trash
                    // change overtakes it, and it overtakes nothing.
                    sweep_waiting = true;
                    continue;
                }
                if held {
                    // A change held only by a whole-mailbox one doesn't hold a reply in its
                    // conversation: `sweep_waiting` already keeps later label changes behind it.
                    if waits {
                        waiting.extend(payload.touched_threads().cloned());
                    }
                    send_waiting |= is_send;
                    continue;
                }
                let step = if let Payload::Send(message) = &payload {
                    send(engine, &op, message, now, stop).await?
                } else {
                    let Some(step) = stop.until(apply_op(engine, &op, now)).await else {
                        break;
                    };
                    step?
                };
                match step {
                    Step::Done => progressed = true,
                    Step::Continue => {}
                    // Gmail didn't take the whole-mailbox change this time: like one still
                    // backing off, it holds label changes, not sends.
                    Step::Blocked if is_sweep => sweep_waiting = true,
                    Step::Blocked => break,
                }
            }
            _ => {}
        }
    }
    Ok(progressed)
}

/// The op's payload, or `None` once an op that can't be read is dropped. One corrupt row
/// must not stop the queue: `process` runs before every sync, so an error here would keep
/// the account from ever syncing again.
async fn readable_payload(engine: &SyncEngine, op: &DbOp) -> Result<Option<Payload>, SyncError> {
    let error = match Payload::of(op) {
        Ok(payload) => return Ok(Some(payload)),
        Err(e) => e,
    };
    drop_unreadable(engine, op, &error.to_string()).await?;
    Ok(None)
}

/// Drop an op that can't be carried out as stored (see [`readable_payload`]).
async fn drop_unreadable(engine: &SyncEngine, op: &DbOp, error: &str) -> Result<(), SyncError> {
    tracing::error!(account = %engine.account_id(), op = %op.id, kind = %op.kind, error = %error, "dropping a queued change that can't be read");
    if op.op_kind() == Some(OpKind::Send) {
        // Nothing to put back: a send changes no labels.
        store::delete(engine.db(), &op.id).await?;
        // A send that hadn't gone out fails like one Gmail refused, so the compose window
        // waiting on it comes back instead of saying "Sending…" for ever. One already sent
        // (only its draft left to clean up) has nothing to report.
        if op.op_status() != Some(OpStatus::Cleanup) {
            send_status(engine, op, OpStatus::Failed.as_str());
        }
    } else {
        // The same path as a change Gmail refuses for good: labels go back and the app is told.
        rollback(engine, op, &GmailError::Decode(error.to_owned())).await?;
    }
    Ok(())
}

enum Step {
    Done,
    Continue,
    Blocked,
}

async fn defer(
    engine: &SyncEngine,
    op: &DbOp,
    now: i64,
    error: &GmailError,
) -> Result<(), SyncError> {
    let progress = OpProgress {
        status: OpStatus::Pending.as_str(),
        attempts: op.attempts + 1,
        next_attempt_at: now + backoff(op.attempts),
        checks_done: op.checks_done,
        last_error: Some(&error.to_string()),
    };
    store::update_progress(engine.db(), &op.id, &progress, now).await?;
    if op.attempts == 0 {
        // Once: it retries with backoff, and its outcome is logged when it lands.
        tracing::info!(account = %engine.account_id(), op = %op.id, kind = %op.kind, error = %error, "change waiting for Gmail; retrying");
    }
    Ok(())
}

/// Conversations a label/trash change sends to Gmail at a time. Each is read back first (10
/// quota units), so a batch is a small part of a minute's quota; when Gmail refuses one, the
/// batches it already took leave the op and only the rest is tried again.
pub const OP_BATCH_THREADS: usize = 25;

async fn apply_op(engine: &SyncEngine, queued: &DbOp, now: i64) -> Result<Step, SyncError> {
    loop {
        if let Some(step) = apply_batch(engine, queued, now).await? {
            return Ok(step);
        }
    }
}

/// Send the op's next batch of conversations to Gmail. `None` when there is more to send,
/// or when a label deletion changed the pending operation and it needs to be read again.
async fn apply_batch(
    engine: &SyncEngine,
    queued: &DbOp,
    now: i64,
) -> Result<Option<Step>, SyncError> {
    // The queue was read before earlier ops waited on Gmail; deleting a label meanwhile
    // scrubs it from pending ops (and drops ops left empty), so work from the op as it is now.
    let Some(op) = store::get(engine.db(), &queued.id).await? else {
        return Ok(Some(Step::Continue));
    };
    let op = &op;
    let payload = Payload::of(op)?;
    let thread_ids = payload.thread_ids();
    let batch = &thread_ids[..thread_ids.len().min(OP_BATCH_THREADS)];
    let more = payload.sweep().is_none() && batch.len() < thread_ids.len();
    let recorded: BTreeSet<String> = store::messages_of(engine.db(), &op.id)
        .await?
        .into_iter()
        .map(|t| t.message_id)
        .collect();
    let ids = async {
        if let Some(q) = payload.sweep() {
            // The cached threads' own messages too: an unread message outside the Inbox in an
            // inbox thread doesn't match the search.
            let mut ids = recorded.clone();
            ids.extend(swept_ids(engine, q, op.created_at).await?);
            return Ok(ids.into_iter().collect());
        }
        // The thread as Gmail has it now: older messages we never cached are included,
        // mail that arrived after the user acted is not.
        let mut ids = Vec::new();
        request_batch(
            batch,
            |id| engine.api().get_thread(id, MessageFormat::Minimal),
            |thread| {
                ids.extend(
                    thread
                        .messages
                        .into_iter()
                        .filter(|m| covers(op, recorded.contains(&m.id), m.internal_date_ms()))
                        .map(|m| m.id),
                );
            },
        )
        .await?;
        Ok(ids)
    }
    .await;
    let mut sent = None;
    let mut changed = 0;
    let result = match ids {
        Ok(ids) if !ids.is_empty() => {
            changed = ids.len();
            // Re-read once more: a label may have been deleted while the threads were read.
            let Some(current) = store::get(engine.db(), &op.id).await? else {
                return Ok(Some(Step::Continue));
            };
            let payload = Payload::of(&current)?;
            sent = Some(current.payload);
            match payload {
                Payload::Trash(_) => trash_all(engine, &ids).await,
                _ => {
                    let (add, remove) = payload.label_changes();
                    engine.api().batch_modify(&ids, add, remove).await
                }
            }
        }
        Ok(_) => Ok(()),
        Err(e) => Err(e),
    };
    match result {
        Ok(()) if more => {
            drop_done_threads(engine, &op.id, batch).await?;
            Ok(None)
        }
        Ok(()) => {
            store::delete(engine.db(), &op.id).await?;
            tracing::info!(
                account = %engine.account_id(),
                op = %op.id,
                kind = %op.kind,
                messages = changed,
                attempts = op.attempts + 1,
                "Gmail applied the change"
            );
            Ok(Some(Step::Done))
        }
        Err(e) if is_rejection(&e) => {
            // Maybe refused for a label being deleted: a delete scrubs it from this op, holding
            // the label lock until then. Message sync never waits on a label change, so while
            // one is running try again later; once none is, send the rest if it was scrubbed.
            if let Some(sent) = sent {
                let Ok(held) = engine.label_lock().try_lock() else {
                    defer(engine, op, now, &e).await?;
                    return Ok(Some(Step::Blocked));
                };
                let scrubbed = store::get(engine.db(), &op.id)
                    .await?
                    .is_none_or(|now| now.payload != sent);
                drop(held);
                if scrubbed {
                    return Ok(None);
                }
            }
            rollback(engine, op, &e).await?;
            Ok(Some(Step::Continue))
        }
        Err(e) => {
            defer(engine, op, now, &e).await?;
            Ok(Some(Step::Blocked))
        }
    }
}

/// Take conversations Gmail now has out of a pending op, so a retry or a rollback covers only
/// the rest. Reads the op afresh: a label delete may have rewritten it meanwhile.
async fn drop_done_threads(
    engine: &SyncEngine,
    op_id: &str,
    done: &[String],
) -> Result<(), SyncError> {
    engine
        .write(async |w| {
            if let Some(op) = store::get(&mut *w.tx, op_id).await? {
                let mut payload = Payload::of(&op)?;
                payload.drop_threads(done);
                let json = payload.to_json()?;
                store::drop_threads(&mut w.tx, op_id, &json, done).await?;
            }
            Ok(())
        })
        .await
}

/// Take deleted labels out of the account's pending label changes, inside the caller's write
/// transaction. A change left with nothing to add or remove is dropped; one that can't be read
/// is left for [`process`] to deal with.
pub async fn scrub_labels(
    conn: &mut SqliteConnection,
    account_id: &str,
    label_ids: &[String],
) -> anyhow::Result<()> {
    for queued in store::pending_modify_payloads(&mut *conn, account_id).await? {
        let Ok(change) = serde_json::from_str::<LabelChange>(&queued.payload) else {
            continue;
        };
        let mut payload = Payload::Modify(change);
        match payload.scrub(label_ids) {
            Scrubbed::Unchanged => {}
            Scrubbed::Emptied => store::delete(&mut *conn, &queued.id).await?,
            Scrubbed::Changed => {
                store::set_payload(&mut *conn, &queued.id, &payload.to_json()?).await?
            }
        }
    }
    Ok(())
}

/// Messages per Gmail search page while sweeping a mailbox (the API's maximum).
const SWEEP_PAGE: u32 = 500;

/// Every message `q` finds on Gmail that arrived before `before_ms` (to the second), so mail
/// that came in after the user acted is left alone.
async fn swept_ids(
    engine: &SyncEngine,
    q: &str,
    before_ms: i64,
) -> Result<Vec<String>, GmailError> {
    // In brackets, so `before:` narrows the whole search and not only its last `OR` branch.
    let (q, spam_trash) = crate::search::gmail_query(q);
    let q = format!("({q}) before:{}", before_ms.div_euclid(1000) + 1);
    let mut ids = Vec::new();
    let mut page_token: Option<String> = None;
    loop {
        let page = engine
            .api()
            .search_messages(&q, spam_trash, page_token.as_deref(), SWEEP_PAGE)
            .await?;
        ids.extend(page.messages.into_iter().map(|m| m.id));
        match page.next_page_token {
            Some(next) if !next.is_empty() => page_token = Some(next),
            _ => return Ok(ids),
        }
    }
}

async fn trash_all(engine: &SyncEngine, ids: &[String]) -> Result<(), GmailError> {
    // A rejection must stop writes for the remaining messages. Gmail applies each trash
    // request independently, and rollback can only restore the cache to Gmail's state.
    for id in ids {
        match engine.api().trash_message(id).await {
            Ok(()) => {}
            Err(e) if e.is_not_found() => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

async fn request_batch<'a, T, F>(
    ids: &'a [String],
    request: impl Fn(&'a str) -> F + Send,
    mut receive: impl FnMut(T) + Send,
) -> Result<(), GmailError>
where
    T: Send,
    F: Future<Output = Result<T, GmailError>> + Send,
{
    use crate::gmail::client::MAX_CONCURRENT_REQUESTS;

    for chunk in ids.chunks(MAX_CONCURRENT_REQUESTS) {
        // Let every read we started settle before deciding to retry or roll back.
        // Inspect responses in input order so the same first error decides the outcome.
        let mut requests = Vec::with_capacity(chunk.len());
        for (index, id) in chunk.iter().enumerate() {
            let response = request(id);
            requests.push(async move { (index, response.await) });
        }
        let mut responses: Vec<_> = stream::iter(requests)
            .buffer_unordered(MAX_CONCURRENT_REQUESTS)
            .collect()
            .await;
        responses.sort_unstable_by_key(|(index, _)| *index);
        for (_, response) in responses {
            match response {
                Ok(value) => receive(value),
                Err(e) if e.is_not_found() => {}
                Err(e) => return Err(e),
            }
        }
    }
    Ok(())
}

/// Undo a rejected change: messages go back to Gmail's current labels (or, if those
/// can't be read, to their labels before the change); later queued changes are re-applied.
async fn rollback(engine: &SyncEngine, op: &DbOp, error: &GmailError) -> Result<(), SyncError> {
    tracing::warn!(account = %engine.account_id(), op = %op.id, kind = %op.kind, error = %error, "Gmail rejected a queued change; rolling it back");
    let targets = store::messages_of(engine.db(), &op.id).await?;
    let ids: Vec<String> = targets.iter().map(|t| t.message_id.clone()).collect();
    let server: HashMap<String, Vec<String>> = engine
        .api()
        .batch_get_messages(&ids, MessageFormat::Minimal)
        .await
        .into_iter()
        .filter_map(|(id, r)| r.ok().map(|m| (id, m.label_ids)))
        .collect();

    let account_id = engine.account_id();
    // The rolled-back messages are re-based from their restored labels, and no send is
    // confirmed here: the threads are recomputed without `CacheWrite::finish`.
    engine
        .write(async |w| {
            // Re-read: backfill may have added targets while Gmail was being asked.
            let targets = store::messages_of(&mut *w.tx, &op.id).await?;
            store::delete(&mut *w.tx, &op.id).await?;
            let mut touched = Vec::new();
            for t in &targets {
                let labels = match server.get(&t.message_id) {
                    Some(l) => l.clone(),
                    None => messages::parse_labels(Some(&t.prior_label_ids)),
                };
                messages::set_labels(&mut w.tx, account_id, &t.message_id, &labels).await?;
                touched.push(t.thread_id.clone());
            }
            let restored: BTreeSet<String> = targets.iter().map(|t| t.message_id.clone()).collect();
            rebase_threads(&mut w.tx, account_id, &touched, &restored).await?;
            let result = threads::recompute_threads(&mut w.tx, account_id, &touched).await?;
            w.announce(result);
            Ok(())
        })
        .await?;

    engine.emit(SyncEvent::OpRejected {
        account_id: engine.account_id().to_owned(),
        op_id: op.id.clone(),
        kind: op.kind.clone(),
        message: error.to_string(),
    });
    Ok(())
}

#[cfg(test)]
mod tests;
