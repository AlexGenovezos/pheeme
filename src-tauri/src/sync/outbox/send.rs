//! Sends: queueing one, handing it to Gmail once, confirming it through Sent, and what the
//! user can do with one that didn't go through. The rules are in the parent module's header.

use super::payload::{OpKind, OpStatus, Payload, SendPayload, CHECKING};
use super::{backoff, defer, drop_unreadable, is_rejection, Step};
use crate::db::outbox::{self as store, DbOp, OpProgress};
use crate::db::{self, messages};
use crate::gmail::mime::{
    decode_base64url, decode_header_value, encode_base64url, parse_addresses, rfc822_message_id,
    EmailAddress,
};
use crate::gmail::GmailError;
use crate::shutdown::Stop;
use crate::sync::api::MailApi;
use crate::sync::engine::{now_ms, SyncEngine, SyncError};
use crate::sync::events::SyncEvent;
use mailparse::MailHeaderMap;
use serde::Serialize;
use sqlx::{SqliteConnection, SqlitePool};

/// Delay before each Sent search after an ambiguous send: ≈30 s, 2 min, 10 min.
pub const CHECK_DELAYS_MS: [i64; 3] = [30_000, 120_000, 600_000];
/// When a Sent search itself fails, try it again after this long without advancing.
const SEARCH_RETRY_MS: i64 = 30_000;

/// Confirm sends whose message is now cached in Sent. Returns the confirmed op ids. One that
/// came from a saved draft stays as its `cleanup` follow-up, which the next [`process`](super::process)
/// runs.
pub async fn match_sends(
    conn: &mut SqliteConnection,
    account_id: &str,
) -> Result<Vec<String>, SyncError> {
    let mut done = Vec::new();
    for send in store::sends_awaiting_confirmation(&mut *conn, account_id).await? {
        let Some(rfc) = send.rfc822_message_id.as_deref() else {
            continue;
        };
        if messages::find_sent_by_rfc822(&mut *conn, account_id, rfc)
            .await?
            .is_some()
        {
            let draft = source_draft(&mut *conn, &send.id).await?;
            settle_send(&mut *conn, &send.id, draft.as_deref(), now_ms()).await?;
            done.push(send.id);
        }
    }
    Ok(done)
}

/// The saved draft a queued send came from, read from the op as stored.
async fn source_draft(
    conn: &mut SqliteConnection,
    op_id: &str,
) -> Result<Option<String>, SyncError> {
    Ok(match store::get(conn, op_id).await? {
        Some(op) => SendPayload::of(&op)?.draft_id,
        None => None,
    })
}

/// Gmail has the send's message: the op is done, unless it came from a saved draft, which it
/// stays for as a `cleanup` op until that draft is deleted.
async fn settle_send<'e>(
    ex: impl sqlx::SqliteExecutor<'e>,
    op_id: &str,
    draft_id: Option<&str>,
    now: i64,
) -> Result<(), SyncError> {
    match draft_id {
        None => store::delete(ex, op_id).await?,
        Some(draft) => {
            let payload = Payload::Send(SendPayload {
                draft_id: Some(draft.to_owned()),
                ..Default::default()
            });
            let json = payload.to_json()?;
            store::to_cleanup(ex, op_id, &json, now).await?;
        }
    }
    Ok(())
}

/// Whether a send of the saved draft `draft_id` is still in the account's outbox: waiting,
/// leaving, being confirmed, or deleting the draft after it went.
pub async fn sends_draft(
    pool: &SqlitePool,
    account_id: &str,
    draft_id: &str,
) -> Result<bool, SyncError> {
    Ok(store::for_account(pool, account_id)
        .await?
        .iter()
        .filter(|op| op.op_kind() == Some(OpKind::Send))
        .any(|op| SendPayload::of(op).is_ok_and(|p| p.draft_id.as_deref() == Some(draft_id))))
}

/// Where and when a queued message is sent.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SendOptions {
    /// Reply: the Gmail thread it belongs in.
    pub thread_id: Option<String>,
    /// The saved draft this message replaces; deleted once the message is sent.
    pub draft_id: Option<String>,
    /// Not before this time (Unix ms): the undo-send window. 0 sends at once.
    pub send_at: i64,
}

/// Queue an RFC 2822 message for sending. Keeps its `Message-ID` or adds one; the id is
/// how delivery gets confirmed after an ambiguous failure. Returns the op id.
pub async fn queue_send(
    pool: &SqlitePool,
    account_id: &str,
    raw: &[u8],
    options: &SendOptions,
) -> Result<String, SyncError> {
    let (message_id, raw) = match rfc822_message_id(raw) {
        Some(id) => (id, raw.to_vec()),
        None => {
            let id = format!("<{}@pheeme.app>", uuid::Uuid::new_v4());
            let mut with = format!("Message-ID: {id}\r\n").into_bytes();
            with.extend_from_slice(raw);
            (id, with)
        }
    };
    let now = now_ms();
    let op = DbOp {
        seq: 0,
        id: uuid::Uuid::new_v4().to_string(),
        account_id: account_id.to_owned(),
        kind: OpKind::Send.as_str().into(),
        payload: Payload::Send(SendPayload {
            raw: Some(encode_base64url(&raw)),
            thread_id: options.thread_id.clone(),
            draft_id: options.draft_id.clone(),
        })
        .to_json()?,
        status: OpStatus::Pending.as_str().into(),
        attempts: 0,
        next_attempt_at: options.send_at,
        checks_done: 0,
        rfc822_message_id: Some(message_id),
        last_error: None,
        created_at: now,
        updated_at: now,
    };
    let mut tx = db::begin_write(pool).await?;
    store::insert(&mut tx, &op, &[]).await?;
    tx.commit().await?;
    Ok(op.id)
}

/// Undo send: drop a send that hasn't left (still waiting, offline, or rejected). False
/// once it may have reached Gmail, or if it's gone.
pub async fn cancel_send(pool: &SqlitePool, op_id: &str) -> Result<bool, SyncError> {
    Ok(store::delete_unsent(pool, op_id).await?)
}

/// "Send again" after the user confirmed: only for a send that's unconfirmed or failed.
/// It keeps its Message-ID.
pub async fn resend(pool: &SqlitePool, op_id: &str) -> Result<bool, SyncError> {
    // One conditional update, so a send confirmed (or claimed) meanwhile is left alone.
    Ok(store::resend(pool, op_id, now_ms()).await?)
}

/// A send that didn't go through and is still in the outbox, with enough to show it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedSend {
    pub op_id: String,
    /// [`OpStatus::Failed`]: Gmail refused it, so it was never sent.
    /// [`OpStatus::Unconfirmed`]: Gmail may have it, but it never showed up in Sent.
    pub status: String,
    pub subject: Option<String>,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    /// Why Gmail refused it; `None` for an unconfirmed send.
    pub error: Option<String>,
    /// The conversation a reply was for.
    pub thread_id: Option<String>,
    /// When it was queued and when it failed (Unix ms).
    pub queued_at: i64,
    pub failed_at: i64,
}

/// As much of a queued message's base64url text as is decoded to read its headers.
const HEADER_PREFIX_B64: usize = 256 * 1024;

/// The account's sends that failed or were never confirmed, oldest first: what [`resend`] and
/// [`move_to_drafts`] act on. Each message is read one at a time and only its headers are decoded.
pub async fn failed_sends(
    pool: &SqlitePool,
    account_id: &str,
) -> Result<Vec<FailedSend>, SyncError> {
    let mut out = Vec::new();
    for id in store::unsent_send_ids(pool, account_id).await? {
        // It may have been confirmed, resent or cancelled since the list was read.
        let Some(op) = store::get(pool, &id).await? else {
            continue;
        };
        if !op.is_unsent_send() {
            continue;
        }
        let payload = SendPayload::of(&op)?;
        let headers = payload.raw.as_deref().and_then(header_block);
        // As written in the message: encoded words are decoded by the two readers below.
        let header = |name: &str| {
            let (headers, _) = mailparse::parse_headers(headers.as_deref()?).ok()?;
            let value = headers.get_first_header(name)?.get_value_raw().to_vec();
            Some(String::from_utf8_lossy(&value).into_owned())
        };
        let addresses =
            |name: &str| header(name).map_or_else(Vec::new, |v| parse_addresses(name, &v));
        out.push(FailedSend {
            subject: header("Subject")
                .map(|v| decode_header_value("Subject", &v))
                .filter(|s| !s.is_empty()),
            to: addresses("To"),
            cc: addresses("Cc"),
            bcc: addresses("Bcc"),
            error: op.last_error,
            thread_id: payload.thread_id,
            queued_at: op.created_at,
            failed_at: op.updated_at,
            status: op.status,
            op_id: op.id,
        });
    }
    Ok(out)
}

/// Where [`move_to_drafts`] put a send back: the Gmail draft and its message (what Drafts lists).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturnedDraft {
    pub draft_id: String,
    pub message_id: String,
}

/// Put a failed or unconfirmed send of `account_id`'s back in its Gmail Drafts, exactly as it
/// was queued, and drop it from the outbox, so the user can open it, fix it and send it again
/// (or discard it). The draft it came from is updated in place, else a new one is made. `None`
/// when the op isn't such a send any more (sent, sent again, cancelled or gone): then nothing
/// is left behind in Drafts.
pub async fn move_to_drafts(
    pool: &SqlitePool,
    api: &dyn MailApi,
    account_id: &str,
    op_id: &str,
) -> Result<Option<ReturnedDraft>, SyncError> {
    let unsent = |op: &DbOp| op.is_unsent_send() && op.account_id == account_id;
    let Some(op) = store::get(pool, op_id).await?.filter(unsent) else {
        return Ok(None);
    };
    let payload = SendPayload::of(&op)?;
    let Some(raw) = payload.raw.as_deref() else {
        return Ok(None);
    };
    let raw = decode_base64url(raw).map_err(|e| anyhow::anyhow!("send {op_id}: {e}"))?;
    let thread = payload.thread_id.as_deref();
    let (draft, created) = match payload.draft_id.as_deref() {
        Some(id) => match api.update_draft(id, &raw, thread).await {
            Err(e) if e.is_not_found() => (api.create_draft(&raw, thread).await?, true),
            other => (other?, false),
        },
        None => (api.create_draft(&raw, thread).await?, true),
    };
    // Dropped only now the message is safe in Drafts, and only if nothing else settled it.
    let mut tx = db::begin_write(pool).await?;
    let still_unsent = store::get(&mut *tx, op_id)
        .await?
        .is_some_and(|op| unsent(&op));
    if still_unsent {
        store::delete(&mut *tx, op_id).await?;
    }
    tx.commit().await?;
    if !still_unsent {
        // It went after all: the copy made here would only be a stray draft. (A source draft
        // that was updated goes with the send's own cleanup.)
        if created {
            let _ = api.delete_draft(&draft.id).await;
        }
        return Ok(None);
    }
    Ok(Some(ReturnedDraft {
        message_id: draft.message.map(|m| m.id).unwrap_or_default(),
        draft_id: draft.id,
    }))
}

/// The start of a base64url RFC 2822 message, decoded: its headers, and usually some body.
fn header_block(raw: &str) -> Option<Vec<u8>> {
    if raw.len() <= HEADER_PREFIX_B64 {
        return decode_base64url(raw).ok();
    }
    // Whole 4-character groups decode on their own; `raw` is ASCII.
    decode_base64url(raw.get(..HEADER_PREFIX_B64 / 4 * 4)?).ok()
}

/// The request certainly didn't reach Gmail, so sending it again can't duplicate it.
fn never_sent(e: &GmailError) -> bool {
    matches!(
        e,
        GmailError::Offline(_)
            | GmailError::RateLimit { .. }
            | GmailError::Auth(_)
            | GmailError::KeychainLocked(_)
            | GmailError::SignedOut(_)
    )
}

pub(super) fn send_status(engine: &SyncEngine, op: &DbOp, status: &str) {
    engine.emit(SyncEvent::SendStatus {
        account_id: engine.account_id().to_owned(),
        op_id: op.id.clone(),
        status: status.into(),
    });
}

pub(super) async fn send(
    engine: &SyncEngine,
    op: &DbOp,
    now: i64,
    stop: &Stop,
) -> Result<Step, SyncError> {
    let payload = SendPayload::of(op)?;
    let raw = match payload.raw.as_deref().map(decode_base64url) {
        Some(Ok(raw)) => raw,
        // A corrupt row: dropped like one that can't be read, so it never wedges the queue.
        Some(Err(e)) => {
            drop_unreadable(engine, op, &format!("send has an unreadable message: {e}")).await?;
            return Ok(Step::Continue);
        }
        None => {
            drop_unreadable(engine, op, "send has no message").await?;
            return Ok(Step::Continue);
        }
    };
    // Recorded before the request leaves: if the app dies mid-send, it's confirmed through
    // Sent on the next run instead of being sent again. Claimed atomically, so a send
    // cancelled (undo) meanwhile never goes out.
    let checking = OpProgress {
        status: OpStatus::Checking.as_str(),
        attempts: op.attempts + 1,
        next_attempt_at: now + CHECK_DELAYS_MS[0],
        checks_done: 0,
        last_error: None,
    };
    // Waiting for SQLite's writer is interruptible. Once we start claiming the send,
    // let it finish and record the outcome, even if shutdown starts meanwhile.
    let Some(tx) = stop.until(db::begin_write(engine.db())).await else {
        return Ok(Step::Continue);
    };
    let mut tx = tx?;
    if stop.stopping() || !store::claim_send(&mut *tx, &op.id, &checking, now).await? {
        return Ok(Step::Continue);
    }
    tx.commit().await.map_err(anyhow::Error::new)?;
    let started = std::time::Instant::now();
    let dispatch_at = now_ms();
    tracing::info!(
        op = %op.id,
        queued_ms = dispatch_at.saturating_sub(op.created_at),
        dispatch_late_ms = dispatch_at.saturating_sub(op.next_attempt_at.max(op.created_at)),
        "send dispatch started"
    );
    let result = engine
        .api()
        .send_message(&raw, payload.thread_id.as_deref())
        .await;
    tracing::info!(
        op = %op.id,
        request_ms = started.elapsed().as_millis() as u64,
        accepted = result.is_ok(),
        "send request finished"
    );
    match result {
        Ok(_) => {
            sent(engine, op, payload.draft_id.as_deref(), now, stop).await?;
            Ok(Step::Done)
        }
        Err(e) if never_sent(&e) => {
            defer(
                engine,
                &DbOp {
                    attempts: op.attempts,
                    ..op.clone()
                },
                now,
                &e,
            )
            .await?;
            Ok(Step::Blocked)
        }
        Err(e) if is_rejection(&e) => {
            let failed = OpProgress {
                status: OpStatus::Failed.as_str(),
                attempts: op.attempts + 1,
                next_attempt_at: 0,
                checks_done: 0,
                last_error: Some(&e.to_string()),
            };
            store::update_progress(engine.db(), &op.id, &failed, now).await?;
            send_status(engine, op, OpStatus::Failed.as_str());
            Ok(Step::Continue)
        }
        Err(e) => {
            tracing::warn!(op = %op.id, error = %e, "send outcome unknown; confirming via Sent");
            send_status(engine, op, OpStatus::Checking.as_str());
            Ok(Step::Continue)
        }
    }
}

/// Gmail has the message: settle the op, tell the app, then delete the draft it came from.
async fn sent(
    engine: &SyncEngine,
    op: &DbOp,
    draft_id: Option<&str>,
    now: i64,
    stop: &Stop,
) -> Result<(), SyncError> {
    settle_send(engine.db(), &op.id, draft_id, now).await?;
    send_status(engine, op, "sent");
    if let Some(draft) = draft_id {
        // The cleanup row is durable, so the draft can be deleted after the next launch.
        stop.until(delete_source_draft(engine, &op.id, draft, 0, now))
            .await
            .transpose()?;
    }
    Ok(())
}

/// The message replaced a saved draft: remove it now that the message is in Sent (kept until
/// then, so a send that never leaves and is cancelled loses nothing). `op_id` is the send's
/// `cleanup` op, which goes once the draft is gone or Gmail refuses for good; a network or
/// server failure keeps it, to try again after a backoff, so the sent message doesn't stay in
/// Drafts on every device.
pub(super) async fn delete_source_draft(
    engine: &SyncEngine,
    op_id: &str,
    draft: &str,
    attempts: i64,
    now: i64,
) -> Result<(), SyncError> {
    match engine.api().delete_draft(draft).await {
        Ok(()) => {}
        Err(e) if e.is_not_found() => {}
        Err(e) if is_rejection(&e) => {
            tracing::warn!(op = %op_id, error = %e, "Gmail refused to delete the sent draft; leaving it");
        }
        Err(e) => {
            if attempts == 0 {
                tracing::warn!(op = %op_id, error = %e, "couldn't delete the sent draft; retrying");
            }
            let retry = OpProgress {
                status: OpStatus::Cleanup.as_str(),
                attempts: attempts + 1,
                next_attempt_at: now + backoff(attempts),
                checks_done: 0,
                last_error: Some(&e.to_string()),
            };
            store::update_progress(engine.db(), op_id, &retry, now).await?;
            return Ok(());
        }
    }
    store::delete(engine.db(), op_id).await?;
    Ok(())
}

/// One scheduled confirmation check for an ambiguous send. Returns whether it confirmed.
pub(super) async fn check_send(
    engine: &SyncEngine,
    op: &DbOp,
    now: i64,
    stop: &Stop,
) -> Result<bool, SyncError> {
    let Some(rfc) = op.rfc822_message_id.as_deref() else {
        return Ok(false);
    };
    let found = if messages::find_sent_by_rfc822(engine.db(), engine.account_id(), rfc)
        .await?
        .is_some()
    {
        true
    } else {
        match engine
            .api()
            .search_messages(&format!("rfc822msgid:{rfc} in:sent"), false, None, 10)
            .await
        {
            Ok(page) => !page.messages.is_empty(),
            Err(e) => {
                // A failed search isn't a check: retry it without advancing the schedule.
                tracing::info!(op = %op.id, error = %e, "Sent search failed; retrying");
                let retry = OpProgress {
                    status: OpStatus::Checking.as_str(),
                    attempts: op.attempts,
                    next_attempt_at: now + SEARCH_RETRY_MS,
                    checks_done: op.checks_done,
                    last_error: Some(&e.to_string()),
                };
                store::update_progress_if(engine.db(), &op.id, CHECKING, &retry, now).await?;
                return Ok(false);
            }
        }
    };
    if found {
        // `op` came from the queue without its payload: read the draft from the stored op.
        let mut conn = engine.db().acquire().await?;
        let draft = source_draft(&mut conn, &op.id).await?;
        drop(conn);
        sent(engine, op, draft.as_deref(), now, stop).await?;
        return Ok(true);
    }
    let checks_done = op.checks_done + 1;
    let (status, next) = match CHECK_DELAYS_MS.get(checks_done as usize) {
        Some(delay) => (OpStatus::Checking, now + delay),
        None => (OpStatus::Unconfirmed, 0),
    };
    let progress = OpProgress {
        status: status.as_str(),
        attempts: op.attempts,
        next_attempt_at: next,
        checks_done,
        last_error: None,
    };
    // Sync may have confirmed it meanwhile (`match_sends`): then it is no longer `checking`.
    let updated = store::update_progress_if(engine.db(), &op.id, CHECKING, &progress, now).await?;
    if updated && status == OpStatus::Unconfirmed {
        send_status(engine, op, status.as_str());
    }
    Ok(false)
}
