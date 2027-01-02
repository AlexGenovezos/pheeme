//! A throwaway on-disk database for tests, opened and migrated the way production does
//! ([`super::init_db`]). The directory is deleted when the [`TestDb`] is dropped.

use super::accounts::{insert_account, DbAccount};
use super::labels::DbLabel;
use super::messages::DbMessage;
use sqlx::SqlitePool;
use std::path::Path;

pub(crate) struct TestDb {
    dir: tempfile::TempDir,
    pub pool: SqlitePool,
}

impl TestDb {
    pub async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let pool = super::init_db(dir.path(), &crate::storage::test_key())
            .await
            .unwrap();
        Self { dir, pool }
    }

    /// [`TestDb::new`] with one account, `me@example.com`.
    pub async fn with_account(id: &str) -> Self {
        let db = Self::new().await;
        insert_account(
            &db.pool,
            &DbAccount {
                email: "me@example.com".into(),
                ..account(id)
            },
        )
        .await
        .unwrap();
        db
    }

    /// Connects account `id` as `{id}@example.com`.
    pub async fn add_account(&self, id: &str) {
        insert_account(&self.pool, &account(id)).await.unwrap();
    }

    /// The connected accounts, as the app lists them.
    pub async fn account_infos(&self) -> Vec<crate::accounts::AccountInfo> {
        super::accounts::list_accounts(&self.pool)
            .await
            .unwrap()
            .into_iter()
            .map(Into::into)
            .collect()
    }

    /// Opens the same database again, as after a restart.
    pub async fn reopen(&self) -> SqlitePool {
        super::init_db(self.dir(), &crate::storage::test_key())
            .await
            .unwrap()
    }

    /// The data directory, for files kept beside the database.
    pub fn dir(&self) -> &Path {
        self.dir.path()
    }
}

/// Account `id`, `{id}@example.com`.
pub(crate) fn account(id: &str) -> DbAccount {
    DbAccount {
        id: id.into(),
        email: format!("{id}@example.com"),
        display_name: None,
        profile_photo_url: None,
        client_id: "c".into(),
        history_id: None,
        created_at: 0,
        updated_at: 0,
        color: 1,
    }
}

/// A label with no colours, visibility or counts.
pub(crate) fn label(account_id: &str, id: &str, name: &str, kind: &str) -> DbLabel {
    DbLabel {
        id: id.into(),
        account_id: account_id.into(),
        name: name.into(),
        label_type: kind.into(),
        message_list_visibility: None,
        label_list_visibility: None,
        color_background: None,
        color_text: None,
        messages_total: 0,
        messages_unread: 0,
        threads_total: 0,
        threads_unread: 0,
    }
}

/// A read message with no labels, headers, body, date or attachment.
pub(crate) fn message(account_id: &str, id: &str, thread_id: &str) -> DbMessage {
    DbMessage {
        id: id.into(),
        account_id: account_id.into(),
        thread_id: thread_id.into(),
        label_ids: None,
        from_address: None,
        from_name: None,
        to_addresses: None,
        cc_addresses: None,
        subject: None,
        snippet: None,
        body_html: None,
        body_text: None,
        date: None,
        size_estimate: None,
        has_attachment: 0,
        is_read: 1,
        is_starred: 0,
        raw_headers: None,
        fully_fetched: 0,
        rfc822_message_id: None,
    }
}
