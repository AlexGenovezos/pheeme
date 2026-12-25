//! The account's labels: `labels.list` into the cache, and the colours it sometimes leaves out.

use super::{SyncEngine, SyncError};
use crate::db::{self, labels, threads};
use crate::lock::lock;
use crate::sync::convert;
use crate::sync::events::SyncEvent;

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
        *lock(&self.last_fetch)
    }

    fn stamp(&self) {
        *lock(&self.last_fetch) = Some((self.now)());
    }

    fn stale(&self) -> bool {
        self.last()
            .is_none_or(|t| (self.now)().saturating_duration_since(t) >= COLOR_REFETCH)
    }
}

impl SyncEngine {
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
}
