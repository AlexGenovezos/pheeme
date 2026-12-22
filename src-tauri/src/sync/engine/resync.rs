//! The full resync, for when Gmail no longer has the history since the cursor.

use super::{unreadable, SyncEngine, SyncError};
use crate::db::{messages, settings, sync_state};
use crate::gmail::MessageFormat;
use crate::sync::events::SyncEvent;

/// Cached messages a full resync re-reads per sync. Between two of them the queued changes
/// are sent and new mail is checked, so neither waits for the whole mailbox.
pub const RESYNC_CHUNK: usize = 200;

impl SyncEngine {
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
    pub(super) async fn begin_resync(&self) -> Result<(), SyncError> {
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
}
