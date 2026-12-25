//! What the outbox stores for each op: its kind, its status and its JSON payload.

use crate::db::outbox::DbOp;
use crate::sync::engine::SyncError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// What a queued op does, stored in `outbox.kind` as [`OpKind::as_str`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpKind {
    /// Labels added to and removed from whole threads, or every message a search finds.
    Modify,
    /// Whole threads moved to Trash.
    Trash,
    /// A message to send.
    Send,
}

impl OpKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            OpKind::Modify => "modify",
            OpKind::Trash => "trash",
            OpKind::Send => "send",
        }
    }

    /// `None` for a kind this version doesn't know. Such an op is handled the way an
    /// unrecognised kind always was: when pending, as a label change.
    pub fn parse(s: &str) -> Option<Self> {
        [OpKind::Modify, OpKind::Trash, OpKind::Send]
            .into_iter()
            .find(|k| k.as_str() == s)
    }
}

/// Where a queued op stands, stored in `outbox.status` as [`OpStatus::as_str`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpStatus {
    /// Waiting to go to Gmail.
    Pending,
    /// Sends only: Gmail may have it; confirming via Sent.
    Checking,
    /// Sends only: every scheduled check came back empty; still watched by sync.
    Unconfirmed,
    /// Sends only: Gmail rejected it.
    Failed,
    /// Sends only: Gmail has the message, and the saved draft it came from is still to be
    /// deleted. The op keeps the draft's id and nothing of the message, so it can never be
    /// sent again.
    Cleanup,
}

impl OpStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            OpStatus::Pending => "pending",
            OpStatus::Checking => "checking",
            OpStatus::Unconfirmed => "unconfirmed",
            OpStatus::Failed => "failed",
            OpStatus::Cleanup => "cleanup",
        }
    }

    /// `None` for a status this version doesn't know; such an op is left alone.
    pub fn parse(s: &str) -> Option<Self> {
        [
            OpStatus::Pending,
            OpStatus::Checking,
            OpStatus::Unconfirmed,
            OpStatus::Failed,
            OpStatus::Cleanup,
        ]
        .into_iter()
        .find(|k| k.as_str() == s)
    }
}

/// Stored status strings, for tests that set or compare an op's status directly.
pub const CHECKING: &str = OpStatus::Checking.as_str();
pub const UNCONFIRMED: &str = OpStatus::Unconfirmed.as_str();
pub const CLEANUP: &str = OpStatus::Cleanup.as_str();

/// The typed view of a stored op's `kind` and `status`.
impl DbOp {
    pub fn op_kind(&self) -> Option<OpKind> {
        OpKind::parse(&self.kind)
    }

    pub fn op_status(&self) -> Option<OpStatus> {
        OpStatus::parse(&self.status)
    }

    /// A send that didn't go through and is still queued: Gmail refused it, or it never
    /// showed up in Sent. What [`failed_sends`](super::failed_sends),
    /// [`resend`](super::resend) and [`move_to_drafts`](super::move_to_drafts) act on.
    pub fn is_unsent_send(&self) -> bool {
        self.op_kind() == Some(OpKind::Send)
            && matches!(
                self.op_status(),
                Some(OpStatus::Unconfirmed | OpStatus::Failed)
            )
    }
}

/// An op's payload, stored as JSON in `outbox.payload`. Its shape follows the op's kind (the
/// JSON carries no tag of its own). Queued rows outlive app versions, so each shape must keep
/// serialising to exactly the JSON it always has: field names, field order and the skipped
/// empty fields (see the round-trip test).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Payload {
    Modify(LabelChange),
    Trash(TrashThreads),
    Send(SendPayload),
}

/// A `modify` op: labels to add and remove on whole threads, or on a whole mailbox.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct LabelChange {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) thread_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) add: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) remove: Vec<String>,
    /// A change to a whole mailbox (Mark all as read): a Gmail search for its mail. The
    /// change goes to every message it finds that arrived before the op was queued, cached
    /// or not, in place of reading each of `thread_ids` back from Gmail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) sweep: Option<String>,
}

/// A `trash` op: the threads moved to Trash.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct TrashThreads {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) thread_ids: Vec<String>,
}

/// A `send` op. A `cleanup` one keeps only `draft_id`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct SendPayload {
    /// Base64url RFC 2822 message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) raw: Option<String>,
    /// The conversation a reply belongs in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) thread_id: Option<String>,
    /// The saved Gmail draft this message came from, deleted once it is sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) draft_id: Option<String>,
}

impl SendPayload {
    pub(super) fn of(op: &DbOp) -> Result<Self, SyncError> {
        parse_payload(op)
    }
}

/// What [`Payload::scrub`] did to a label change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Scrubbed {
    Unchanged,
    Changed,
    /// Nothing is left to add or remove.
    Emptied,
}

pub(super) fn parse_payload<T: serde::de::DeserializeOwned>(op: &DbOp) -> Result<T, SyncError> {
    serde_json::from_str(&op.payload)
        .map_err(|e| SyncError::Db(anyhow::anyhow!("outbox op {} is corrupt: {e}", op.id)))
}

impl Payload {
    /// The op's payload, read in the shape of its kind (an unknown kind as a label change,
    /// which is how such an op is processed).
    pub(super) fn of(op: &DbOp) -> Result<Self, SyncError> {
        Ok(match op.op_kind() {
            Some(OpKind::Trash) => Payload::Trash(parse_payload(op)?),
            Some(OpKind::Send) => Payload::Send(parse_payload(op)?),
            Some(OpKind::Modify) | None => Payload::Modify(parse_payload(op)?),
        })
    }

    pub(super) fn kind(&self) -> OpKind {
        match self {
            Payload::Modify(_) => OpKind::Modify,
            Payload::Trash(_) => OpKind::Trash,
            Payload::Send(_) => OpKind::Send,
        }
    }

    pub(super) fn to_json(&self) -> anyhow::Result<String> {
        Ok(match self {
            Payload::Modify(p) => serde_json::to_string(p)?,
            Payload::Trash(p) => serde_json::to_string(p)?,
            Payload::Send(p) => serde_json::to_string(p)?,
        })
    }

    /// The threads a label or trash change covers (none for a send).
    pub(super) fn thread_ids(&self) -> &[String] {
        match self {
            Payload::Modify(p) => &p.thread_ids,
            Payload::Trash(p) => &p.thread_ids,
            Payload::Send(_) => &[],
        }
    }

    /// The conversations the op changes or sends into (none known for a whole-mailbox sweep).
    pub(super) fn touched_threads(&self) -> impl Iterator<Item = &String> {
        let reply = match self {
            Payload::Send(p) => p.thread_id.as_ref(),
            _ => None,
        };
        self.thread_ids().iter().chain(reply)
    }

    /// The Gmail search of a whole-mailbox change.
    pub(super) fn sweep(&self) -> Option<&str> {
        match self {
            Payload::Modify(p) => p.sweep.as_deref(),
            _ => None,
        }
    }

    /// The labels a change adds and removes (none for a trash or a send).
    pub(super) fn label_changes(&self) -> (&[String], &[String]) {
        match self {
            Payload::Modify(p) => (&p.add, &p.remove),
            _ => (&[], &[]),
        }
    }

    /// Drop repeated threads from a label or trash change, keeping the first of each.
    pub(super) fn dedup_threads(&mut self) {
        if let Payload::Modify(LabelChange { thread_ids, .. })
        | Payload::Trash(TrashThreads { thread_ids }) = self
        {
            let mut seen = BTreeSet::new();
            thread_ids.retain(|t| seen.insert(t.clone()));
        }
    }

    /// Take threads Gmail now has out of a label or trash change.
    pub(super) fn drop_threads(&mut self, done: &[String]) {
        match self {
            Payload::Modify(LabelChange { thread_ids, .. })
            | Payload::Trash(TrashThreads { thread_ids }) => {
                thread_ids.retain(|t| !done.contains(t))
            }
            Payload::Send(_) => {}
        }
    }

    /// Take deleted labels out of a label change.
    pub(super) fn scrub(&mut self, gone: &[String]) -> Scrubbed {
        let Payload::Modify(change) = self else {
            return Scrubbed::Unchanged;
        };
        let before = (change.add.len(), change.remove.len());
        change.add.retain(|l| !gone.contains(l));
        change.remove.retain(|l| !gone.contains(l));
        if (change.add.len(), change.remove.len()) == before {
            Scrubbed::Unchanged
        } else if change.add.is_empty() && change.remove.is_empty() {
            Scrubbed::Emptied
        } else {
            Scrubbed::Changed
        }
    }

    /// The op's effect on one message's labels.
    pub(super) fn apply(&self, labels: &[String]) -> Vec<String> {
        let mut out: Vec<String> = labels.to_vec();
        let (add, remove) = self.label_changes();
        out.retain(|l| !remove.contains(l));
        if add.iter().any(|l| l == "INBOX") {
            // Gmail takes a message out of Trash when it gets INBOX.
            out.retain(|l| l != "TRASH");
        }
        for l in add {
            if !out.contains(l) {
                out.push(l.clone());
            }
        }
        if matches!(self, Payload::Trash(_)) && !out.iter().any(|l| l == "TRASH") {
            out.push("TRASH".into());
        }
        out
    }
}
