//! Sync engine and outbox scenarios against the in-memory [`FakeGmail`].

use super::engine::{now_ms, BackfillProgress, SyncEngine, FULL_BODY_DAYS};
use super::events::{RecordingEvents, SyncEvent};
use super::fake::{FakeGmail, FakeMsg};
use super::outbox;
use crate::db::accounts;
use crate::db::test_support::TestDb;
use crate::db::threads::{self, ThreadQuery};
use crate::db::{labels, messages, outbox as store};
use crate::gmail::GmailError;
use sqlx::SqlitePool;
use std::sync::Arc;

const ACCT: &str = "a1";

struct H {
    db: TestDb,
    pool: SqlitePool,
    fake: Arc<FakeGmail>,
    events: Arc<RecordingEvents>,
    engine: SyncEngine,
}

async fn harness() -> H {
    let db = TestDb::with_account(ACCT).await;
    let pool = db.pool.clone();
    let fake = Arc::new(FakeGmail::new());
    let events = Arc::new(RecordingEvents::default());
    let engine = SyncEngine::new(
        pool.clone(),
        fake.clone(),
        ACCT,
        events.clone(),
        Default::default(),
    );
    H {
        db,
        pool,
        fake,
        events,
        engine,
    }
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

async fn listed(pool: &SqlitePool, label: &str) -> Vec<String> {
    let ids = s(&[ACCT]);
    let page = threads::list_threads(
        pool,
        &ThreadQuery {
            account_ids: &ids,
            label_id: label,
            also_label_id: None,
            exclude_label_ids: &[],
            read_filter: None,
            before: None,
            limit: 500,
        },
    )
    .await
    .unwrap();
    page.threads.into_iter().map(|t| t.id).collect()
}

async fn cached_labels(pool: &SqlitePool, id: &str) -> Option<Vec<String>> {
    let mut l = messages::get_message(pool, ACCT, id)
        .await
        .unwrap()?
        .labels();
    l.sort();
    Some(l)
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

async fn history_id(pool: &SqlitePool) -> Option<String> {
    accounts::get_account(pool, ACCT)
        .await
        .unwrap()
        .unwrap()
        .history_id
}

fn network() -> GmailError {
    GmailError::Network("connection reset".into())
}

fn rejected() -> GmailError {
    GmailError::Api {
        status: 400,
        reason: Some("invalidArgument".into()),
        message: "Invalid label".into(),
    }
}

// ---- long histories and the full resync ---------------------------------------------

async fn fully_fetched(pool: &SqlitePool, id: &str) -> Option<(i64, Option<String>)> {
    messages::get_message(pool, ACCT, id)
        .await
        .unwrap()
        .map(|m| (m.fully_fetched, m.body_text))
}

#[tokio::test]
async fn relabelled_mail_that_is_not_cached_gets_its_body_only_inside_the_body_window() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("old", "t-old", &["UNREAD"]).days_ago(FULL_BODY_DAYS + 30));
    h.fake
        .seed(FakeMsg::new("recent", "t-recent", &["UNREAD"]).days_ago(5));
    h.engine.run_initial_sync().await.unwrap();
    assert!(cached_labels(&h.pool, "old").await.is_none());

    // Read on another device before the backfill got to them; and new mail.
    h.fake.relabel("old", &["INBOX"], &["UNREAD"]);
    h.fake.relabel("recent", &["INBOX"], &["UNREAD"]);
    h.fake.add(FakeMsg::new("new", "t-new", &["INBOX"]));
    h.engine.run_incremental_sync().await.unwrap();

    assert_eq!(cached_labels(&h.pool, "old").await, Some(s(&["INBOX"])));
    assert_eq!(
        fully_fetched(&h.pool, "old").await,
        Some((0, None)),
        "older than the body window: headers only, as the backfill stores it"
    );
    assert_eq!(cached_labels(&h.pool, "recent").await, Some(s(&["INBOX"])));
    assert_eq!(
        fully_fetched(&h.pool, "recent").await,
        Some((1, Some("Body of recent".into())))
    );
    assert_eq!(
        fully_fetched(&h.pool, "new").await,
        Some((1, Some("Body of new".into())))
    );
    assert_eq!(
        listed(&h.pool, "INBOX").await,
        s(&["t-new", "t-recent", "t-old"])
    );
    // The backfill leaves what sync cached alone, and opening the old one loads its body.
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    assert_eq!(cached_labels(&h.pool, "old").await, Some(s(&["INBOX"])));
    h.engine.load_thread_bodies("t-old").await.unwrap();
    assert_eq!(
        fully_fetched(&h.pool, "old").await,
        Some((1, Some("Body of old".into())))
    );
}

#[tokio::test]
async fn a_long_history_is_applied_in_steps_and_a_failure_keeps_the_steps_before_it() {
    use super::engine::HISTORY_CHUNK;
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    let start = history_id(&h.pool).await.unwrap();
    let total = HISTORY_CHUNK * 2 + 10;
    for n in 0..total {
        h.fake.add(FakeMsg::new(
            &format!("m{n:04}"),
            &format!("t{n:04}"),
            &["INBOX", "UNREAD"],
        ));
    }
    let latest = h.fake.history_id().to_string();
    h.events.take();

    // Gmail fails part-way through the second step.
    h.fake
        .fail_after("get_message", HISTORY_CHUNK + 5, network());
    assert!(h.engine.run_incremental_sync().await.is_err());
    let cached = |pool: SqlitePool| async move {
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM messages")
            .fetch_one(&pool)
            .await
            .unwrap() as usize
    };
    assert_eq!(
        cached(h.pool.clone()).await,
        HISTORY_CHUNK,
        "first step kept"
    );
    let cursor = history_id(&h.pool).await.unwrap();
    assert!(
        cursor != start && cursor != latest,
        "the cursor moved to the end of the first step: {cursor}"
    );
    assert_eq!(
        arrivals(&h.events).len(),
        HISTORY_CHUNK,
        "and its new mail was announced"
    );

    // The retry picks up after it: nothing is fetched or announced twice.
    let gets = h.fake.calls("get_message");
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(cached(h.pool.clone()).await, total);
    assert_eq!(h.fake.calls("get_message") - gets, total - HISTORY_CHUNK);
    assert_eq!(history_id(&h.pool).await.as_deref(), Some(latest.as_str()));
    assert_eq!(arrivals(&h.events).len(), total - HISTORY_CHUNK);
}

/// Thread ids announced as changed by the events recorded so far.
fn announced(events: &RecordingEvents) -> Vec<String> {
    let mut ids: Vec<String> = events
        .take()
        .into_iter()
        .filter_map(|e| match e {
            SyncEvent::MessagesUpdated {
                added,
                removed,
                modified,
                ..
            } => Some([added, removed, modified].concat()),
            _ => None,
        })
        .flatten()
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

#[tokio::test]
async fn resync_counts_mail_cached_inside_a_slice_while_it_reads_gmail() {
    use super::engine::RESYNC_CHUNK;
    let h = harness().await;
    let total = RESYNC_CHUNK * 2 + 10;
    for n in 0..total {
        let age = (total - n) as i64;
        h.fake
            .seed(FakeMsg::new(&format!("m{n:04}"), &format!("t{n:04}"), &[]).days_ago(age));
    }
    h.engine.run_initial_sync().await.unwrap();
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    h.fake.expire_history();
    h.engine.run_incremental_sync().await.unwrap();
    let checked =
        async || crate::db::sync_state::progress(&h.pool).await.unwrap()[0].resync_checked;
    assert_eq!(checked().await, Some(RESYNC_CHUNK as i64));

    // While the next slice waits for Gmail (its ids already chosen), the backfill caches one
    // message inside the slice's range and one below it.
    let gate = h.fake.hold_batch_gets();
    let waiting = h.fake.batch_waits();
    let meanwhile = async {
        waiting.notified().await;
        let mut row = messages::get_message(&h.pool, ACCT, "m0000")
            .await
            .unwrap()
            .unwrap();
        for id in [format!("m{:04}x", RESYNC_CHUNK + 5), "m0005x".to_owned()] {
            row.id = id;
            messages::upsert_message(&h.pool, &row).await.unwrap();
        }
        gate.add_permits(RESYNC_CHUNK);
    };
    let (slice, ()) = tokio::join!(h.engine.check_incremental_sync(), meanwhile);
    slice.unwrap();
    assert_eq!(
        crate::db::settings::resync_position(&h.pool, ACCT)
            .await
            .unwrap(),
        Some("m0010".to_owned())
    );
    assert_eq!(checked().await, Some(2 * RESYNC_CHUNK as i64 + 1));
}

#[tokio::test]
async fn resync_after_expired_history_goes_a_slice_per_sync_and_resumes_after_an_error() {
    use super::engine::RESYNC_CHUNK;
    use crate::db::settings;
    let h = harness().await;
    // Archived mail, so none of it is on the Inbox page; ids sort like their age.
    let total = RESYNC_CHUNK * 2 + 20;
    for n in 0..total {
        let age = (total - n) as i64;
        h.fake.seed(
            FakeMsg::new(&format!("m{n:04}"), &format!("t{n:04}"), &["UNREAD"]).days_ago(age),
        );
    }
    h.engine.run_initial_sync().await.unwrap();
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    let position = || settings::resync_position(&h.pool, ACCT);
    assert_eq!(position().await.unwrap(), None);
    let progress = || crate::db::sync_state::progress(&h.pool);
    assert_eq!(progress().await.unwrap()[0].resync_checked, None);

    // A week away: changes at both ends of the cache, a deletion, and new mail.
    let (newest, oldest) = (format!("m{:04}", total - 1), "m0000".to_owned());
    h.fake.relabel(&newest, &["STARRED"], &[]);
    h.fake.relabel(&oldest, &[], &["UNREAD"]);
    h.fake.delete("m0001");
    h.fake.add(FakeMsg::new("fresh", "t-fresh", &["INBOX"]));
    h.fake.expire_history();
    h.events.take();

    // The sync that finds the history gone: the Inbox shows, the cursor is current, and the
    // first slice (the newest cached mail) is re-read.
    let gets = h.fake.calls("get_message");
    assert!(h.engine.run_incremental_sync().await.unwrap());
    assert_eq!(listed(&h.pool, "INBOX").await, s(&["t-fresh"]));
    assert_eq!(
        history_id(&h.pool).await,
        Some(h.fake.history_id().to_string())
    );
    assert_eq!(h.fake.calls("get_message") - gets, RESYNC_CHUNK);
    assert_eq!(
        cached_labels(&h.pool, &newest).await,
        Some(s(&["STARRED", "UNREAD"]))
    );
    assert_eq!(
        cached_labels(&h.pool, &oldest).await,
        Some(s(&["UNREAD"])),
        "not reached yet"
    );
    let first = position().await.unwrap().expect("in progress");
    assert_eq!(first, format!("m{:04}", total - RESYNC_CHUNK));
    // The card counts how far the resync has got: the slice just re-read, out of every
    // cached message (the deleted one isn't reached yet; "fresh" sorts below the position).
    let p = &progress().await.unwrap()[0];
    assert_eq!(p.resync_checked, Some(RESYNC_CHUNK as i64));
    assert_eq!(p.synced_messages, total as i64 + 1);
    assert_eq!(
        announced(&h.events),
        s(&["t-fresh", &format!("t{:04}", total - 1)]),
        "only what changed is announced"
    );
    assert!(arrivals(&h.events).is_empty());

    // Mail that arrives meanwhile syncs as usual, even when the slice after it fails. Its id
    // sorts above the position, among the mail already re-read, so the count takes it in.
    h.fake
        .add(FakeMsg::new("n-later", "t-later", &["INBOX", "UNREAD"]));
    h.fake.fail_after("get_message", 1 + 5, network());
    assert!(h.engine.run_incremental_sync().await.is_err());
    assert_eq!(listed(&h.pool, "INBOX").await, s(&["t-later", "t-fresh"]));
    assert_eq!(arrivals(&h.events).len(), 1, "new mail is announced");
    assert_eq!(
        position().await.unwrap().as_deref(),
        Some(first.as_str()),
        "the failed slice is done again, not skipped"
    );
    let checked = async || progress().await.unwrap()[0].resync_checked;
    assert_eq!(checked().await, Some(RESYNC_CHUNK as i64 + 1));

    // A frequent check with no new history still does the next slice.
    assert_eq!(h.engine.check_incremental_sync().await.unwrap(), None);
    assert_eq!(
        position().await.unwrap(),
        Some(format!("m{:04}", total - 2 * RESYNC_CHUNK))
    );
    assert_eq!(checked().await, Some(2 * RESYNC_CHUNK as i64 + 1));
    assert_eq!(h.engine.check_incremental_sync().await.unwrap(), None);
    assert_eq!(position().await.unwrap(), None, "finished");
    assert_eq!(progress().await.unwrap()[0].resync_checked, None);
    assert_eq!(cached_labels(&h.pool, &oldest).await, Some(vec![]));
    assert!(cached_labels(&h.pool, "m0001").await.is_none());
    assert_eq!(
        announced(&h.events),
        s(&["t0000", "t0001"]),
        "again only what changed"
    );

    // Finished: a check with nothing new is silent again.
    let gets = h.fake.calls("get_message");
    assert_eq!(h.engine.check_incremental_sync().await.unwrap(), None);
    assert_eq!(h.fake.calls("get_message"), gets);
    assert!(h.events.take().is_empty());
}

#[tokio::test]
async fn resync_resumes_where_it_was_after_a_restart() {
    use super::engine::RESYNC_CHUNK;
    use crate::db::settings;
    let h = harness().await;
    for n in 0..RESYNC_CHUNK + 5 {
        h.fake.seed(
            FakeMsg::new(&format!("m{n:04}"), &format!("t{n:04}"), &["UNREAD"])
                .days_ago(400 - n as i64),
        );
    }
    h.engine.run_initial_sync().await.unwrap();
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    h.fake.relabel("m0000", &["STARRED"], &[]);
    h.fake.expire_history();
    h.engine.run_incremental_sync().await.unwrap();
    assert!(settings::resync_position(&h.pool, ACCT)
        .await
        .unwrap()
        .is_some());

    // The app quits and starts again: a new engine over the same database.
    let reopened = SyncEngine::new(
        h.pool.clone(),
        h.fake.clone(),
        ACCT,
        h.events.clone(),
        Default::default(),
    );
    let gets = h.fake.calls("get_message");
    reopened.run_incremental_sync().await.unwrap();
    assert_eq!(h.fake.calls("get_message") - gets, 5, "only the rest");
    assert_eq!(
        cached_labels(&h.pool, "m0000").await,
        Some(s(&["STARRED", "UNREAD"]))
    );
    assert_eq!(
        settings::resync_position(&h.pool, ACCT).await.unwrap(),
        None
    );
}

// ---- messages that can't be read ----------------------------------------------------

#[tokio::test]
async fn a_message_that_cannot_be_read_is_skipped_and_sync_moves_on() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("m1", "t1", &["INBOX"]).days_ago(1));
    h.fake
        .seed(FakeMsg::new("bad0", "t0", &["INBOX"]).days_ago(2));
    h.fake.mangle("bad0");
    h.engine.run_initial_sync().await.unwrap();
    assert_eq!(listed(&h.pool, "INBOX").await, s(&["t1"]));

    // New mail: one whose fetch can't be decoded, one that can't be parsed, one fine.
    h.fake.add(FakeMsg::new("bad1", "t2", &["INBOX"]));
    h.fake.add(FakeMsg::new("bad2", "t3", &["INBOX"]));
    h.fake.add(FakeMsg::new("m2", "t4", &["INBOX"]));
    h.fake.garble("bad1");
    h.fake.mangle("bad2");
    let after = h.fake.history_id().to_string();
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(listed(&h.pool, "INBOX").await, s(&["t4", "t1"]));
    assert_eq!(
        history_id(&h.pool).await.as_deref(),
        Some(after.as_str()),
        "the cursor moved past them"
    );
    let gets = h.fake.calls("get_message");
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(h.fake.calls("get_message"), gets, "not fetched again");

    // The backfill finishes too.
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    for bad in ["bad0", "bad1", "bad2"] {
        assert!(cached_labels(&h.pool, bad).await.is_none());
    }
}

#[tokio::test]
async fn a_passing_error_still_stops_the_sync() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    let before = history_id(&h.pool).await;
    h.fake.add(FakeMsg::new("m1", "t1", &["INBOX"]));
    for error in [
        network(),
        GmailError::RateLimit { retry_after: None },
        GmailError::Api {
            status: 503,
            reason: None,
            message: "backend error".into(),
        },
    ] {
        h.fake.fail_next("get_message", error);
        assert!(h.engine.run_incremental_sync().await.is_err());
        assert_eq!(history_id(&h.pool).await, before, "nothing applied");
        assert!(cached_labels(&h.pool, "m1").await.is_none());
    }
    h.engine.run_incremental_sync().await.unwrap();
    assert!(cached_labels(&h.pool, "m1").await.is_some());
}

#[tokio::test]
async fn opening_a_thread_with_an_unreadable_message_loads_the_others() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("m1", "t1", &["INBOX"]).days_ago(1));
    h.fake
        .seed(FakeMsg::new("m2", "t1", &["INBOX"]).days_ago(2));
    h.engine.run_initial_sync().await.unwrap();
    sqlx::query("UPDATE messages SET fully_fetched = 0, body_text = NULL, body_html = NULL")
        .execute(&h.pool)
        .await
        .unwrap();
    h.fake.mangle("m2");
    h.events.take();

    h.engine.load_thread_bodies("t1").await.unwrap();
    let body = |id: &'static str| {
        let pool = h.pool.clone();
        async move {
            messages::get_message(&pool, ACCT, id)
                .await
                .unwrap()
                .unwrap()
                .fully_fetched
        }
    };
    assert_eq!((body("m1").await, body("m2").await), (1, 0));

    // Only the unreadable one is left: asking again changes and announces nothing.
    h.events.take();
    h.engine.load_thread_bodies("t1").await.unwrap();
    assert!(h.events.names().is_empty());
}

// ---- initial sync -------------------------------------------------------------------

#[tokio::test]
async fn initial_sync_caches_inbox_threads_and_history_id() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("m1", "t1", &["INBOX", "UNREAD"]).days_ago(1));
    h.fake.seed(FakeMsg::new("m2", "t1", &["SENT"]).days_ago(0));
    h.fake
        .seed(FakeMsg::new("m3", "t2", &["INBOX"]).days_ago(2));
    h.fake
        .seed(FakeMsg::new("m4", "t3", &["INBOX"]).days_ago(3));
    h.fake.seed(FakeMsg::new("m5", "t4", &["SENT"]).days_ago(4));
    let before = h.fake.history_id().to_string();

    h.engine.run_initial_sync().await.unwrap();

    assert_eq!(listed(&h.pool, "INBOX").await, s(&["t1", "t2", "t3"]));
    assert!(
        cached_labels(&h.pool, "m2").await.is_some(),
        "whole thread is cached"
    );
    assert!(
        cached_labels(&h.pool, "m5").await.is_none(),
        "non-inbox mail waits for backfill"
    );
    let m1 = messages::get_message(&h.pool, ACCT, "m1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (m1.fully_fetched, m1.body_text.as_deref()),
        (1, Some("Body of m1"))
    );
    assert_eq!(history_id(&h.pool).await.as_deref(), Some(before.as_str()));
    let names = h.events.names();
    assert_eq!(names.first(), Some(&"sync:started"));
    assert_eq!(names.last(), Some(&"sync:completed"));
    assert!(names.contains(&"sync:messages_updated"));
}

#[tokio::test]
async fn initial_sync_stores_labels_and_counts_conversations_from_the_cache() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new(
        "m1",
        "t1",
        &["INBOX", "CATEGORY_PERSONAL", "UNREAD"],
    ));
    h.fake
        .seed(FakeMsg::new("m2", "t2", &["INBOX", "CATEGORY_SOCIAL"]));
    h.engine.run_initial_sync().await.unwrap();

    assert!(labels::get_label(&h.pool, ACCT, "STARRED")
        .await
        .unwrap()
        .is_some());
    // Counts come from the cache, so Gmail isn't asked for any label's counters.
    assert_eq!(h.fake.calls("get_label"), 0);
    let counts = threads::label_counts(&h.pool, ACCT, None)
        .await
        .unwrap()
        .unwrap()
        .counts;
    let count = |id: &str| {
        counts
            .iter()
            .find(|c| c.label_id == id)
            .map(|c| (c.total, c.unread))
    };
    assert_eq!(count("INBOX"), Some((2, 1)));
    assert_eq!(count("CATEGORY_PERSONAL"), Some((1, 1)));
    assert_eq!(count("CATEGORY_SOCIAL"), Some((1, 0)));
}

#[tokio::test]
async fn load_thread_bodies_fetches_unfetched_only_and_keeps_labels() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("m1", "t1", &["INBOX"]));
    h.engine.run_initial_sync().await.unwrap();
    // An old message cached from metadata only, with an optimistic star pending.
    h.fake.seed(FakeMsg::new("old", "t1", &[]).days_ago(400));
    {
        let mut row = messages::get_message(&h.pool, ACCT, "m1")
            .await
            .unwrap()
            .unwrap();
        row.id = "old".into();
        row.fully_fetched = 0;
        row.body_text = None;
        row.label_ids = Some("[\"STARRED\"]".into());
        messages::upsert_message(&h.pool, &row).await.unwrap();
    }
    let calls = h.fake.calls("get_message");

    h.engine.load_thread_bodies("t1").await.unwrap();

    assert_eq!(
        h.fake.calls("get_message"),
        calls + 1,
        "only the unfetched message"
    );
    let old = messages::get_message(&h.pool, ACCT, "old")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (old.fully_fetched, old.body_text.as_deref()),
        (1, Some("Body of old"))
    );
    assert_eq!(
        old.labels(),
        ["STARRED"],
        "labels untouched by body loading"
    );
}

#[tokio::test]
async fn bodies_land_when_sync_deletes_one_of_the_messages_meanwhile() {
    let h = harness().await;
    for id in ["m1", "m2"] {
        h.fake
            .seed(FakeMsg::new(id, "t1", &["INBOX"]).with_attachment(
                "a.pdf",
                "application/pdf",
                "att",
            ));
    }
    h.engine.run_initial_sync().await.unwrap();
    sqlx::query("UPDATE messages SET fully_fetched = 0, body_text = NULL")
        .execute(&h.pool)
        .await
        .unwrap();

    // Gmail answers with both bodies, then sync applies m1's deletion before they are stored.
    let calls = h.fake.calls("get_message");
    let lock = h.engine.write_lock().lock().await;
    let (loaded, ()) = tokio::join!(h.engine.load_thread_bodies("t1"), async {
        while h.fake.calls("get_message") < calls + 2 {
            tokio::task::yield_now().await;
        }
        messages::delete_message(&h.pool, ACCT, "m1").await.unwrap();
        drop(lock);
    });
    loaded.unwrap();
    let m2 = messages::get_message(&h.pool, ACCT, "m2").await.unwrap();
    assert_eq!(m2.unwrap().body_text.as_deref(), Some("Body of m2"));
}

#[tokio::test]
async fn a_search_never_brings_back_a_message_deleted_while_it_ran() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("m1", "t1", &["INBOX"]));
    h.engine.run_initial_sync().await.unwrap();
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    let mut reply = FakeMsg::new("m2", "t1", &["INBOX"]);
    reply.subject = "needle".into();
    h.fake.seed(reply);

    // Gmail answers with the whole thread, then sync applies m1's deletion before it is stored.
    let calls = h.fake.calls("get_thread");
    let lock = h.engine.write_lock().lock().await;
    let (found, ()) = tokio::join!(h.engine.search_gmail("needle", None), async {
        while h.fake.calls("get_thread") == calls {
            tokio::task::yield_now().await;
        }
        messages::delete_message(&h.pool, ACCT, "m1").await.unwrap();
        drop(lock);
    });
    assert_eq!(found.unwrap().0, ["t1"]);
    assert!(cached_labels(&h.pool, "m1").await.is_none());
    assert!(cached_labels(&h.pool, "m2").await.is_some());
}

// ---- incremental sync ---------------------------------------------------------------

#[tokio::test]
async fn incremental_applies_added_deleted_and_label_changes() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("m1", "t1", &["INBOX"]).days_ago(2));
    h.fake
        .seed(FakeMsg::new("m2", "t2", &["INBOX", "UNREAD"]).days_ago(1));
    h.engine.run_initial_sync().await.unwrap();
    h.events.take();

    h.fake.add(FakeMsg::new("m3", "t3", &["INBOX", "UNREAD"]));
    h.fake.delete("m1");
    h.fake.relabel("m2", &["STARRED"], &["UNREAD", "INBOX"]);

    assert!(h.engine.run_incremental_sync().await.unwrap());

    assert_eq!(listed(&h.pool, "INBOX").await, s(&["t3"]));
    assert_eq!(listed(&h.pool, "STARRED").await, s(&["t2"]));
    assert!(cached_labels(&h.pool, "m1").await.is_none());
    assert_eq!(
        history_id(&h.pool).await,
        Some(h.fake.history_id().to_string())
    );
    let updated = h.events.take().into_iter().find_map(|e| match e {
        SyncEvent::MessagesUpdated {
            added,
            removed,
            modified,
            ..
        } => Some((added, removed, modified)),
        _ => None,
    });
    assert_eq!(updated, Some((s(&["t3"]), s(&["t1"]), s(&["t2"]))));
}

#[tokio::test]
async fn incremental_paginates_all_pages() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    h.fake.set_history_page_size(2);
    for n in 0..5 {
        h.fake
            .add(FakeMsg::new(&format!("m{n}"), &format!("t{n}"), &["INBOX"]).days_ago(n));
    }
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(listed(&h.pool, "INBOX").await.len(), 5);
    assert_eq!(h.fake.calls("list_history"), 3);
}

#[tokio::test]
async fn incremental_records_its_steps_for_the_slow_sync_line() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    h.fake.set_history_page_size(2);
    for n in 0..3 {
        h.fake
            .add(FakeMsg::new(&format!("m{n}"), &format!("t{n}"), &["INBOX"]).days_ago(n));
    }
    h.engine.run_incremental_sync().await.unwrap();
    let phases = h.engine.phases();
    assert_eq!(phases.history_pages, 2);
    assert_eq!(phases.history_records, 3);

    // A quick check with nothing new lists one page and does nothing else.
    assert_eq!(h.engine.check_incremental_sync().await.unwrap(), None);
    let after = h.engine.phases();
    assert_eq!(after.history_pages, 3);
    assert_eq!(after.history_records, 3);
}

#[tokio::test]
async fn incremental_failed_second_page_applies_nothing() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    let start = history_id(&h.pool).await;
    h.fake.set_history_page_size(1);
    h.fake.add(FakeMsg::new("m1", "t1", &["INBOX"]));
    h.fake.add(FakeMsg::new("m2", "t2", &["INBOX"]));
    h.fake.fail_after("list_history", 1, network());

    assert!(h.engine.run_incremental_sync().await.is_err());
    assert!(listed(&h.pool, "INBOX").await.is_empty());
    assert_eq!(history_id(&h.pool).await, start);

    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(listed(&h.pool, "INBOX").await.len(), 2);
}

#[tokio::test]
async fn added_then_deleted_before_fetch_is_ignored() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    h.fake.add(FakeMsg::new("m1", "t1", &["INBOX"]));
    h.fake.add(FakeMsg::new("m2", "t2", &["INBOX"]));
    // Gone by the time we fetch it, but its deletion isn't in this history window yet.
    h.fake.fail_next(
        "get_message",
        crate::gmail::GmailError::Api {
            status: 404,
            reason: None,
            message: "Not Found".into(),
        },
    );
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(listed(&h.pool, "INBOX").await.len(), 1);
    assert!(h
        .events
        .take()
        .iter()
        .all(|e| !matches!(e, SyncEvent::Error { .. })));
}

#[tokio::test]
async fn history_expiry_reconciles_existing_cache() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("keep", "t1", &["INBOX"]).days_ago(1));
    h.fake
        .seed(FakeMsg::new("gone", "t2", &["INBOX"]).days_ago(2));
    h.fake
        .seed(FakeMsg::new("archived", "t3", &["INBOX"]).days_ago(3));
    h.engine.run_initial_sync().await.unwrap();

    h.fake.delete("gone");
    h.fake.relabel("archived", &[], &["INBOX"]);
    h.fake
        .seed(FakeMsg::new("old", "t4", &["SENT"]).days_ago(30));
    h.fake.expire_history();

    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(listed(&h.pool, "INBOX").await, s(&["t1"]));
    assert!(cached_labels(&h.pool, "gone").await.is_none());
    assert_eq!(cached_labels(&h.pool, "archived").await, Some(vec![]));
    assert_eq!(
        history_id(&h.pool).await,
        Some(h.fake.history_id().to_string())
    );
    assert!(h
        .events
        .take()
        .iter()
        .all(|e| !matches!(e, SyncEvent::Error { .. })));

    // Backfill was reset and picks up mail that was never cached.
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    assert_eq!(listed(&h.pool, "SENT").await, s(&["t4"]));
}

// ---- backfill -----------------------------------------------------------------------

#[tokio::test]
async fn backfill_pages_until_done_and_switches_to_metadata() {
    let h = harness().await;
    h.fake.set_list_page_size(2);
    h.fake.seed(FakeMsg::new("a", "ta", &["SENT"]).days_ago(1));
    h.fake.seed(FakeMsg::new("b", "tb", &["SENT"]).days_ago(2));
    h.fake.seed(FakeMsg::new("c", "tc", &["SENT"]).days_ago(10));
    h.fake
        .seed(FakeMsg::new("d", "td", &["SENT"]).days_ago(FULL_BODY_DAYS + 20));
    h.fake
        .seed(FakeMsg::new("e", "te", &["TRASH"]).days_ago(FULL_BODY_DAYS + 30));
    h.engine.run_initial_sync().await.unwrap();

    assert_eq!(
        h.engine.backfill_step().await.unwrap(),
        BackfillProgress::More
    );
    assert_eq!(
        h.engine.backfill_step().await.unwrap(),
        BackfillProgress::More
    );
    assert_eq!(
        h.engine.backfill_step().await.unwrap(),
        BackfillProgress::Done
    );
    assert_eq!(
        h.engine.backfill_step().await.unwrap(),
        BackfillProgress::Done
    );

    let full = |id: &'static str| {
        let pool = h.pool.clone();
        async move {
            messages::get_message(&pool, ACCT, id)
                .await
                .unwrap()
                .unwrap()
                .fully_fetched
        }
    };
    assert_eq!(full("a").await, 1);
    assert_eq!(full("d").await, 1, "page 2 itself is still fetched in full");
    assert_eq!(full("e").await, 0, "after the body window: metadata only");
    assert_eq!(
        listed(&h.pool, "TRASH").await,
        s(&["te"]),
        "spam/trash included"
    );
}

#[tokio::test]
async fn rate_limited_backfill_keeps_what_it_fetched() {
    let h = harness().await;
    for id in ["a", "b", "c", "d"] {
        h.fake
            .seed(FakeMsg::new(id, &format!("t{id}"), &["SENT"]).days_ago(1));
    }
    h.engine.run_initial_sync().await.unwrap();
    let before = h.fake.calls("get_message");
    // Two fetches succeed, the third is rate limited, the fourth succeeds.
    h.fake.fail_after(
        "get_message",
        2,
        GmailError::RateLimit { retry_after: None },
    );

    assert!(h.engine.backfill_step().await.is_err());
    assert_eq!(h.fake.calls("get_message") - before, 4);
    let mut cached = 0;
    for id in ["a", "b", "c", "d"] {
        if messages::get_message(&h.pool, ACCT, id)
            .await
            .unwrap()
            .is_some()
        {
            cached += 1;
        }
    }
    assert_eq!(cached, 3, "the successful fetches were saved");
    let progress = crate::db::sync_state::progress(&h.pool).await.unwrap();
    assert_eq!(progress[0].synced_messages, 3);
    assert_eq!(progress[0].total_messages, Some(4));
    assert!(!progress[0].complete);

    // The retry fetches only the message that failed, then finishes the page.
    assert_eq!(
        h.engine.backfill_step().await.unwrap(),
        BackfillProgress::Done
    );
    assert_eq!(h.fake.calls("get_message") - before, 5);
    let mut threads = listed(&h.pool, "SENT").await;
    threads.sort();
    assert_eq!(threads, s(&["ta", "tb", "tc", "td"]));
    let progress = crate::db::sync_state::progress(&h.pool).await.unwrap();
    assert_eq!(progress[0].synced_messages, 4);
    assert_eq!(progress[0].downloaded_messages, 4);
    assert!(progress[0].complete);
}

#[tokio::test]
async fn sync_progress_survives_reopening_and_distinguishes_inbox_readiness() {
    let h = harness().await;
    h.fake.set_list_page_size(1);
    h.fake.seed(FakeMsg::new("a", "ta", &["INBOX"]).days_ago(1));
    h.fake
        .seed(FakeMsg::new("b", "tb", &["SENT"]).days_ago(400));
    h.fake
        .seed(FakeMsg::new("c", "tc", &["TRASH"]).days_ago(500));
    let before = crate::db::sync_state::progress(&h.pool).await.unwrap();
    assert_eq!(before[0].total_messages, None);
    assert_eq!(before[0].synced_messages, 0);
    assert!(!before[0].complete);

    h.engine.run_initial_sync().await.unwrap();
    let progress = crate::db::sync_state::progress(&h.pool).await.unwrap();
    assert_eq!(progress[0].total_messages, Some(3));
    assert_eq!(progress[0].synced_messages, 1);
    assert!(
        !progress[0].complete,
        "inbox readiness isn't mailbox completion"
    );

    // A fresh engine uses the saved size and cursor; it needs no new profile call.
    let reopened = SyncEngine::new(
        h.pool.clone(),
        h.fake.clone(),
        ACCT,
        h.events.clone(),
        Default::default(),
    );
    let profile_calls = h.fake.calls("profile_history_id");
    while reopened.backfill_step().await.unwrap() == BackfillProgress::More {}
    assert_eq!(h.fake.calls("profile_history_id"), profile_calls);
    let progress = crate::db::sync_state::progress(&h.pool).await.unwrap();
    assert_eq!(progress[0].synced_messages, 3);
    assert_eq!(progress[0].downloaded_messages, 2);
    assert!(progress[0].complete);

    // Current totals stay correct as mail arrives after the backfill.
    h.fake.add(FakeMsg::new("d", "td", &["INBOX"]));
    reopened.run_incremental_sync().await.unwrap();
    let progress = crate::db::sync_state::progress(&h.pool).await.unwrap();
    assert_eq!(progress[0].total_messages, Some(4));
}

#[tokio::test]
async fn upgraded_backfill_reads_missing_total_and_empty_mailbox_completes() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    sqlx::query("UPDATE sync_state SET mailbox_messages_total = NULL")
        .execute(&h.pool)
        .await
        .unwrap();
    assert_eq!(
        h.engine.backfill_step().await.unwrap(),
        BackfillProgress::Done
    );
    // As background work, so it waits out a rate-limit cooldown like the rest of the backfill.
    assert_eq!(h.fake.background_calls("profile_history_id"), 1);
    let progress = crate::db::sync_state::progress(&h.pool).await.unwrap();
    assert_eq!(progress[0].total_messages, Some(0));
    assert_eq!(progress[0].synced_messages, 0);
    assert!(progress[0].complete);
    assert_eq!(
        crate::db::sync_state::mailbox_total(&h.pool, ACCT)
            .await
            .unwrap(),
        Some(0)
    );
}

#[tokio::test]
async fn backfill_does_not_overwrite_newer_cache() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("m1", "t1", &["INBOX"]));
    h.engine.run_initial_sync().await.unwrap();
    // Cache moved on (e.g. a pending star) while the server copy says otherwise.
    let mut conn = h.pool.acquire().await.unwrap();
    messages::set_labels(&mut conn, ACCT, "m1", &s(&["INBOX", "STARRED"]))
        .await
        .unwrap();
    drop(conn);
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(s(&["INBOX", "STARRED"]))
    );
}

#[tokio::test]
async fn backfill_skips_messages_deleted_by_sync() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("m1", "t1", &["SENT"]));
    h.engine.run_initial_sync().await.unwrap();
    // Sync deleted m1 after backfill fetched its page (tombstone recorded under the lock).
    h.engine.write_lock().lock().await.insert("m1".into());
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    assert!(cached_labels(&h.pool, "m1").await.is_none());
    assert!(
        h.engine.write_lock().lock().await.is_empty(),
        "cleared when backfill completes"
    );
}

#[tokio::test]
async fn sync_keeps_no_tombstones_once_backfill_is_done() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("m1", "t1", &["INBOX"]));
    h.engine.run_initial_sync().await.unwrap();
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    h.fake.delete("m1");
    h.engine.run_incremental_sync().await.unwrap();
    assert!(cached_labels(&h.pool, "m1").await.is_none());
    assert!(
        h.engine.write_lock().lock().await.is_empty(),
        "no backfill left to resurrect it, so nothing to remember"
    );
}

// ---- outbox -------------------------------------------------------------------------

async fn synced_inbox(h: &H, msgs: Vec<FakeMsg>) {
    for m in msgs {
        h.fake.seed(m);
    }
    h.engine.run_initial_sync().await.unwrap();
    h.events.take();
}

async fn archive(h: &H, thread: &str) -> String {
    outbox::enqueue_modify(&h.pool, ACCT, &s(&[thread]), &[], &s(&["INBOX"]))
        .await
        .unwrap()
        .unwrap()
        .op_id
}

async fn star(h: &H, thread: &str) -> String {
    outbox::enqueue_modify(&h.pool, ACCT, &s(&[thread]), &s(&["STARRED"]), &[])
        .await
        .unwrap()
        .unwrap()
        .op_id
}

async fn ops(h: &H) -> Vec<store::DbOp> {
    store::for_account(&h.pool, ACCT).await.unwrap()
}

fn server_labels(h: &H, id: &str) -> Vec<String> {
    sorted(h.fake.message(id).unwrap().labels)
}

#[tokio::test]
async fn enqueue_archive_applies_locally_and_persists_op() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX", "UNREAD"])]).await;
    archive(&h, "t1").await;
    assert!(listed(&h.pool, "INBOX").await.is_empty());
    assert_eq!(cached_labels(&h.pool, "m1").await, Some(s(&["UNREAD"])));
    let ops = ops(&h).await;
    assert_eq!((ops.len(), ops[0].status.as_str()), (1, "pending"));
    assert_eq!(
        server_labels(&h, "m1"),
        s(&["INBOX", "UNREAD"]),
        "nothing sent yet"
    );
    assert!(outbox::enqueue_trash(&h.pool, ACCT, &s(&["nope"]))
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn an_unreadable_queued_change_is_dropped_and_the_rest_still_go() {
    let h = harness().await;
    synced_inbox(
        &h,
        vec![
            FakeMsg::new("m1", "t1", &["INBOX"]),
            FakeMsg::new("m2", "t2", &["INBOX"]),
        ],
    )
    .await;
    let corrupt = archive(&h, "t1").await;
    star(&h, "t2").await;
    sqlx::query("UPDATE outbox SET payload = 'not json' WHERE id = ?")
        .bind(&corrupt)
        .execute(&h.pool)
        .await
        .unwrap();

    assert!(outbox::process(&h.engine, now_ms()).await.unwrap());
    h.engine.run_incremental_sync().await.unwrap();

    assert!(
        ops(&h).await.is_empty(),
        "the corrupt op is gone, not stuck"
    );
    assert_eq!(server_labels(&h, "m2"), s(&["INBOX", "STARRED"]));
    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(s(&["INBOX"])),
        "the dropped change is undone locally"
    );
}

#[tokio::test]
async fn an_unreadable_send_fails_so_its_window_comes_back() {
    let h = harness().await;
    let op = send_op(&h).await;
    sqlx::query("UPDATE outbox SET payload = 'not json', next_attempt_at = 0 WHERE id = ?")
        .bind(&op.id)
        .execute(&h.pool)
        .await
        .unwrap();
    h.events.take();

    outbox::process(&h.engine, now_ms()).await.unwrap();

    assert!(
        op_status(&h, &op.id).await.is_none(),
        "the corrupt send is gone"
    );
    assert!(h.fake.sent().is_empty());
    assert!(h.events.take().iter().any(|e| matches!(
        e,
        SyncEvent::SendStatus { op_id, status, .. } if op_id == &op.id && status == "failed"
    )));
}

#[tokio::test]
async fn moving_trashed_mail_to_the_inbox_takes_it_out_of_trash() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX", "UNREAD"])]).await;
    // A filter (or another device) trashed it.
    h.fake.relabel("m1", &["TRASH"], &["INBOX"]);
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(s(&["TRASH", "UNREAD"]))
    );

    outbox::enqueue_modify(&h.pool, ACCT, &s(&["t1"]), &s(&["INBOX"]), &[])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(s(&["INBOX", "UNREAD"]))
    );
    assert!(listed(&h.pool, "TRASH").await.is_empty());

    outbox::process(&h.engine, now_ms()).await.unwrap();
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(server_labels(&h, "m1"), s(&["INBOX", "UNREAD"]));
    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(s(&["INBOX", "UNREAD"]))
    );
}

#[tokio::test]
async fn a_big_change_keeps_what_gmail_took_when_it_is_refused_partway() {
    let h = harness().await;
    let threads: Vec<String> = (0..40).map(|n| format!("t{n}")).collect();
    synced_inbox(
        &h,
        (0..40)
            .map(|n| FakeMsg::new(&format!("m{n}"), &format!("t{n}"), &["INBOX"]).days_ago(1))
            .collect(),
    )
    .await;
    outbox::enqueue_modify(&h.pool, ACCT, &threads, &s(&["STARRED"]), &[])
        .await
        .unwrap()
        .unwrap();
    // Gmail's quota runs out partway through the second batch.
    let limited = || GmailError::RateLimit { retry_after: None };
    h.fake
        .fail_after("get_thread", outbox::OP_BATCH_THREADS + 5, limited());

    outbox::process(&h.engine, now_ms()).await.unwrap();
    let first: Vec<String> = (0..outbox::OP_BATCH_THREADS)
        .map(|n| format!("m{n}"))
        .collect();
    for id in &first {
        assert_eq!(server_labels(&h, id), s(&["INBOX", "STARRED"]), "{id}");
    }
    assert_eq!(server_labels(&h, "m39"), s(&["INBOX"]), "not yet");
    let payload: serde_json::Value = serde_json::from_str(&ops(&h).await[0].payload).unwrap();
    assert_eq!(
        payload["thread_ids"].as_array().unwrap().len(),
        40 - outbox::OP_BATCH_THREADS,
        "done batches leave the op"
    );

    let reads = h.fake.calls("get_thread");
    outbox::process(&h.engine, now_ms() + 3_600_000)
        .await
        .unwrap();
    assert_eq!(server_labels(&h, "m39"), s(&["INBOX", "STARRED"]));
    assert!(ops(&h).await.is_empty());
    assert_eq!(
        h.fake.calls("get_thread") - reads,
        40 - outbox::OP_BATCH_THREADS,
        "only the rest is read again"
    );
}

#[tokio::test]
async fn a_change_to_other_conversations_goes_ahead_of_one_waiting_for_gmail() {
    let h = harness().await;
    synced_inbox(
        &h,
        vec![
            FakeMsg::new("m1", "t1", &["INBOX"]).days_ago(1),
            FakeMsg::new("m2", "t2", &["INBOX", "UNREAD"]).days_ago(2),
        ],
    )
    .await;
    star(&h, "t1").await;
    h.fake
        .fail_next("get_thread", GmailError::RateLimit { retry_after: None });
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(ops(&h).await.len(), 1, "the star waits out its backoff");

    // The user reads t2, then archives t1, while the star is still waiting.
    outbox::enqueue_modify(&h.pool, ACCT, &s(&["t2"]), &[], &s(&["UNREAD"]))
        .await
        .unwrap()
        .unwrap();
    archive(&h, "t1").await;
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(server_labels(&h, "m2"), s(&["INBOX"]), "read went ahead");
    assert_eq!(
        server_labels(&h, "m1"),
        s(&["INBOX"]),
        "the archive stays behind the star on its conversation"
    );
    assert_eq!(ops(&h).await.len(), 2);

    outbox::process(&h.engine, now_ms() + 3_600_000)
        .await
        .unwrap();
    assert_eq!(server_labels(&h, "m1"), s(&["STARRED"]));
    assert!(ops(&h).await.is_empty());
}

#[tokio::test]
async fn ops_survive_restart_and_replay_in_order() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX"]).days_ago(1)]).await;
    star(&h, "t1").await;
    archive(&h, "t1").await;

    // Restart: a fresh pool on the same file.
    let pool = crate::db::init_db(h.db.dir(), &crate::storage::test_key())
        .await
        .unwrap();
    let engine = SyncEngine::new(
        pool,
        h.fake.clone(),
        ACCT,
        h.events.clone(),
        Default::default(),
    );
    assert!(outbox::process(&engine, now_ms()).await.unwrap());

    assert_eq!(h.fake.calls("batch_modify"), 2);
    assert_eq!(server_labels(&h, "m1"), s(&["STARRED"]));
    assert!(ops(&h).await.is_empty());
}

#[tokio::test]
async fn sync_during_pending_op_keeps_optimistic_state() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX", "UNREAD"])]).await;
    archive(&h, "t1").await;
    // Another device marks it read before our archive reaches Gmail.
    h.fake.relabel("m1", &[], &["UNREAD"]);

    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(vec![]),
        "read applied, still archived"
    );
    assert!(listed(&h.pool, "INBOX").await.is_empty());

    // Our own change comes back through history: a no-op.
    outbox::process(&h.engine, now_ms()).await.unwrap();
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(cached_labels(&h.pool, "m1").await, Some(vec![]));
    assert_eq!(server_labels(&h, "m1"), Vec::<String>::new());
}

#[tokio::test]
async fn pending_op_survives_full_refetch_after_history_expiry() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX"])]).await;
    archive(&h, "t1").await;
    // Offline for a week: the reconcile refetches the Inbox, where m1 still is on Gmail.
    h.fake.expire_history();
    h.engine.run_incremental_sync().await.unwrap();
    assert!(
        listed(&h.pool, "INBOX").await.is_empty(),
        "pending archive re-applied"
    );
    assert_eq!(cached_labels(&h.pool, "m1").await, Some(vec![]));
}

#[tokio::test]
async fn new_message_after_archive_is_not_archived() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX"]).days_ago(1)]).await;
    archive(&h, "t1").await;
    h.fake
        .add(FakeMsg::new("m2", "t1", &["INBOX", "UNREAD"]).at(now_ms() + 60_000));
    h.engine.run_incremental_sync().await.unwrap();
    outbox::process(&h.engine, now_ms()).await.unwrap();
    h.engine.run_incremental_sync().await.unwrap();

    assert_eq!(server_labels(&h, "m2"), s(&["INBOX", "UNREAD"]));
    assert_eq!(
        cached_labels(&h.pool, "m2").await,
        Some(s(&["INBOX", "UNREAD"]))
    );
    assert_eq!(cached_labels(&h.pool, "m1").await, Some(vec![]));
    assert_eq!(
        listed(&h.pool, "INBOX").await,
        s(&["t1"]),
        "the new reply brings it back"
    );
}

#[tokio::test]
async fn archive_includes_older_uncached_messages() {
    let h = harness().await;
    let mut msgs: Vec<FakeMsg> = (0..super::engine::INITIAL_THREADS as i64)
        .map(|n| FakeMsg::new(&format!("n{n}"), &format!("tn{n}"), &["INBOX"]).days_ago(n))
        .collect();
    msgs.push(FakeMsg::new("old", "t1", &["INBOX"]).days_ago(100));
    synced_inbox(&h, msgs).await;
    assert!(cached_labels(&h.pool, "old").await.is_none());
    h.fake.add(FakeMsg::new("reply", "t1", &["INBOX"]));
    h.engine.run_incremental_sync().await.unwrap();

    archive(&h, "t1").await;
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(server_labels(&h, "old"), Vec::<String>::new());
    assert_eq!(server_labels(&h, "reply"), Vec::<String>::new());
}

#[tokio::test]
async fn sweep_marks_the_whole_tab_read_on_gmail_but_not_later_mail() {
    let h = harness().await;
    let promo = &["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"];
    let mut msgs: Vec<FakeMsg> = (0..super::engine::INITIAL_THREADS as i64)
        .map(|n| FakeMsg::new(&format!("n{n}"), &format!("tn{n}"), &["INBOX"]).days_ago(n))
        .collect();
    msgs.push(FakeMsg::new("m1", "t1", promo));
    // Unread but archived on its own, in a conversation that is in the Inbox.
    msgs.push(FakeMsg::new("m0", "t1", &["UNREAD", "CATEGORY_PROMOTIONS"]).days_ago(1));
    msgs.push(FakeMsg::new(
        "social",
        "t2",
        &["INBOX", "UNREAD", "CATEGORY_SOCIAL"],
    ));
    msgs.push(FakeMsg::new("old", "t3", promo).days_ago(100));
    synced_inbox(&h, msgs).await;
    assert!(
        cached_labels(&h.pool, "old").await.is_none(),
        "not downloaded yet"
    );

    let sweep = "in:inbox is:unread category:promotions";
    outbox::enqueue_sweep(&h.pool, ACCT, &s(&["t1"]), &[], &s(&["UNREAD"]), sweep)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(s(&["CATEGORY_PROMOTIONS", "INBOX"])),
        "read in the cache at once"
    );
    h.fake
        .add(FakeMsg::new("later", "t4", promo).at(now_ms() + 60_000));

    let reads = h.fake.calls("get_thread");
    assert!(outbox::process(&h.engine, now_ms()).await.unwrap());
    assert_eq!(
        server_labels(&h, "m1"),
        s(&["CATEGORY_PROMOTIONS", "INBOX"])
    );
    assert_eq!(server_labels(&h, "m0"), s(&["CATEGORY_PROMOTIONS"]));
    assert_eq!(
        server_labels(&h, "old"),
        s(&["CATEGORY_PROMOTIONS", "INBOX"])
    );
    assert_eq!(
        server_labels(&h, "social"),
        s(&["CATEGORY_SOCIAL", "INBOX", "UNREAD"])
    );
    assert_eq!(
        server_labels(&h, "later"),
        sorted(s(promo)),
        "arrived after the click"
    );
    assert_eq!(h.fake.calls("get_thread"), reads, "no per-thread reads");
    assert!(ops(&h).await.is_empty());
}

#[tokio::test]
async fn sweep_is_queued_with_nothing_cached() {
    let h = harness().await;
    let sweep = "in:inbox is:unread category:promotions";
    assert!(
        outbox::enqueue_sweep(&h.pool, ACCT, &[], &[], &s(&["UNREAD"]), sweep)
            .await
            .unwrap()
            .is_some()
    );
    h.fake
        .add(FakeMsg::new("m1", "t1", &["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"]).days_ago(1));
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(
        server_labels(&h, "m1"),
        s(&["CATEGORY_PROMOTIONS", "INBOX"])
    );
}

const PROMO_SWEEP: &str = "in:inbox is:unread category:promotions";

/// A synced Inbox with unread promotion `m1`/`t1` and plain `m2`/`t2`, and a queued
/// Mark all as read for the Promotions tab.
async fn queued_sweep(h: &H) -> String {
    synced_inbox(
        h,
        vec![
            FakeMsg::new("m1", "t1", &["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"]),
            FakeMsg::new("m2", "t2", &["INBOX"]).days_ago(1),
        ],
    )
    .await;
    outbox::enqueue_sweep(
        &h.pool,
        ACCT,
        &s(&["t1"]),
        &[],
        &s(&["UNREAD"]),
        PROMO_SWEEP,
    )
    .await
    .unwrap()
    .unwrap()
    .op_id
}

#[tokio::test]
async fn a_waiting_sweep_holds_later_label_changes_but_not_sends() {
    let h = harness().await;
    let sweep = queued_sweep(&h).await;
    let first = send_op(&h).await;
    archive(&h, "t2").await;
    h.fake.fail_next("search_messages", network());

    // The pass in which Gmail fails the sweep: the send behind it still goes.
    let now = now_ms();
    outbox::process(&h.engine, now).await.unwrap();
    assert_eq!(h.fake.sent().len(), 1, "a send doesn't wait for the sweep");
    assert!(op_status(&h, &first.id).await.is_none());
    assert_eq!(
        h.fake.calls("batch_modify"),
        0,
        "the archive waits its turn"
    );
    assert_eq!(server_labels(&h, "m2"), s(&["INBOX"]));
    let waiting = store::get(&h.pool, &sweep).await.unwrap().unwrap();
    assert!(waiting.next_attempt_at > now && waiting.attempts == 1);

    // While the sweep backs off: the same for a send queued now, even a reply in the
    // conversation whose archive waits for the sweep.
    let options = outbox::SendOptions {
        thread_id: Some("t2".into()),
        ..Default::default()
    };
    let second = outbox::queue_send(&h.pool, ACCT, RAW, &options)
        .await
        .unwrap();
    outbox::process(&h.engine, now + 1).await.unwrap();
    assert_eq!(h.fake.sent().len(), 2);
    assert!(op_status(&h, &second).await.is_none());
    assert_eq!(h.fake.calls("batch_modify"), 0);

    outbox::process(&h.engine, now + 60_000).await.unwrap();
    assert!(ops(&h).await.is_empty());
    assert_eq!(
        server_labels(&h, "m1"),
        s(&["CATEGORY_PROMOTIONS", "INBOX"])
    );
    assert!(
        server_labels(&h, "m2").is_empty(),
        "archived after the sweep"
    );
}

#[tokio::test]
async fn rejected_op_rolls_back_with_later_ops_reapplied() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX"])]).await;
    let starred = star(&h, "t1").await;
    archive(&h, "t1").await;
    h.fake.fail_next("batch_modify", rejected());

    outbox::process(&h.engine, now_ms()).await.unwrap();

    assert_eq!(
        server_labels(&h, "m1"),
        Vec::<String>::new(),
        "archive still went through"
    );
    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(vec![]),
        "star rolled back, archive kept"
    );
    let rejected = h.events.take().into_iter().find_map(|e| match e {
        SyncEvent::OpRejected { op_id, .. } => Some(op_id),
        _ => None,
    });
    assert_eq!(rejected, Some(starred));
    assert!(ops(&h).await.is_empty());
}

#[tokio::test]
async fn network_failure_keeps_op_pending_and_blocks_later_ops_on_its_conversation() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX"])]).await;
    archive(&h, "t1").await;
    star(&h, "t1").await;
    h.fake
        .fail_next("get_thread", GmailError::Offline("no route".into()));

    let now = now_ms();
    assert!(!outbox::process(&h.engine, now).await.unwrap());
    let queued = ops(&h).await;
    assert_eq!(queued.len(), 2);
    assert!(queued[0].next_attempt_at > now && queued[0].attempts == 1);
    assert_eq!(h.fake.calls("batch_modify"), 0, "later op waits its turn");
    assert!(
        !outbox::process(&h.engine, now + 1).await.unwrap(),
        "still backing off"
    );
    assert!(
        listed(&h.pool, "INBOX").await.is_empty(),
        "optimistic state kept"
    );

    assert!(outbox::process(&h.engine, now + 60_000).await.unwrap());
    assert!(ops(&h).await.is_empty());
    assert_eq!(server_labels(&h, "m1"), s(&["STARRED"]));
}

#[tokio::test]
async fn rebase_only_touches_requested_threads() {
    let h = harness().await;
    synced_inbox(
        &h,
        vec![
            FakeMsg::new("m1", "t1", &["INBOX"]),
            FakeMsg::new("m2", "t2", &["INBOX"]),
        ],
    )
    .await;
    outbox::enqueue_modify(&h.pool, ACCT, &s(&["t1", "t2"]), &s(&["STARRED"]), &[])
        .await
        .unwrap();
    outbox::enqueue_modify(&h.pool, ACCT, &s(&["t2"]), &[], &s(&["STARRED"]))
        .await
        .unwrap();
    // Only t1 changes on Gmail.
    h.fake.relabel("m1", &["IMPORTANT"], &[]);
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(
        cached_labels(&h.pool, "m2").await,
        Some(s(&["INBOX"])),
        "the later unstar stands"
    );
    assert_eq!(listed(&h.pool, "STARRED").await, s(&["t1"]));
}

#[tokio::test]
async fn backfilled_older_message_joins_pending_archive() {
    let h = harness().await;
    let mut msgs: Vec<FakeMsg> = (0..super::engine::INITIAL_THREADS as i64)
        .map(|n| FakeMsg::new(&format!("n{n}"), &format!("tn{n}"), &["INBOX"]).days_ago(n))
        .collect();
    msgs.push(FakeMsg::new("old", "t1", &["INBOX"]).days_ago(100));
    synced_inbox(&h, msgs).await;
    h.fake.add(FakeMsg::new("reply", "t1", &["INBOX"]));
    h.engine.run_incremental_sync().await.unwrap();
    archive(&h, "t1").await;

    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}

    assert!(cached_labels(&h.pool, "old").await.is_some());
    assert!(
        !listed(&h.pool, "INBOX").await.contains(&"t1".to_string()),
        "still archived"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn backfill_page_from_before_a_reset_is_discarded() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("m1", "t1", &["SENT"]));
    h.engine.run_initial_sync().await.unwrap();
    // A reconcile resets the backfill while this page is being fetched.
    let pool = h.pool.clone();
    h.fake.before_next_batch_get(move || {
        let handle = tokio::runtime::Handle::current();
        std::thread::spawn(move || {
            handle.block_on(async {
                let mut conn = pool.acquire().await.unwrap();
                crate::db::sync_state::reset_backfill(&mut conn, ACCT)
                    .await
                    .unwrap();
            })
        })
        .join()
        .unwrap();
    });
    assert_eq!(
        h.engine.backfill_step().await.unwrap(),
        BackfillProgress::More
    );
    assert!(
        cached_labels(&h.pool, "m1").await.is_none(),
        "stale page not written"
    );
    let state = crate::db::sync_state::get(&h.pool, ACCT).await.unwrap();
    assert!(!state.backfill_complete, "reset not overwritten");
    while h.engine.backfill_step().await.unwrap() == BackfillProgress::More {}
    assert!(cached_labels(&h.pool, "m1").await.is_some());
}

#[tokio::test]
async fn second_rejection_does_not_resurrect_the_first() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX"])]).await;
    star(&h, "t1").await;
    archive(&h, "t1").await;
    h.fake.fail_next("batch_modify", rejected());
    h.fake.fail_next("batch_modify", rejected());
    // The first rollback reads Gmail's labels; the second can't.
    h.fake.fail_after("get_message", 1, network());

    outbox::process(&h.engine, now_ms()).await.unwrap();

    assert_eq!(cached_labels(&h.pool, "m1").await, Some(s(&["INBOX"])));
    assert!(ops(&h).await.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rollback_restores_targets_added_during_its_refetch() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX"])]).await;
    let op_id = archive(&h, "t1").await;
    h.fake.fail_next("batch_modify", rejected());
    // While rollback asks Gmail for m1, backfill caches an older message of t1 and the
    // pending archive takes it as a target.
    let pool = h.pool.clone();
    h.fake.before_next_batch_get(move || {
        let handle = tokio::runtime::Handle::current();
        std::thread::spawn(move || {
            handle.block_on(async {
                let mut row = messages::get_message(&pool, ACCT, "m1")
                    .await
                    .unwrap()
                    .unwrap();
                row.id = "old".into();
                row.date = Some(0);
                row.label_ids = Some("[]".into());
                messages::upsert_message(&pool, &row).await.unwrap();
                let target = store::DbOpMessage {
                    op_id,
                    account_id: ACCT.into(),
                    message_id: "old".into(),
                    thread_id: "t1".into(),
                    prior_label_ids: "[\"INBOX\"]".into(),
                };
                store::add_target(&pool, &target).await.unwrap();
            })
        })
        .join()
        .unwrap();
    });

    outbox::process(&h.engine, now_ms()).await.unwrap();

    assert_eq!(cached_labels(&h.pool, "old").await, Some(s(&["INBOX"])));
    assert_eq!(cached_labels(&h.pool, "m1").await, Some(s(&["INBOX"])));
    assert!(ops(&h).await.is_empty());
}

// ---- sends --------------------------------------------------------------------------

const RAW: &[u8] = b"From: me@example.com\r\nTo: you@example.com\r\nSubject: Hi\r\n\r\nHello";

async fn send_op(h: &H) -> store::DbOp {
    let id = outbox::queue_send(&h.pool, ACCT, RAW, &outbox::SendOptions::default())
        .await
        .unwrap();
    store::get(&h.pool, &id).await.unwrap().unwrap()
}

async fn op_status(h: &H, id: &str) -> Option<String> {
    store::get(&h.pool, id).await.unwrap().map(|o| o.status)
}

#[tokio::test]
async fn queue_send_adds_message_id_and_sends() {
    let h = harness().await;
    let op = send_op(&h).await;
    let mid = op.rfc822_message_id.clone().unwrap();
    assert!(mid.starts_with('<') && mid.ends_with("@pheeme.app>"));
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(h.fake.sent().len(), 1);
    assert!(op_status(&h, &op.id).await.is_none());
    let raw = crate::gmail::mime::decode_base64url(&h.fake.sent()[0]).unwrap();
    assert!(String::from_utf8(raw)
        .unwrap()
        .starts_with(&format!("Message-ID: {mid}\r\n")));
}

#[tokio::test]
async fn ambiguous_send_never_resends_and_confirms_via_search() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    let op = send_op(&h).await;
    h.fake.deliver_then_fail(network());
    let t = now_ms();

    outbox::process(&h.engine, t).await.unwrap();
    assert_eq!(op_status(&h, &op.id).await.as_deref(), Some("checking"));
    // Search fails at the first check: not counted, retried.
    h.fake
        .fail_next("search_messages", GmailError::Offline("x".into()));
    outbox::process(&h.engine, t + 30_000).await.unwrap();
    let after = store::get(&h.pool, &op.id).await.unwrap().unwrap();
    assert_eq!((after.status.as_str(), after.checks_done), ("checking", 0));
    outbox::process(&h.engine, t + 60_000).await.unwrap();

    assert!(op_status(&h, &op.id).await.is_none(), "found in Sent");
    assert_eq!(h.fake.sent().len(), 1, "never sent twice");
    assert_eq!(h.fake.calls("send_message"), 1);
}

#[tokio::test]
async fn interrupted_send_is_confirmed_not_resent() {
    let h = harness().await;
    let op = send_op(&h).await;
    // The app died after marking the send in flight.
    let progress = store::OpProgress {
        status: outbox::CHECKING,
        attempts: 1,
        next_attempt_at: 0,
        checks_done: 0,
        last_error: None,
    };
    store::update_progress(&h.pool, &op.id, &progress, 0)
        .await
        .unwrap();
    for n in 0..4 {
        outbox::process(&h.engine, now_ms() + n * 3_600_000)
            .await
            .unwrap();
    }
    assert_eq!(h.fake.calls("send_message"), 0);
    assert_eq!(op_status(&h, &op.id).await.as_deref(), Some("unconfirmed"));
}

#[tokio::test]
async fn unconfirmed_send_is_cleared_by_sync_but_not_by_a_draft() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    let op = send_op(&h).await;
    let mid = op.rfc822_message_id.clone().unwrap();
    h.fake.fail_next("send_message", network());
    let t = now_ms();
    outbox::process(&h.engine, t).await.unwrap();
    for (n, delay) in outbox::CHECK_DELAYS_MS.iter().enumerate() {
        outbox::process(&h.engine, t + delay * (n as i64 + 1) * 10)
            .await
            .unwrap();
    }
    assert_eq!(op_status(&h, &op.id).await.as_deref(), Some("unconfirmed"));

    let mut draft = FakeMsg::new("d1", "td", &["DRAFT"]);
    draft.message_id = mid.clone();
    h.fake.add(draft);
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(
        op_status(&h, &op.id).await.as_deref(),
        Some("unconfirmed"),
        "a draft doesn't count"
    );

    let mut sent = FakeMsg::new("s1", "ts", &["SENT"]);
    sent.message_id = mid;
    h.fake.add(sent);
    h.engine.run_incremental_sync().await.unwrap();
    assert!(op_status(&h, &op.id).await.is_none());
    assert!(h.events.take().iter().any(|e| matches!(
        e,
        SyncEvent::SendStatus { status, .. } if status == "sent"
    )));
}

#[tokio::test]
async fn rejected_send_fails_and_resend_keeps_message_id() {
    let h = harness().await;
    let op = send_op(&h).await;
    h.fake.fail_next("send_message", rejected());
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(op_status(&h, &op.id).await.as_deref(), Some("failed"));
    assert!(h.fake.sent().is_empty());

    assert!(outbox::resend(&h.pool, &op.id).await.unwrap());
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(h.fake.sent().len(), 1);
    let raw = crate::gmail::mime::decode_base64url(&h.fake.sent()[0]).unwrap();
    assert!(String::from_utf8(raw)
        .unwrap()
        .contains(op.rfc822_message_id.as_deref().unwrap()));
}

/// A queued send of `RAW` that came from a saved Gmail draft; returns `(op id, draft id)`.
async fn send_from_draft(h: &H) -> (String, String) {
    use crate::sync::api::MailApi;
    let draft = h.fake.create_draft(RAW, None).await.unwrap();
    let options = outbox::SendOptions {
        draft_id: Some(draft.id.clone()),
        ..Default::default()
    };
    let op = outbox::queue_send(&h.pool, ACCT, RAW, &options)
        .await
        .unwrap();
    (op, draft.id)
}

#[tokio::test]
async fn a_sent_draft_is_deleted_again_after_a_network_drop_and_never_resent() {
    let h = harness().await;
    let (op, draft) = send_from_draft(&h).await;
    h.fake.fail_next("delete_draft", network());
    let t = now_ms();

    assert!(outbox::process(&h.engine, t).await.unwrap());
    assert_eq!(h.fake.sent().len(), 1);
    assert!(h.fake.drafts().contains_key(&draft), "the delete failed");
    assert!(h.events.take().iter().any(|e| matches!(
        e, SyncEvent::SendStatus { op_id, status, .. } if op_id == &op && status == "sent"
    )));
    let left = store::get(&h.pool, &op).await.unwrap().unwrap();
    assert_eq!(left.status, outbox::CLEANUP);
    assert!(left.next_attempt_at > t);
    assert!(
        !left.payload.contains("raw"),
        "the message itself is gone from the op: {}",
        left.payload
    );
    // Nothing can send it again or bring it back.
    assert!(!outbox::resend(&h.pool, &op).await.unwrap());
    assert!(!outbox::cancel_send(&h.pool, &op).await.unwrap());

    outbox::process(&h.engine, t + 1).await.unwrap();
    assert_eq!(h.fake.calls("delete_draft"), 1, "waits out its backoff");
    outbox::process(&h.engine, t + 60_000).await.unwrap();
    assert!(h.fake.drafts().is_empty(), "deleted on the retry");
    assert!(op_status(&h, &op).await.is_none());
    assert_eq!(h.fake.calls("send_message"), 1);
    assert_eq!(h.fake.sent().len(), 1);
}

#[tokio::test]
async fn a_send_confirmed_by_sync_still_deletes_its_draft() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    let (op, draft) = send_from_draft(&h).await;
    h.fake.deliver_then_fail(network());
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(op_status(&h, &op).await.as_deref(), Some("checking"));

    // The sent message arrives with the next sync, which confirms the send.
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(
        op_status(&h, &op).await.as_deref(),
        Some(outbox::CLEANUP),
        "confirmed; its draft is still to go"
    );
    assert!(h.fake.drafts().contains_key(&draft));

    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert!(h.fake.drafts().is_empty());
    assert!(op_status(&h, &op).await.is_none());
    assert_eq!(h.fake.calls("send_message"), 1);
}

#[tokio::test]
async fn a_draft_gmail_refuses_to_delete_is_given_up_on() {
    let h = harness().await;
    let (op, _) = send_from_draft(&h).await;
    h.fake.fail_next("delete_draft", rejected());
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert!(op_status(&h, &op).await.is_none());
    assert_eq!(h.fake.sent().len(), 1);
}

#[tokio::test]
async fn sends_that_cannot_leave_are_queued_without_their_message() {
    let h = harness().await;
    let failed = send_op(&h).await;
    h.fake.fail_next("send_message", rejected());
    let t = now_ms();
    outbox::process(&h.engine, t).await.unwrap();
    let waiting = outbox::queue_send(
        &h.pool,
        ACCT,
        RAW,
        &outbox::SendOptions {
            send_at: t + 10_000,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let due = send_op(&h).await;

    let queue = store::queue(&h.pool, ACCT, t).await.unwrap();
    let payload = |id: &str| queue.iter().find(|o| o.id == id).unwrap().payload.clone();
    assert_eq!(payload(&failed.id), "", "failed: not read");
    assert_eq!(payload(&waiting), "", "in its undo window: not read");
    assert_eq!(payload(&due.id), due.payload, "about to leave: read");
    let later = store::queue(&h.pool, ACCT, t + 10_000).await.unwrap();
    assert!(
        !later
            .iter()
            .find(|o| o.id == waiting)
            .unwrap()
            .payload
            .is_empty(),
        "read once its window ends"
    );
    // The stored ops are untouched.
    assert_eq!(
        store::get(&h.pool, &failed.id)
            .await
            .unwrap()
            .unwrap()
            .payload,
        failed.payload
    );
}

#[tokio::test]
async fn failed_sends_lists_what_did_not_go_with_subject_and_recipients() {
    let h = harness().await;
    assert!(outbox::failed_sends(&h.pool, ACCT)
        .await
        .unwrap()
        .is_empty());
    let raw = b"From: me@example.com\r\nTo: Ann Lee <ann@example.com>, bob@example.com\r\n\
Cc: =?UTF-8?B?Sm9zw6k=?= <jose@example.com>\r\nSubject: =?UTF-8?Q?Caf=C3=A9?= plans\r\n\r\n";
    let mut big = raw.to_vec();
    big.extend(vec![b'x'; 400_000]);
    let options = outbox::SendOptions {
        thread_id: Some("t9".into()),
        ..Default::default()
    };
    let op = outbox::queue_send(&h.pool, ACCT, &big, &options)
        .await
        .unwrap();
    send_op(&h).await;
    h.fake.fail_next("send_message", rejected());
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(h.fake.sent().len(), 1, "the second one went");

    let failed = outbox::failed_sends(&h.pool, ACCT).await.unwrap();
    assert_eq!(failed.len(), 1);
    let f = &failed[0];
    assert_eq!(
        (f.op_id.as_str(), f.status.as_str()),
        (op.as_str(), "failed")
    );
    assert_eq!(f.subject.as_deref(), Some("Caf\u{e9} plans"));
    let addresses = |list: &[crate::gmail::mime::EmailAddress]| {
        list.iter().map(|a| a.address.clone()).collect::<Vec<_>>()
    };
    assert_eq!(addresses(&f.to), ["ann@example.com", "bob@example.com"]);
    assert_eq!(f.to[0].name.as_deref(), Some("Ann Lee"));
    assert_eq!(addresses(&f.cc), ["jose@example.com"]);
    assert_eq!(f.cc[0].name.as_deref(), Some("Jos\u{e9}"));
    assert!(f.bcc.is_empty());
    assert_eq!(f.thread_id.as_deref(), Some("t9"));
    assert!(f.error.as_deref().unwrap().contains("Invalid label"));
    assert!(outbox::failed_sends(&h.pool, "other")
        .await
        .unwrap()
        .is_empty());

    // Sent again, it leaves the list.
    assert!(outbox::resend(&h.pool, &op).await.unwrap());
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert!(outbox::failed_sends(&h.pool, ACCT)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn a_refused_send_goes_back_to_drafts_and_leaves_the_outbox() {
    let h = harness().await;
    let op = send_op(&h).await;
    h.fake.fail_next("send_message", rejected());
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(op_status(&h, &op.id).await.as_deref(), Some("failed"));

    // Only for the account that queued it.
    let other = outbox::move_to_drafts(&h.pool, h.fake.as_ref(), "other", &op.id)
        .await
        .unwrap();
    assert!(other.is_none());
    assert!(h.fake.drafts().is_empty());

    let back = outbox::move_to_drafts(&h.pool, h.fake.as_ref(), ACCT, &op.id)
        .await
        .unwrap()
        .expect("moved");
    assert_eq!(
        h.fake.drafts().get(&back.draft_id),
        Some(&back.message_id),
        "the draft the window opens by its message id"
    );
    assert!(op_status(&h, &op.id).await.is_none());
    assert!(outbox::failed_sends(&h.pool, ACCT)
        .await
        .unwrap()
        .is_empty());
    // Never sent, and asking again finds nothing.
    assert!(h.fake.sent().is_empty());
    assert!(
        outbox::move_to_drafts(&h.pool, h.fake.as_ref(), ACCT, &op.id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(h.fake.drafts().len(), 1);
}

#[tokio::test]
async fn a_refused_send_from_a_draft_goes_back_into_that_draft() {
    let h = harness().await;
    let (op, draft) = send_from_draft(&h).await;
    h.fake.fail_next("send_message", rejected());
    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert_eq!(op_status(&h, &op).await.as_deref(), Some("failed"));

    let back = outbox::move_to_drafts(&h.pool, h.fake.as_ref(), ACCT, &op)
        .await
        .unwrap()
        .expect("moved");
    assert_eq!(back.draft_id, draft);
    assert_eq!(h.fake.drafts().len(), 1, "no second copy");
    assert!(op_status(&h, &op).await.is_none());
}

#[tokio::test]
async fn an_unconfirmed_send_can_go_back_to_drafts_too() {
    let h = harness().await;
    let op = send_op(&h).await;
    let progress = store::OpProgress {
        status: outbox::UNCONFIRMED,
        attempts: 1,
        next_attempt_at: 0,
        checks_done: 3,
        last_error: None,
    };
    store::update_progress(&h.pool, &op.id, &progress, 0)
        .await
        .unwrap();
    assert!(
        outbox::move_to_drafts(&h.pool, h.fake.as_ref(), ACCT, &op.id)
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(h.fake.drafts().len(), 1);
    assert!(op_status(&h, &op.id).await.is_none());
}

#[tokio::test]
async fn a_send_stays_queued_when_its_draft_cannot_be_saved() {
    let h = harness().await;
    let op = send_op(&h).await;
    h.fake.fail_next("send_message", rejected());
    outbox::process(&h.engine, now_ms()).await.unwrap();
    h.fake.fail_next("create_draft", network());
    assert!(
        outbox::move_to_drafts(&h.pool, h.fake.as_ref(), ACCT, &op.id)
            .await
            .is_err()
    );
    assert_eq!(op_status(&h, &op.id).await.as_deref(), Some("failed"));
    assert!(h.fake.drafts().is_empty());
}

#[tokio::test]
async fn a_pending_send_is_not_moved_to_drafts() {
    let h = harness().await;
    let op = send_op(&h).await;
    assert!(
        outbox::move_to_drafts(&h.pool, h.fake.as_ref(), ACCT, &op.id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(op_status(&h, &op.id).await.as_deref(), Some("pending"));
    assert!(h.fake.drafts().is_empty());
}

#[tokio::test]
async fn offline_send_stays_pending_and_retries() {
    let h = harness().await;
    let op = send_op(&h).await;
    h.fake
        .fail_next("send_message", GmailError::Offline("no route".into()));
    let t = now_ms();
    outbox::process(&h.engine, t).await.unwrap();
    assert_eq!(op_status(&h, &op.id).await.as_deref(), Some("pending"));
    outbox::process(&h.engine, t + 60_000).await.unwrap();
    assert!(op_status(&h, &op.id).await.is_none());
    assert_eq!(h.fake.sent().len(), 1);
}

#[tokio::test]
async fn queue_send_keeps_a_folded_message_id() {
    let h = harness().await;
    let raw = b"From: me@example.com\r\nMessage-ID:\r\n <existing@example.com>\r\nSubject: Hi\r\n\r\nHello";
    let id = outbox::queue_send(&h.pool, ACCT, raw, &outbox::SendOptions::default())
        .await
        .unwrap();
    let op = store::get(&h.pool, &id).await.unwrap().unwrap();
    assert_eq!(
        op.rfc822_message_id.as_deref(),
        Some("<existing@example.com>")
    );
    outbox::process(&h.engine, now_ms()).await.unwrap();
    let sent = crate::gmail::mime::decode_base64url(&h.fake.sent()[0]).unwrap();
    assert_eq!(sent, raw, "no second Message-ID is added");
    assert_eq!(
        h.fake.message("sent-1").unwrap().message_id,
        "<existing@example.com>"
    );
}

#[tokio::test]
async fn queue_send_ignores_a_message_id_line_in_the_body() {
    let h = harness().await;
    let raw = b"From: me@example.com\r\nSubject: Hi\r\n\r\nMessage-ID: <body@example.com>\r\n";
    let id = outbox::queue_send(&h.pool, ACCT, raw, &outbox::SendOptions::default())
        .await
        .unwrap();
    let op = store::get(&h.pool, &id).await.unwrap().unwrap();
    let mid = op.rfc822_message_id.unwrap();
    assert!(mid.ends_with("@pheeme.app>"), "{mid}");
    outbox::process(&h.engine, now_ms()).await.unwrap();
    let sent = crate::gmail::mime::decode_base64url(&h.fake.sent()[0]).unwrap();
    assert!(String::from_utf8(sent)
        .unwrap()
        .starts_with(&format!("Message-ID: {mid}\r\n")));
    // The fake read the header, not the body line, so the send shows up in Sent.
    let sent_msg = h.fake.message("sent-1").unwrap();
    assert_eq!(sent_msg.message_id, mid);
}

#[tokio::test]
async fn send_in_its_undo_window_does_not_hold_up_other_changes() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("m1", "t1", &["INBOX"]));
    h.engine.run_initial_sync().await.unwrap();
    let t = now_ms();
    let options = outbox::SendOptions {
        send_at: t + 10_000,
        ..Default::default()
    };
    outbox::queue_send(&h.pool, ACCT, RAW, &options)
        .await
        .unwrap();
    outbox::enqueue_modify(&h.pool, ACCT, &s(&["t1"]), &[], &s(&["INBOX"]))
        .await
        .unwrap();

    outbox::process(&h.engine, t).await.unwrap();
    assert!(h.fake.message("m1").unwrap().labels.is_empty(), "archived");
    assert!(h.fake.sent().is_empty(), "still in its window");
    outbox::process(&h.engine, t + 10_000).await.unwrap();
    assert_eq!(h.fake.sent().len(), 1);
}

fn arrivals(events: &RecordingEvents) -> Vec<super::events::NewMail> {
    events
        .take()
        .into_iter()
        .flat_map(|event| match event {
            SyncEvent::NewMail {
                account_id,
                messages,
            } => {
                assert_eq!(account_id, ACCT);
                messages
            }
            _ => Vec::new(),
        })
        .collect()
}

#[tokio::test]
async fn notifications_only_for_new_unread_primary_including_replies() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("old", "existing", &["INBOX", "UNREAD"]));
    h.engine.run_initial_sync().await.unwrap();
    assert!(
        arrivals(&h.events).is_empty(),
        "initial inbox must stay silent"
    );
    for (id, labels) in [
        ("primary", vec!["INBOX", "UNREAD", "CATEGORY_PERSONAL"]),
        ("no-category", vec!["INBOX", "UNREAD"]),
        ("read", vec!["INBOX"]),
        ("promo", vec!["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"]),
        ("social", vec!["INBOX", "UNREAD", "CATEGORY_SOCIAL"]),
        ("updates", vec!["INBOX", "UNREAD", "CATEGORY_UPDATES"]),
        ("forums", vec!["INBOX", "UNREAD", "CATEGORY_FORUMS"]),
        ("spam", vec!["INBOX", "UNREAD", "SPAM"]),
        ("trash", vec!["INBOX", "UNREAD", "TRASH"]),
        ("self-sent", vec!["INBOX", "UNREAD", "SENT"]),
        ("own-reply", vec!["UNREAD", "SENT"]),
        ("sent-read", vec!["INBOX", "SENT"]),
        ("draft", vec!["INBOX", "UNREAD", "DRAFT"]),
        ("archive", vec!["UNREAD"]),
    ] {
        h.fake.add(FakeMsg::new(id, id, &labels));
    }
    h.fake
        .add(FakeMsg::new("reply", "existing", &["INBOX", "UNREAD"]));
    h.engine.run_incremental_sync().await.unwrap();
    let mail = arrivals(&h.events);
    assert_eq!(
        sorted(mail.iter().map(|m| m.thread_id.clone()).collect()),
        s(&["existing", "no-category", "primary", "self-sent"])
    );
    let primary = mail.iter().find(|m| m.thread_id == "primary").unwrap();
    assert_eq!(primary.sender, "Sender primary");
    assert_eq!(primary.subject, "Subject primary");
    assert!(primary.snippet.contains("Body of primary"));
    h.engine.run_incremental_sync().await.unwrap();
    assert!(arrivals(&h.events).is_empty(), "no repeats next sync");
}

#[tokio::test]
async fn notifications_include_mail_of_hidden_tabs() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    crate::db::settings::set_inbox_tabs(&h.pool, ACCT, &s(&["CATEGORY_SOCIAL"]))
        .await
        .unwrap();
    h.fake.add(FakeMsg::new(
        "social",
        "social",
        &["INBOX", "UNREAD", "CATEGORY_SOCIAL"],
    ));
    h.fake.add(FakeMsg::new(
        "promo",
        "promo",
        &["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"],
    ));
    h.engine.run_incremental_sync().await.unwrap();
    let mail = arrivals(&h.events);
    assert_eq!(
        mail.iter()
            .map(|m| m.thread_id.as_str())
            .collect::<Vec<_>>(),
        ["social"]
    );
}

#[tokio::test]
async fn notification_replay_reclassification_backfill_and_resync_stay_silent() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("archived", "archived", &["UNREAD"]));
    h.engine.run_initial_sync().await.unwrap();
    let start = history_id(&h.pool).await.unwrap();
    h.fake.add(FakeMsg::new("new", "new", &["INBOX", "UNREAD"]));
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(arrivals(&h.events).len(), 1);
    // Simulate a replay of the same history after a restart.
    accounts::update_history_id(&h.pool, ACCT, &start, 0)
        .await
        .unwrap();
    h.engine.run_incremental_sync().await.unwrap();
    assert!(arrivals(&h.events).is_empty());
    // Moving existing mail into Primary is not a new delivery, even if it wasn't cached.
    h.fake.relabel("archived", &["INBOX"], &[]);
    h.engine.run_incremental_sync().await.unwrap();
    assert!(arrivals(&h.events).is_empty());
    h.fake
        .seed(FakeMsg::new("older", "older", &["INBOX", "UNREAD"]).days_ago(90));
    while h.engine.backfill_step().await.unwrap() != BackfillProgress::Done {}
    assert!(arrivals(&h.events).is_empty());
    h.fake.expire_history();
    h.fake
        .add(FakeMsg::new("resynced", "resynced", &["INBOX", "UNREAD"]));
    h.engine.run_incremental_sync().await.unwrap();
    assert!(
        arrivals(&h.events).is_empty(),
        "expired history must not alert for a re-downloaded inbox"
    );
}

#[tokio::test]
async fn notification_waits_for_successful_commit_and_uses_final_labels() {
    let h = harness().await;
    h.engine.run_initial_sync().await.unwrap();
    h.fake.add(FakeMsg::new("new", "new", &["INBOX", "UNREAD"]));
    h.fake.fail_next("get_message", network());
    assert!(h.engine.run_incremental_sync().await.is_err());
    assert!(arrivals(&h.events).is_empty());
    h.engine.run_incremental_sync().await.unwrap();
    assert_eq!(arrivals(&h.events).len(), 1);
    // Read or deleted on another device before sync finished: no stale notification.
    h.fake.add(FakeMsg::new(
        "already-read",
        "read-thread",
        &["INBOX", "UNREAD"],
    ));
    h.fake.relabel("already-read", &[], &["UNREAD"]);
    h.fake.add(FakeMsg::new(
        "deleted",
        "deleted-thread",
        &["INBOX", "UNREAD"],
    ));
    h.fake.delete("deleted");
    h.engine.run_incremental_sync().await.unwrap();
    assert!(arrivals(&h.events).is_empty());
}

#[tokio::test]
async fn notification_uses_labels_after_queued_changes() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("old", "t1", &["INBOX"]));
    h.engine.run_initial_sync().await.unwrap();
    // Archived here, not sent to Gmail yet.
    outbox::enqueue_modify(&h.pool, ACCT, &s(&["t1"]), &[], &s(&["INBOX"]))
        .await
        .unwrap();
    // Mail dated before the archive joins the thread: the queued archive covers it.
    h.fake
        .add(FakeMsg::new("late", "t1", &["INBOX", "UNREAD"]).days_ago(1));
    h.fake
        .add(FakeMsg::new("fresh", "t2", &["INBOX", "UNREAD"]));
    h.engine.run_incremental_sync().await.unwrap();
    let mail = arrivals(&h.events);
    assert_eq!(
        mail.iter()
            .map(|m| m.message_id.as_str())
            .collect::<Vec<_>>(),
        ["fresh"]
    );
    assert_eq!(mail[0].sender, "Sender fresh");
    assert_eq!(mail[0].subject, "Subject t2");
}

#[tokio::test]
async fn sync_purges_labels_deleted_in_gmail_and_announces_the_threads() {
    let h = harness().await;
    h.fake.add_user_label("Label_1", "work", None);
    h.fake.seed(FakeMsg::new("m1", "t1", &["INBOX", "Label_1"]));
    h.engine.run_initial_sync().await.unwrap();
    assert_eq!(listed(&h.pool, "Label_1").await, s(&["t1"]));

    crate::sync::api::MailApi::delete_label(&*h.fake, "Label_1")
        .await
        .unwrap();
    h.events.names();
    h.engine.run_incremental_sync().await.unwrap();

    assert_eq!(cached_labels(&h.pool, "m1").await, Some(s(&["INBOX"])));
    assert!(listed(&h.pool, "Label_1").await.is_empty());
    assert!(labels::get_label(&h.pool, ACCT, "Label_1")
        .await
        .unwrap()
        .is_none());
    assert!(h.events.names().contains(&"sync:messages_updated"));
}

#[tokio::test]
async fn an_empty_label_list_from_gmail_strips_nothing() {
    let h = harness().await;
    h.fake.add_user_label("Label_1", "work", None);
    h.fake.seed(FakeMsg::new("m1", "t1", &["INBOX", "Label_1"]));
    h.engine.run_initial_sync().await.unwrap();
    let before = labels::get_labels(&h.pool, ACCT).await.unwrap().len();
    h.events.take();

    h.fake.set_list_omits_labels(true);
    h.fake.relabel("m1", &["STARRED"], &[]);
    h.engine.run_incremental_sync().await.unwrap();

    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(s(&["INBOX", "Label_1", "STARRED"])),
        "mail still syncs, and keeps its labels"
    );
    assert_eq!(listed(&h.pool, "Label_1").await, s(&["t1"]));
    assert_eq!(
        labels::get_labels(&h.pool, ACCT).await.unwrap().len(),
        before
    );

    // A real list afterwards still purges what Gmail deleted.
    h.fake.set_list_omits_labels(false);
    crate::sync::api::MailApi::delete_label(&*h.fake, "Label_1")
        .await
        .unwrap();
    h.engine.sync_labels().await.unwrap();
    assert!(listed(&h.pool, "Label_1").await.is_empty());
}

/// A label sync is one `labels.list`: Inbox's and the tabs' counters are counted from the
/// cache, so it asks for no label on its own (six requests on every sync before).
#[tokio::test]
async fn label_sync_asks_only_for_the_list() {
    let h = harness().await;
    let lists = h.fake.calls("list_labels");
    assert_eq!(system_gets(&h).await, 0);
    assert_eq!(h.fake.calls("list_labels"), lists + 1);
}

/// `get_label` calls one `sync_labels` makes.
async fn gets_during_label_sync(h: &H) -> usize {
    let before = h.fake.calls("get_label");
    h.engine.sync_labels().await.unwrap();
    h.fake.calls("get_label") - before
}

async fn cached_color(h: &H, id: &str) -> Option<String> {
    labels::get_label(&h.pool, ACCT, id)
        .await
        .unwrap()
        .unwrap()
        .color_background
}

/// The `get_label` calls a label sync makes for system labels alone.
async fn system_gets(h: &H) -> usize {
    gets_during_label_sync(h).await
}

fn clocked_harness_engine(h: &mut H) -> Arc<std::sync::Mutex<std::time::Instant>> {
    let clock = Arc::new(std::sync::Mutex::new(std::time::Instant::now()));
    let c = clock.clone();
    h.engine
        .set_color_sync(Arc::new(super::engine::ColorSync::with_clock(move || {
            *c.lock().unwrap()
        })));
    clock
}

#[tokio::test]
async fn colors_survive_when_list_omits_them() {
    let h = harness().await;
    let base = system_gets(&h).await;
    h.fake
        .add_user_label("Label_1", "work", Some(("#ffffff", "#16a766")));
    h.fake
        .add_user_label("Label_2", "home", Some(("#ffffff", "#4986e7")));
    h.fake.set_list_omits_color(true);
    assert_eq!(gets_during_label_sync(&h).await, base + 2);
    assert_eq!(
        cached_color(&h, "Label_1").await.as_deref(),
        Some("#16a766")
    );
    assert_eq!(gets_during_label_sync(&h).await, base);
    assert_eq!(
        cached_color(&h, "Label_1").await.as_deref(),
        Some("#16a766")
    );
    assert_eq!(
        cached_color(&h, "Label_2").await.as_deref(),
        Some("#4986e7")
    );
}

#[tokio::test]
async fn colors_refetched_after_label_set_changes() {
    let h = harness().await;
    let base = system_gets(&h).await;
    h.fake
        .add_user_label("Label_1", "work", Some(("#ffffff", "#16a766")));
    h.fake.set_list_omits_color(true);
    assert_eq!(gets_during_label_sync(&h).await, base + 1);
    assert_eq!(gets_during_label_sync(&h).await, base);
    // A new label.
    h.fake
        .add_user_label("Label_2", "home", Some(("#ffffff", "#4986e7")));
    assert_eq!(gets_during_label_sync(&h).await, base + 2);
    assert_eq!(
        cached_color(&h, "Label_2").await.as_deref(),
        Some("#4986e7")
    );
    assert_eq!(gets_during_label_sync(&h).await, base);
    // A rename (same ids).
    h.fake
        .add_user_label("Label_2", "house", Some(("#ffffff", "#ff7537")));
    assert_eq!(gets_during_label_sync(&h).await, base + 2);
    assert_eq!(
        cached_color(&h, "Label_2").await.as_deref(),
        Some("#ff7537")
    );
}

#[tokio::test]
async fn colors_refetched_after_15_minutes() {
    let mut h = harness().await;
    let clock = clocked_harness_engine(&mut h);
    let base = system_gets(&h).await;
    h.fake
        .add_user_label("Label_1", "work", Some(("#ffffff", "#16a766")));
    h.fake.set_list_omits_color(true);
    assert_eq!(gets_during_label_sync(&h).await, base + 1);
    *clock.lock().unwrap() += std::time::Duration::from_secs(14 * 60);
    assert_eq!(gets_during_label_sync(&h).await, base);
    *clock.lock().unwrap() += std::time::Duration::from_secs(60);
    assert_eq!(gets_during_label_sync(&h).await, base + 1);
    assert_eq!(
        cached_color(&h, "Label_1").await.as_deref(),
        Some("#16a766")
    );
}

#[tokio::test]
async fn list_with_colors_skips_get() {
    let h = harness().await;
    let base = system_gets(&h).await;
    h.fake
        .add_user_label("Label_1", "work", Some(("#ffffff", "#16a766")));
    h.fake.add_user_label("Label_2", "home", None);
    assert_eq!(gets_during_label_sync(&h).await, base);
    assert_eq!(gets_during_label_sync(&h).await, base);
    assert_eq!(
        cached_color(&h, "Label_1").await.as_deref(),
        Some("#16a766")
    );
    assert_eq!(cached_color(&h, "Label_2").await, None);
}

#[tokio::test]
async fn the_log_records_each_change_from_queued_to_applied() {
    let (_guard, logs) = crate::test_logs::capture();
    let h = harness().await;
    synced_inbox(
        &h,
        vec![FakeMsg::new("m1", "t1", &["INBOX", "CATEGORY_UPDATES"])],
    )
    .await;
    let op = outbox::enqueue_modify(
        &h.pool,
        ACCT,
        &s(&["t1"]),
        &s(&["CATEGORY_PROMOTIONS"]),
        &s(&["CATEGORY_UPDATES"]),
    )
    .await
    .unwrap()
    .unwrap()
    .op_id;

    let queued = logs.lines("change queued");
    assert_eq!(queued.len(), 1, "{}", logs.text());
    for field in [
        &format!("op={op}"),
        "kind=modify",
        "threads=t1",
        "messages=1",
        "add=[\"CATEGORY_PROMOTIONS\"]",
        "remove=[\"CATEGORY_UPDATES\"]",
    ] {
        assert!(queued[0].contains(field), "{field} in {}", queued[0]);
    }

    // A failure Gmail may recover from is said once, not at every retry.
    let hour = 3_600_000;
    for n in 1..=2 {
        h.fake
            .fail_next("batch_modify", GmailError::Network("timed out".into()));
        outbox::process(&h.engine, now_ms() + n * hour)
            .await
            .unwrap();
    }
    let waiting = logs.lines("change waiting for Gmail");
    assert_eq!(waiting.len(), 1, "{}", logs.text());
    assert!(waiting[0].contains(&format!("op={op}")), "{}", waiting[0]);

    outbox::process(&h.engine, now_ms() + 3 * hour)
        .await
        .unwrap();
    let applied = logs.lines("Gmail applied the change");
    assert_eq!(applied.len(), 1, "{}", logs.text());
    for field in [&format!("op={op}"), "messages=1", "attempts=3"] {
        assert!(applied[0].contains(field), "{field} in {}", applied[0]);
    }
}

#[test]
fn logged_thread_lists_stay_short() {
    let ids: Vec<String> = (0..25).map(|n| format!("t{n}")).collect();
    assert_eq!(outbox::id_sample(&ids[..2]), "t0,t1");
    let sample = outbox::id_sample(&ids);
    assert!(sample.starts_with("t0,t1,"), "{sample}");
    assert!(sample.ends_with("t9 (+15 more)"), "{sample}");
}

// ---- races and corrupt rows -----------------------------------------------------------

#[tokio::test]
async fn a_thread_named_twice_is_queued_once() {
    let h = harness().await;
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX"])]).await;
    outbox::enqueue_modify(&h.pool, ACCT, &s(&["t1", "t1"]), &[], &s(&["INBOX"]))
        .await
        .unwrap()
        .unwrap();
    assert!(outbox::process(&h.engine, now_ms()).await.unwrap());
    assert!(server_labels(&h, "m1").is_empty());
    assert!(ops(&h).await.is_empty());
}

#[tokio::test]
async fn a_sweep_of_trash_searches_trash() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("m1", "t1", &["TRASH"]).days_ago(1));
    outbox::enqueue_sweep(&h.pool, ACCT, &[], &s(&["STARRED"]), &[], "in:trash")
        .await
        .unwrap()
        .unwrap();
    assert!(outbox::process(&h.engine, now_ms()).await.unwrap());
    assert_eq!(server_labels(&h, "m1"), s(&["STARRED", "TRASH"]));
}

#[tokio::test]
async fn a_send_with_no_message_is_dropped_as_failed_and_sync_goes_on() {
    let h = harness().await;
    let op = send_op(&h).await;
    store::set_payload(&h.pool, &op.id, "{}").await.unwrap();

    outbox::process(&h.engine, now_ms()).await.unwrap();
    assert!(op_status(&h, &op.id).await.is_none());
    assert!(h.fake.sent().is_empty());
    assert!(h.events.take().iter().any(|e| matches!(
        e,
        SyncEvent::SendStatus { op_id, status, .. } if op_id == &op.id && status == "failed"
    )));
}

#[tokio::test]
async fn resend_leaves_a_send_being_confirmed_alone() {
    let h = harness().await;
    let op = send_op(&h).await;
    let checking = store::OpProgress {
        status: outbox::CHECKING,
        attempts: 1,
        next_attempt_at: 5,
        checks_done: 1,
        last_error: None,
    };
    store::update_progress(&h.pool, &op.id, &checking, 1)
        .await
        .unwrap();
    assert!(!outbox::resend(&h.pool, &op.id).await.unwrap());
    let left = store::get(&h.pool, &op.id).await.unwrap().unwrap();
    assert_eq!(
        (left.status.as_str(), left.next_attempt_at),
        (outbox::CHECKING, 5)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_label_deleted_while_a_sync_reads_gmail_does_not_come_back() {
    let h = harness().await;
    h.fake.add_user_label("Label_1", "Work", None);
    synced_inbox(&h, vec![FakeMsg::new("m1", "t1", &["INBOX", "Label_1"])]).await;
    // An older message not cached yet (outside the Inbox), so history makes sync fetch it.
    h.fake
        .seed(FakeMsg::new("m4", "t4", &["CATEGORY_UPDATES"]).days_ago(1));
    // Elsewhere: m1 is starred, m3 arrives with the label, m4 gets starred.
    h.fake.relabel("m1", &["STARRED"], &[]);
    h.fake.add(FakeMsg::new("m3", "t3", &["INBOX", "Label_1"]));
    h.fake.relabel("m4", &["STARRED"], &[]);
    // m3 is read from Gmail with the label; then, while m4 is read, the user deletes it.
    let (fake, pool) = (h.fake.clone(), h.pool.clone());
    h.fake.before_next_batch_get(move || {
        fake.clone().before_next_batch_get(move || {
            let handle = tokio::runtime::Handle::current();
            std::thread::spawn(move || {
                handle.block_on(async {
                    use crate::sync::api::MailApi;
                    fake.delete_label("Label_1").await.unwrap();
                    let mut tx = crate::db::begin_write(&pool).await.unwrap();
                    let touched = labels::purge_labels(&mut tx, ACCT, &s(&["Label_1"]))
                        .await
                        .unwrap();
                    threads::recompute_threads(&mut tx, ACCT, &touched)
                        .await
                        .unwrap();
                    tx.commit().await.unwrap();
                })
            })
            .join()
            .unwrap();
        });
    });

    h.engine.run_incremental_sync().await.unwrap();

    assert_eq!(
        cached_labels(&h.pool, "m1").await,
        Some(s(&["INBOX", "STARRED"]))
    );
    assert_eq!(cached_labels(&h.pool, "m3").await, Some(s(&["INBOX"])));
    assert_eq!(
        cached_labels(&h.pool, "m4").await,
        Some(s(&["CATEGORY_UPDATES", "STARRED"]))
    );
}
