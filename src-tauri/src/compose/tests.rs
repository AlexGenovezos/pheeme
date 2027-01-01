//! ComposeService against the in-memory Gmail.

use super::*;
use crate::db::accounts::DbAccount;
use crate::db::outbox as store;
use crate::gmail::mime::decode_base64url;
use crate::gmail::GmailError;
use crate::sync::events::RecordingEvents;
use crate::sync::fake::{FakeGmail, FakeMsg};
use mailparse::MailHeaderMap;
use std::path::PathBuf;

const ACCT: &str = "a1";

struct H {
    _dir: tempfile::TempDir,
    pool: SqlitePool,
    fake: Arc<FakeGmail>,
    sync: Arc<SyncManager>,
    compose: ComposeService,
    files: PathBuf,
}

async fn harness() -> H {
    let dir = tempfile::tempdir().unwrap();
    let pool = crate::db::init_db(dir.path(), &crate::storage::test_key())
        .await
        .unwrap();
    accounts::insert_account(
        &pool,
        &DbAccount {
            id: ACCT.into(),
            email: "me@example.com".into(),
            display_name: Some("Me Myself".into()),
            profile_photo_url: None,
            client_id: "c".into(),
            history_id: None,
            created_at: 0,
            updated_at: 0,
            color: 1,
        },
    )
    .await
    .unwrap();
    let fake = Arc::new(FakeGmail::new());
    let api = fake.clone();
    let sync = SyncManager::new(
        pool.clone(),
        Arc::new(move |_| api.clone() as Arc<dyn MailApi>),
        Arc::new(RecordingEvents::default()),
    );
    let cache = dir.path().join("cache");
    let mail = MailService::new(
        pool.clone(),
        sync.clone(),
        cache.clone(),
        crate::storage::test_key(),
    );
    let compose = ComposeService::new(
        pool.clone(),
        sync.clone(),
        mail,
        &cache,
        crate::storage::test_key(),
    );
    let files = dir.path().join("files");
    std::fs::create_dir_all(&files).unwrap();
    H {
        _dir: dir,
        pool,
        fake,
        sync,
        compose,
        files,
    }
}

fn addr(address: &str) -> EmailAddress {
    EmailAddress {
        name: None,
        address: address.into(),
    }
}

fn addresses(list: &[EmailAddress]) -> Vec<&str> {
    list.iter().map(|a| a.address.as_str()).collect()
}

const ORIGINAL: &[u8] = b"From: Bo <bo@example.com>\r\n\
Reply-To: team@example.com\r\n\
To: me@example.com, ann@example.com\r\n\
Cc: cy@example.com\r\n\
Subject: Plans\r\n\
Message-ID: <m2@example.com>\r\n\
References: <m1@example.com>\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<p>Shall we?</p>";

#[tokio::test]
async fn reply_all_template_comes_from_the_cached_original() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::from_raw("m2", "t1", &["INBOX"], ORIGINAL));
    h.sync.sync_account(ACCT).await.unwrap();

    let d = h
        .compose
        .template(ACCT, "m2", ComposeMode::ReplyAll)
        .await
        .unwrap();
    assert_eq!(addresses(&d.to), ["team@example.com", "ann@example.com"]);
    assert_eq!(addresses(&d.cc), ["cy@example.com"]);
    assert_eq!(d.subject, "Re: Plans");
    assert_eq!(d.in_reply_to.as_deref(), Some("<m2@example.com>"));
    assert_eq!(d.references, ["<m1@example.com>", "<m2@example.com>"]);
    assert_eq!(d.thread_id.as_deref(), Some("t1"));
    assert!(d.quote_html.unwrap().contains("<p>Shall we?</p>"));

    assert!(matches!(
        h.compose.template(ACCT, "nope", ComposeMode::Reply).await,
        Err(MailError::NotFound)
    ));
}

#[tokio::test]
async fn forward_stages_the_original_attachments() {
    let h = harness().await;
    h.fake.seed(
        FakeMsg::new("m1", "t1", &["INBOX"])
            .with_attachment("a.pdf", "application/pdf", "g1")
            .with_embedded("small.txt", "text/plain", None, b"tiny"),
    );
    h.fake.seed_attachment("m1", "g1", b"%PDF-1");
    h.sync.sync_account(ACCT).await.unwrap();

    let d = h
        .compose
        .template(ACCT, "m1", ComposeMode::Forward)
        .await
        .unwrap();
    assert!(d.to.is_empty());
    let names: Vec<&str> = d.attachments.iter().map(|a| a.filename.as_str()).collect();
    assert_eq!(names, ["a.pdf", "small.txt"]);
    assert_eq!(
        h.compose.staging.read(&d.attachments[0]).await.unwrap(),
        b"%PDF-1"
    );
    assert_eq!(
        h.compose.staging.read(&d.attachments[1]).await.unwrap(),
        b"tiny"
    );
}

fn draft_to(address: &str) -> ComposeDraft {
    ComposeDraft {
        to: vec![addr(address)],
        subject: "Hello".into(),
        body_html: "<p>Hi</p>".into(),
        ..Default::default()
    }
}

async fn wait_for_sends(fake: &FakeGmail, n: usize) {
    for _ in 0..100 {
        if fake.sent().len() >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("expected {n} sends, got {}", fake.sent().len());
}

#[tokio::test]
async fn reply_is_sent_in_its_thread_from_the_account() {
    let h = harness().await;
    let mut d = draft_to("bo@example.com");
    d.thread_id = Some("t1".into());
    d.in_reply_to = Some("<m2@example.com>".into());

    let queued = h.compose.send(ACCT, &d, 0).await.unwrap();
    wait_for_sends(&h.fake, 1).await;

    assert_eq!(h.fake.sent_threads(), [Some("t1".to_owned())]);
    let raw = decode_base64url(&h.fake.sent()[0]).unwrap();
    let mail = mailparse::parse_mail(&raw).unwrap();
    assert_eq!(
        mail.headers.get_first_value("From").unwrap(),
        "\"Me Myself\" <me@example.com>"
    );
    assert_eq!(
        mail.headers.get_first_value("In-Reply-To").unwrap(),
        "<m2@example.com>"
    );
    // The op is removed right after the send lands.
    for _ in 0..100 {
        if store::get(&h.pool, &queued.op_id).await.unwrap().is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(store::get(&h.pool, &queued.op_id).await.unwrap().is_none());
}

#[tokio::test]
async fn send_needs_a_recipient() {
    let h = harness().await;
    let err = h
        .compose
        .send(ACCT, &ComposeDraft::default(), 0)
        .await
        .unwrap_err();
    assert!(matches!(err, MailError::Invalid(_)));
}

#[tokio::test]
async fn undo_cancels_a_send_still_in_its_window() {
    let h = harness().await;
    let queued = h
        .compose
        .send(ACCT, &draft_to("bo@example.com"), 30_000)
        .await
        .unwrap();
    assert!(queued.send_at > now_ms() + 20_000);

    // A sync during the window leaves it alone.
    h.sync.sync_account(ACCT).await.unwrap();
    assert!(h.fake.sent().is_empty());

    assert!(h.compose.cancel_send(&queued.op_id).await.unwrap());
    assert!(!h.compose.cancel_send(&queued.op_id).await.unwrap());
    let engine = h.sync.engine(ACCT);
    outbox::process(&engine, now_ms() + 60_000).await.unwrap();
    assert!(h.fake.sent().is_empty());
}

#[tokio::test]
async fn a_send_that_left_cannot_be_cancelled() {
    let h = harness().await;
    let queued = h
        .compose
        .send(ACCT, &draft_to("bo@example.com"), 30_000)
        .await
        .unwrap();
    h.fake
        .deliver_then_fail(GmailError::Network("reset".into()));
    outbox::process(&h.sync.engine(ACCT), queued.send_at)
        .await
        .unwrap();
    assert_eq!(
        store::get(&h.pool, &queued.op_id)
            .await
            .unwrap()
            .unwrap()
            .status,
        "checking"
    );
    assert!(!h.compose.cancel_send(&queued.op_id).await.unwrap());
}

#[tokio::test]
async fn draft_round_trip_then_send_replaces_it() {
    let h = harness().await;
    h.sync.sync_account(ACCT).await.unwrap();
    let file = h.files.join("notes.txt");
    std::fs::write(&file, b"hello").unwrap();
    let staged = h.compose.stage_file(&file).await.unwrap();
    let mut d = draft_to("bo@example.com");
    d.bcc = vec![addr("hidden@example.com")];
    d.attachments = vec![staged];

    let first = h.compose.save_draft(ACCT, &d).await.unwrap();
    d.draft_id = Some(first.draft_id.clone());
    d.subject = "Hello again".into();
    let second = h.compose.save_draft(ACCT, &d).await.unwrap();
    assert_eq!(second.draft_id, first.draft_id, "same draft, updated");
    assert_ne!(second.message_id, first.message_id);
    assert_eq!(h.fake.drafts().len(), 1);

    h.sync.sync_account(ACCT).await.unwrap();
    let list = h.compose.list_drafts(ACCT).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].subject.as_deref(), Some("Hello again"));

    let opened = h
        .compose
        .open_draft(ACCT, &second.message_id)
        .await
        .unwrap();
    assert_eq!(opened.draft_id.as_deref(), Some(first.draft_id.as_str()));
    assert_eq!(addresses(&opened.to), ["bo@example.com"]);
    assert_eq!(addresses(&opened.bcc), ["hidden@example.com"]);
    assert_eq!(opened.subject, "Hello again");
    assert!(opened.body_html.contains("<p>Hi</p>"));
    assert_eq!(opened.thread_id, None, "not a reply");
    assert_eq!(opened.attachments.len(), 1);
    assert_eq!(opened.attachments[0].filename, "notes.txt");
    assert_eq!(
        h.compose
            .staging
            .read(&opened.attachments[0])
            .await
            .unwrap(),
        b"hello"
    );

    h.compose.send(ACCT, &opened, 0).await.unwrap();
    wait_for_sends(&h.fake, 1).await;
    // The draft is removed right after the send lands.
    for _ in 0..100 {
        if h.fake.drafts().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(h.fake.drafts().is_empty(), "the draft is gone once sent");
}

/// Mail without a Message-ID leaves its reply with no In-Reply-To or References.
#[tokio::test]
async fn a_reply_to_mail_without_a_message_id_reopens_in_its_conversation() {
    let h = harness().await;
    h.fake.seed(FakeMsg::from_raw(
        "m1",
        "t1",
        &["INBOX"],
        b"From: bo@example.com\r\n\r\nHi",
    ));
    h.sync.sync_account(ACCT).await.unwrap();
    let mut reply = draft_to("bo@example.com");
    reply.thread_id = Some("t1".into());
    let saved = h.compose.save_draft(ACCT, &reply).await.unwrap();

    let opened = h.compose.open_draft(ACCT, &saved.message_id).await.unwrap();
    assert_eq!(opened.in_reply_to, None);
    assert_eq!(opened.thread_id.as_deref(), Some("t1"));
}

#[tokio::test]
async fn a_pasted_image_reopens_in_place_in_the_drafts_text() {
    let h = harness().await;
    let image = h
        .compose
        .stage_pasted(
            "image.png",
            "image/png",
            b"\x89PNG",
            Some("shot1@pheeme.app"),
        )
        .await
        .unwrap();
    let cid = image.content_id.clone().unwrap();
    let mut d = draft_to("bo@example.com");
    d.body_html =
        format!("<p>Before</p><p><img src=\"cid:{cid}\" alt=\"image.png\"></p><p>After</p>");
    d.attachments = vec![image];
    let saved = h.compose.save_draft(ACCT, &d).await.unwrap();

    let opened = h.compose.open_draft(ACCT, &saved.message_id).await.unwrap();
    assert!(
        opened.body_html.contains(&format!("src=\"cid:{cid}\"")),
        "{}",
        opened.body_html
    );
    assert_eq!(opened.attachments.len(), 1);
    assert_eq!(
        opened.attachments[0].content_id.as_deref(),
        Some(cid.as_str())
    );
    assert_eq!(
        h.compose
            .staged_bytes(&opened.attachments[0].id)
            .await
            .unwrap(),
        b"\x89PNG"
    );
}

#[tokio::test]
async fn saving_a_draft_deleted_elsewhere_creates_a_new_one() {
    let h = harness().await;
    let mut d = draft_to("bo@example.com");
    let saved = h.compose.save_draft(ACCT, &d).await.unwrap();
    h.compose.delete_draft(ACCT, &saved.draft_id).await.unwrap();
    // Deleting twice is fine.
    h.compose.delete_draft(ACCT, &saved.draft_id).await.unwrap();

    d.draft_id = Some(saved.draft_id.clone());
    let again = h.compose.save_draft(ACCT, &d).await.unwrap();
    assert_ne!(again.draft_id, saved.draft_id);
    assert_eq!(h.fake.drafts().len(), 1);
}

#[tokio::test]
async fn a_draft_survives_a_send_that_never_left() {
    let h = harness().await;
    let mut d = draft_to("bo@example.com");
    let saved = h.compose.save_draft(ACCT, &d).await.unwrap();
    d.draft_id = Some(saved.draft_id);
    let queued = h.compose.send(ACCT, &d, 30_000).await.unwrap();
    h.fake
        .fail_next("send_message", GmailError::Offline("down".into()));
    outbox::process(&h.sync.engine(ACCT), queued.send_at)
        .await
        .unwrap();

    assert!(h.compose.cancel_send(&queued.op_id).await.unwrap());
    assert_eq!(h.fake.drafts().len(), 1, "still in Drafts");
}

#[tokio::test]
async fn reply_carries_the_images_its_quote_shows_but_not_files() {
    let h = harness().await;
    h.fake.seed(
        FakeMsg::new("m1", "t1", &["INBOX"])
            .with_attachment("a.pdf", "application/pdf", "g1")
            .with_inline("logo.png", "image/png", "g2", "logo"),
    );
    h.fake.seed_attachment("m1", "g2", b"PNG");
    h.sync.sync_account(ACCT).await.unwrap();

    let d = h
        .compose
        .template(ACCT, "m1", ComposeMode::Reply)
        .await
        .unwrap();
    assert_eq!(d.attachments.len(), 1);
    assert_eq!(d.attachments[0].content_id.as_deref(), Some("logo"));
    assert_eq!(
        h.compose.staging.read(&d.attachments[0]).await.unwrap(),
        b"PNG"
    );
}

fn send_as(email: &str, signature: Option<&str>, primary: bool) -> crate::gmail::types::SendAs {
    crate::gmail::types::SendAs {
        send_as_email: email.into(),
        signature: signature.map(Into::into),
        is_primary: primary,
        ..Default::default()
    }
}

#[tokio::test]
async fn gmail_signature_is_the_accounts_own_sanitized() {
    let h = harness().await;
    assert_eq!(h.compose.gmail_signature(ACCT).await.unwrap(), None);

    h.fake.set_send_as(vec![
        send_as("alias@example.com", Some("Alias"), false),
        send_as(
            "Me@Example.com",
            Some("<b onclick=\"x()\">Me</b><script>bad()</script><img src=\"https://x/logo.png\">"),
            false,
        ),
    ]);
    let sig = h.compose.gmail_signature(ACCT).await.unwrap().unwrap();
    assert!(sig.contains("<b>Me</b>"), "{sig}");
    assert!(sig.contains("<img src=\"https://x/logo.png\">"), "{sig}");
    assert!(!sig.contains("script") && !sig.contains("onclick"), "{sig}");

    // No entry for the address itself: the primary one.
    h.fake.set_send_as(vec![
        send_as("other@example.com", Some(" "), true),
        send_as("alias@example.com", Some("Alias"), false),
    ]);
    assert_eq!(
        h.compose.gmail_signature(ACCT).await.unwrap(),
        None,
        "blank is none"
    );
}

#[tokio::test]
async fn gmail_signature_without_the_settings_scope_says_so() {
    let h = harness().await;
    h.fake.fail_next(
        "list_send_as",
        GmailError::Api {
            status: 403,
            reason: Some("insufficientPermissions".into()),
            message: "Request had insufficient authentication scopes.".into(),
        },
    );
    assert_eq!(
        h.compose.gmail_signature(ACCT).await.unwrap_err().code(),
        "missing_scope"
    );
}

fn alias(email: &str, name: &str, signature: Option<&str>) -> crate::gmail::types::SendAs {
    crate::gmail::types::SendAs {
        send_as_email: email.into(),
        display_name: Some(name.into()),
        signature: signature.map(Into::into),
        verification_status: Some("accepted".into()),
        ..Default::default()
    }
}

fn my_addresses() -> Vec<crate::gmail::types::SendAs> {
    vec![
        crate::gmail::types::SendAs {
            send_as_email: "me@example.com".into(),
            display_name: Some(String::new()),
            is_primary: true,
            ..Default::default()
        },
        crate::gmail::types::SendAs {
            is_default: true,
            ..alias("work@example.com", "Me at Work", Some("<b>Work</b>"))
        },
        alias("sales@example.com", "Sales", None),
        crate::gmail::types::SendAs {
            verification_status: Some("pending".into()),
            ..alias("pending@example.com", "Not yet", None)
        },
    ]
}

#[tokio::test]
async fn send_as_addresses_are_the_ones_gmail_sends_from() {
    let h = harness().await;
    h.fake.set_send_as(my_addresses());
    let list = h.compose.send_as_addresses(ACCT).await.unwrap();
    let emails: Vec<&str> = list.iter().map(|a| a.email.as_str()).collect();
    assert_eq!(
        emails,
        ["me@example.com", "work@example.com", "sales@example.com"]
    );
    assert_eq!(list[0].name.as_deref(), Some("Me Myself"), "account's name");
    assert!(list[0].is_primary && !list[0].is_default);
    assert!(list[1].is_default);
    assert_eq!(list[1].signature.as_deref(), Some("<b>Work</b>"));
}

const TO_AN_ALIAS: &[u8] = b"From: Bo <bo@example.com>\r\n\
To: team@example.com\r\n\
Cc: Sales <SALES@example.com>, me@example.com\r\n\
Subject: Quote\r\n\
Message-ID: <q1@example.com>\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
\r\n\
How much?";

const DELIVERED_TO_AN_ALIAS: &[u8] = b"Delivered-To: work@example.com\r\n\
From: Bo <bo@example.com>\r\n\
To: list@example.com\r\n\
Subject: Notes\r\n\
Message-ID: <q2@example.com>\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
\r\n\
Notes.";

const TO_NONE_OF_MINE: &[u8] = b"From: Bo <bo@example.com>\r\n\
To: list@example.com\r\n\
Subject: Hi all\r\n\
Message-ID: <q3@example.com>\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
\r\n\
Hi.";

#[tokio::test]
async fn a_reply_comes_from_the_alias_the_original_was_sent_to() {
    let h = harness().await;
    h.fake.set_send_as(my_addresses());
    h.fake
        .seed(FakeMsg::from_raw("q1", "t1", &["INBOX"], TO_AN_ALIAS));
    h.fake.seed(FakeMsg::from_raw(
        "q2",
        "t2",
        &["INBOX"],
        DELIVERED_TO_AN_ALIAS,
    ));
    h.fake
        .seed(FakeMsg::from_raw("q3", "t3", &["INBOX"], TO_NONE_OF_MINE));
    h.sync.sync_account(ACCT).await.unwrap();

    // Cc'd to an alias (before the account's own address).
    let d = h
        .compose
        .template(ACCT, "q1", ComposeMode::ReplyAll)
        .await
        .unwrap();
    assert_eq!(
        d.from,
        Some(EmailAddress {
            name: Some("Sales".into()),
            address: "sales@example.com".into()
        })
    );
    // Reply All leaves every one of your addresses off.
    assert_eq!(addresses(&d.to), ["bo@example.com", "team@example.com"]);
    assert!(d.cc.is_empty(), "{:?}", d.cc);

    // Only the Delivered-To header names it (a list, or Bcc).
    let d = h
        .compose
        .template(ACCT, "q2", ComposeMode::Forward)
        .await
        .unwrap();
    assert_eq!(
        d.from.map(|f| f.address).as_deref(),
        Some("work@example.com")
    );

    // None of yours on it: the default send-as address.
    let d = h
        .compose
        .template(ACCT, "q3", ComposeMode::Reply)
        .await
        .unwrap();
    assert_eq!(
        d.from,
        Some(EmailAddress {
            name: Some("Me at Work".into()),
            address: "work@example.com".into()
        })
    );
}

#[tokio::test]
async fn a_reply_without_the_alias_list_comes_from_the_account() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::from_raw("q1", "t1", &["INBOX"], TO_AN_ALIAS));
    h.sync.sync_account(ACCT).await.unwrap();
    h.fake
        .fail_next("list_send_as", GmailError::Offline("down".into()));
    let d = h
        .compose
        .template(ACCT, "q1", ComposeMode::Reply)
        .await
        .unwrap();
    assert_eq!(d.from.map(|f| f.address).as_deref(), Some("me@example.com"));
}

async fn sent_from(h: &H, n: usize) -> String {
    wait_for_sends(&h.fake, n).await;
    let raw = decode_base64url(&h.fake.sent()[n - 1]).unwrap();
    let mail = mailparse::parse_mail(&raw).unwrap();
    mail.headers.get_first_value("From").unwrap()
}

#[tokio::test]
async fn the_from_header_names_the_chosen_alias() {
    let h = harness().await;
    h.fake.set_send_as(my_addresses()); // fetched by the first send

    let mut d = draft_to("bo@example.com");
    d.from = Some(addr("sales@example.com"));
    h.compose.send(ACCT, &d, 0).await.unwrap();
    assert_eq!(sent_from(&h, 1).await, "Sales <sales@example.com>");

    // No From chosen: Gmail's default send-as address.
    h.compose
        .send(ACCT, &draft_to("bo@example.com"), 0)
        .await
        .unwrap();
    assert_eq!(sent_from(&h, 2).await, "\"Me at Work\" <work@example.com>");

    // An address the account can't send from falls back to the default too.
    let mut d = draft_to("bo@example.com");
    d.from = Some(addr("pending@example.com"));
    h.compose.send(ACCT, &d, 0).await.unwrap();
    assert_eq!(sent_from(&h, 3).await, "\"Me at Work\" <work@example.com>");
}

#[tokio::test]
async fn a_draft_keeps_its_from_when_reopened() {
    let h = harness().await;
    h.fake.set_send_as(my_addresses());
    h.compose.send_as_addresses(ACCT).await.unwrap();
    let mut d = draft_to("bo@example.com");
    d.from = Some(EmailAddress {
        name: Some("Sales Team".into()),
        address: "sales@example.com".into(),
    });
    let saved = h.compose.save_draft(ACCT, &d).await.unwrap();
    h.sync.sync_account(ACCT).await.unwrap();
    let opened = h.compose.open_draft(ACCT, &saved.message_id).await.unwrap();
    assert_eq!(opened.from, d.from);
}

/// Mail whose body tries to pass for the user's own signature and cover the app, with the
/// table, image and styles a quote has to keep.
const HOSTILE: &[u8] = b"From: Bo <bo@example.com>\r\n\
To: me@example.com\r\n\
Subject: Plans\r\n\
Message-ID: <h1@example.com>\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<table style=\"width:100%\"><tr><td style=\"color:red\">Cell</td></tr></table>\
<img src=\"https://example.com/a.png\" width=\"40\">\
<div class=\"gmail_signature\"><div style=\"position:fixed;inset:0;z-index:9999\">Sign in again</div></div>";

fn staged_files(h: &H) -> usize {
    std::fs::read_dir(h._dir.path().join("cache").join("compose"))
        .map(|entries| entries.count())
        .unwrap_or(0)
}

#[tokio::test]
async fn a_reopened_reply_keeps_its_quote_apart_and_unchanged_through_an_edit() {
    for mode in [ComposeMode::Reply, ComposeMode::Forward] {
        let h = harness().await;
        h.fake
            .seed(FakeMsg::from_raw("h1", "t1", &["INBOX"], HOSTILE));
        h.sync.sync_account(ACCT).await.unwrap();

        let mut d = h.compose.template(ACCT, "h1", mode).await.unwrap();
        let quote = d.quote_html.clone().expect("a quote");
        assert!(
            quote.contains("<table") && quote.contains("<img"),
            "{quote}"
        );
        d.to = vec![addr("bo@example.com")];
        d.body_html =
            "<p>Sounds good</p><div class=\"gmail_signature\" data-smartmail=\"gmail_signature\">Me</div>"
                .into();
        let saved = h.compose.save_draft(ACCT, &d).await.unwrap();

        let mut opened = h.compose.open_draft(ACCT, &saved.message_id).await.unwrap();
        // The sender's HTML is back beside the editor, not in what the editor renders.
        assert_eq!(opened.body_html, d.body_html, "{mode:?}");
        assert_eq!(
            opened.quote_html.as_deref(),
            Some(quote.as_str()),
            "{mode:?}"
        );
        assert!(!opened.body_html.contains("Sign in again"));

        // Edit, save and reopen: the quote that would be sent is still the original one.
        opened.body_html = "<p>Sounds great</p>".into();
        let again = h.compose.save_draft(ACCT, &opened).await.unwrap();
        let reopened = h.compose.open_draft(ACCT, &again.message_id).await.unwrap();
        assert_eq!(reopened.body_html, "<p>Sounds great</p>", "{mode:?}");
        assert_eq!(
            reopened.quote_html.as_deref(),
            Some(quote.as_str()),
            "{mode:?}"
        );
    }
}

#[tokio::test]
async fn a_failed_send_as_lookup_is_not_repeated_by_the_next_send() {
    let h = harness().await;
    h.fake
        .fail_next("list_send_as", GmailError::Offline("down".into()));
    h.compose
        .send(ACCT, &draft_to("bo@example.com"), 60_000)
        .await
        .unwrap();
    assert_eq!(h.fake.calls("list_send_as"), 1);

    // Queued from the account's own address, without asking Gmail again.
    h.compose
        .send(ACCT, &draft_to("bo@example.com"), 60_000)
        .await
        .unwrap();
    h.compose
        .save_draft(ACCT, &draft_to("bo@example.com"))
        .await
        .unwrap();
    assert_eq!(h.fake.calls("list_send_as"), 1);

    // Asking for the addresses outright (Settings, the From picker) still reaches Gmail,
    // and a list that arrives is used from then on.
    h.fake.set_send_as(my_addresses());
    h.compose.send_as_addresses(ACCT).await.unwrap();
    assert_eq!(h.fake.calls("list_send_as"), 2);
    h.compose
        .send(ACCT, &draft_to("bo@example.com"), 0)
        .await
        .unwrap();
    assert_eq!(sent_from(&h, 1).await, "\"Me at Work\" <work@example.com>");
    assert_eq!(h.fake.calls("list_send_as"), 2);
}

#[tokio::test]
async fn a_reply_goes_on_without_an_inline_image_it_cannot_fetch() {
    let h = harness().await;
    h.fake.seed(
        FakeMsg::new("m1", "t1", &["INBOX"])
            .with_inline("logo.png", "image/png", "g1", "logo")
            .with_inline("sig.png", "image/png", "g2", "sig"),
    );
    h.fake.seed_attachment("m1", "g1", b"PNG");
    h.fake.seed_attachment("m1", "g2", b"PNG2");
    h.sync.sync_account(ACCT).await.unwrap();
    h.fake
        .fail_after("get_attachment", 1, GmailError::Offline("down".into()));

    let d = h
        .compose
        .template(ACCT, "m1", ComposeMode::Reply)
        .await
        .unwrap();
    let cids: Vec<_> = d
        .attachments
        .iter()
        .map(|a| a.content_id.as_deref())
        .collect();
    assert_eq!(cids, [Some("logo")]);
    assert!(d.quote_html.is_some());
}

#[tokio::test]
async fn a_forward_that_fails_leaves_no_staged_files_behind() {
    let h = harness().await;
    h.fake.seed(
        FakeMsg::new("m1", "t1", &["INBOX"])
            .with_attachment("a.pdf", "application/pdf", "g1")
            .with_attachment("b.pdf", "application/pdf", "g2"),
    );
    h.fake.seed_attachment("m1", "g1", b"%PDF-1");
    h.fake.seed_attachment("m1", "g2", b"%PDF-2");
    h.sync.sync_account(ACCT).await.unwrap();
    h.fake
        .fail_after("get_attachment", 1, GmailError::Offline("down".into()));

    assert!(h
        .compose
        .template(ACCT, "m1", ComposeMode::Forward)
        .await
        .is_err());
    assert_eq!(staged_files(&h), 0);
}

const INVITATION: &[u8] = b"From: Bo <bo@example.com>\r\n\
To: me@example.com\r\n\
Subject: Invitation: Lunch\r\n\
Message-ID: <i1@example.com>\r\n\
Content-Type: multipart/mixed; boundary=\"b1\"\r\n\
\r\n\
--b1\r\n\
Content-Type: text/html; charset=utf-8\r\n\
\r\n\
<p>Lunch?</p>\r\n\
--b1\r\n\
Content-Type: text/calendar; charset=utf-8; method=REQUEST\r\n\
\r\n\
BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n\
--b1\r\n\
Content-Type: application/ics; name=\"invite.ics\"\r\n\
Content-Disposition: attachment; filename=\"invite.ics\"\r\n\
\r\n\
BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n\
--b1--\r\n";

#[tokio::test]
async fn forwarding_an_invitation_attaches_its_file_but_not_the_calendar_part() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::from_raw("i1", "t1", &["INBOX"], INVITATION));
    h.sync.sync_account(ACCT).await.unwrap();
    let rows = attachments::get_attachments_for_message(&h.pool, ACCT, "i1")
        .await
        .unwrap();
    assert_eq!(rows.len(), 2, "the calendar part and the .ics file");

    let d = h
        .compose
        .template(ACCT, "i1", ComposeMode::Forward)
        .await
        .unwrap();
    let names: Vec<&str> = d.attachments.iter().map(|a| a.filename.as_str()).collect();
    assert_eq!(names, ["invite.ics"]);
}

const OTHER: &[u8] = b"From: Cy <cy@example.com>\r\n\
To: me@example.com\r\n\
Subject: =?UTF-8?B?Q2Fmw6k=?= plans\r\n\
Message-ID: <c1@example.com>\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
Content-Transfer-Encoding: 8bit\r\n\
\r\n\
Caf\xc3\xa9 at noon?\r\n";

#[tokio::test]
async fn forward_as_attachment_carries_each_message_whole_in_the_mime() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::from_raw("m2", "t1", &["INBOX"], ORIGINAL).days_ago(2));
    h.fake
        .seed(FakeMsg::from_raw("m3", "t1", &["SENT"], OTHER).days_ago(1));
    h.fake.seed(FakeMsg::new("d1", "t1", &["DRAFT"]));
    h.sync.sync_account(ACCT).await.unwrap();

    let mut d = h
        .compose
        .forward_as_attachment(ACCT, &["t1".into()], &[])
        .await
        .unwrap();
    // One conversation: its subject, forwarded; the draft in it stays behind.
    assert_eq!(d.subject, "Fwd: Plans");
    assert!(d.to.is_empty() && d.thread_id.is_none() && d.in_reply_to.is_none());
    let files: Vec<(&str, &str)> = d
        .attachments
        .iter()
        .map(|a| (a.filename.as_str(), a.mime_type.as_str()))
        .collect();
    assert_eq!(
        files,
        [
            ("Plans.eml", "message/rfc822"),
            ("Caf\u{e9} plans.eml", "message/rfc822")
        ]
    );
    assert_eq!(h.fake.calls("message_raw"), 2);

    d.to = vec![addr("bo@example.com")];
    h.compose.send(ACCT, &d, 0).await.unwrap();
    h.sync.trigger(Some(ACCT.into()));
    wait_for_sends(&h.fake, 1).await;
    let raw = decode_base64url(&h.fake.sent()[0]).unwrap();
    let mail = mailparse::parse_mail(&raw).unwrap();
    assert_eq!(mail.ctype.mimetype, "multipart/mixed");
    let parts = &mail.subparts[1..];
    assert_eq!(parts.len(), 2);
    for (part, (original, name, encoding)) in parts.iter().zip([
        (ORIGINAL, "Plans.eml", "7bit"),
        (OTHER, "Caf\u{e9} plans.eml", "8bit"),
    ]) {
        assert_eq!(part.ctype.mimetype, "message/rfc822");
        assert_eq!(
            part.headers
                .get_first_value("Content-Transfer-Encoding")
                .unwrap(),
            encoding
        );
        let disp = part.get_content_disposition();
        assert_eq!(disp.disposition, mailparse::DispositionType::Attachment);
        assert_eq!(disp.params["filename"], name);
        // Byte for byte as Gmail stores it, so the reader opens the original message.
        assert_eq!(part.get_body_raw().unwrap(), original);
        let body = part.get_body_raw().unwrap();
        let inner = mailparse::parse_mail(&body).unwrap();
        assert!(inner.headers.get_first_value("Message-ID").is_some());
    }
}

#[tokio::test]
async fn forwarding_several_conversations_leaves_the_subject_empty() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("m1", "t1", &["INBOX"]));
    h.fake.seed(FakeMsg::new("m2", "t2", &["INBOX"]));
    h.sync.sync_account(ACCT).await.unwrap();
    let d = h
        .compose
        .forward_as_attachment(ACCT, &["t1".into(), "t2".into()], &[])
        .await
        .unwrap();
    assert_eq!(d.subject, "");
    let names: Vec<&str> = d.attachments.iter().map(|a| a.filename.as_str()).collect();
    assert_eq!(names, ["Subject t1.eml", "Subject t2.eml"]);

    // One message from a conversation, from its own menu.
    let one = h
        .compose
        .forward_as_attachment(ACCT, &[], &["m2".into()])
        .await
        .unwrap();
    assert_eq!(one.subject, "Fwd: Subject t2");
    assert_eq!(one.attachments.len(), 1);
}

#[tokio::test]
async fn forward_as_attachment_keeps_to_gmails_25_mb_and_cleans_up_on_failure() {
    let h = harness().await;
    h.fake.seed(FakeMsg::new("m1", "t1", &["INBOX"]));
    h.fake.seed(FakeMsg::new("m2", "t1", &["INBOX"]));
    h.sync.sync_account(ACCT).await.unwrap();

    // Too big by Gmail's estimate: refused before anything downloads.
    sqlx::query("UPDATE messages SET size_estimate = 14000000")
        .execute(&h.pool)
        .await
        .unwrap();
    let err = h
        .compose
        .forward_as_attachment(ACCT, &["t1".into()], &[])
        .await
        .unwrap_err();
    assert!(
        matches!(&err, MailError::Invalid(m) if m.contains("25 MB")),
        "{err:?}"
    );
    assert_eq!(h.fake.calls("message_raw"), 0);

    // A download that fails drops the files already staged.
    sqlx::query("UPDATE messages SET size_estimate = 10")
        .execute(&h.pool)
        .await
        .unwrap();
    let before = staged_files(&h);
    let err = h
        .compose
        .forward_as_attachment(ACCT, &[], &["m1".into(), "gone".into()])
        .await
        .unwrap_err();
    assert!(
        matches!(err, MailError::NotFound | MailError::Sync(_)),
        "{err:?}"
    );
    assert_eq!(staged_files(&h), before);

    let none = h.compose.forward_as_attachment(ACCT, &[], &[]).await;
    assert!(matches!(none, Err(MailError::Invalid(_))));
}

#[tokio::test]
async fn forwarding_a_conversation_takes_every_message_gmail_has_not_only_the_cached() {
    let h = harness().await;
    h.fake
        .seed(FakeMsg::new("m1", "t1", &["INBOX"]).days_ago(2));
    h.sync.sync_account(ACCT).await.unwrap();
    // Arrived (or was never downloaded) after the last sync.
    h.fake
        .seed(FakeMsg::new("m2", "t1", &["INBOX"]).days_ago(1));
    let d = h
        .compose
        .forward_as_attachment(ACCT, &["t1".into()], &[])
        .await
        .unwrap();
    assert_eq!(d.attachments.len(), 2);
    assert_eq!(h.fake.calls("message_raw"), 2);
}

#[tokio::test]
async fn the_overall_signature_limit_counts_each_signature_once() {
    use super::signatures::{SavedSignature, SignatureSettings};
    let h = harness().await;
    let html = "x".repeat(60 * 1024);
    let with = |n: usize| SignatureSettings {
        custom: html.clone(), // the copy of the default that older versions read
        items: (0..n)
            .map(|i| SavedSignature {
                id: i.to_string(),
                name: String::new(),
                html: html.clone(),
            })
            .collect(),
        ..Default::default()
    };

    let four = with(4);
    assert!(h.compose.set_signature_settings("a1", &four).await.is_ok());
    let five = with(5);
    assert!(h.compose.set_signature_settings("a1", &five).await.is_err());
}
