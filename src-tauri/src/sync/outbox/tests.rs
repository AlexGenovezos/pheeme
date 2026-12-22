use super::payload::SendPayload;
use super::*;

#[tokio::test(start_paused = true)]
async fn batch_waits_for_in_flight_requests_and_reports_the_first_error_in_input_order() {
    use crate::gmail::client::MAX_CONCURRENT_REQUESTS;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;
    use tokio::{sync::Notify, time};

    let ids: Vec<_> = (0..=MAX_CONCURRENT_REQUESTS)
        .map(|i| i.to_string())
        .collect();
    let next_chunk = ids.last().unwrap().as_str();
    let later_error = &Notify::new();
    let settled = &AtomicBool::new(false);
    let result = time::timeout(
        Duration::from_secs(1),
        request_batch(
            &ids,
            |id| async move {
                match id {
                    "0" => Err(GmailError::Api {
                        status: 404,
                        reason: None,
                        message: "gone".into(),
                    }),
                    "1" => {
                        later_error.notified().await;
                        Err(GmailError::Offline("offline".into()))
                    }
                    "2" => {
                        later_error.notify_one();
                        Err(GmailError::Api {
                            status: 403,
                            reason: None,
                            message: "denied".into(),
                        })
                    }
                    "3" => {
                        time::sleep(Duration::from_millis(10)).await;
                        settled.store(true, Ordering::Relaxed);
                        Ok(())
                    }
                    _ if id == next_chunk => {
                        panic!("started another group after a failure")
                    }
                    _ => Ok(()),
                }
            },
            |()| {},
        ),
    )
    .await
    .expect("requests overlap");
    assert!(matches!(result, Err(GmailError::Offline(_))));
    assert!(settled.load(Ordering::Relaxed));
}

fn op(kind: OpKind, payload: &str) -> DbOp {
    DbOp {
        seq: 1,
        id: "op".into(),
        account_id: "acct".into(),
        kind: kind.as_str().into(),
        payload: payload.into(),
        status: OpStatus::Pending.as_str().into(),
        attempts: 0,
        next_attempt_at: 0,
        checks_done: 0,
        rfc822_message_id: None,
        last_error: None,
        created_at: 0,
        updated_at: 0,
    }
}

/// Queued rows outlive app versions: the JSON each kind of op wrote before the payload
/// shapes were typed, captured from that code, must read back and write out unchanged.
#[test]
fn payloads_round_trip_the_stored_json() {
    let stored = [
        (
            OpKind::Modify,
            r#"{"thread_ids":["t1","t2"],"add":["STARRED"],"remove":["INBOX","UNREAD"]}"#,
        ),
        (
            OpKind::Modify,
            r#"{"thread_ids":["t1"],"remove":["UNREAD"],"sweep":"in:inbox is:unread"}"#,
        ),
        (OpKind::Modify, r#"{"remove":["UNREAD"],"sweep":"label:x"}"#),
        (OpKind::Trash, r#"{"thread_ids":["t1","t3"]}"#),
        (
            OpKind::Send,
            r#"{"raw":"UmF3","thread_id":"t9","draft_id":"r-1"}"#,
        ),
        (OpKind::Send, r#"{"raw":"UmF3"}"#),
        // A `cleanup` op: only the draft still to delete.
        (OpKind::Send, r#"{"draft_id":"r-1"}"#),
    ];
    for (kind, json) in stored {
        let payload = Payload::of(&op(kind, json)).unwrap();
        assert_eq!(payload.kind(), kind, "{json}");
        assert_eq!(payload.to_json().unwrap(), json);
    }
}

#[test]
fn payloads_write_the_stored_json() {
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let written = [
        (
            Payload::Modify(LabelChange {
                thread_ids: s(&["t1", "t2"]),
                add: s(&["STARRED"]),
                remove: s(&["INBOX", "UNREAD"]),
                sweep: None,
            }),
            r#"{"thread_ids":["t1","t2"],"add":["STARRED"],"remove":["INBOX","UNREAD"]}"#,
        ),
        (
            Payload::Modify(LabelChange {
                thread_ids: s(&[]),
                add: s(&[]),
                remove: s(&["UNREAD"]),
                sweep: Some("label:x".into()),
            }),
            r#"{"remove":["UNREAD"],"sweep":"label:x"}"#,
        ),
        (
            Payload::Trash(TrashThreads {
                thread_ids: s(&["t1", "t3"]),
            }),
            r#"{"thread_ids":["t1","t3"]}"#,
        ),
        (
            Payload::Send(SendPayload {
                raw: Some("UmF3".into()),
                thread_id: Some("t9".into()),
                draft_id: Some("r-1".into()),
            }),
            r#"{"raw":"UmF3","thread_id":"t9","draft_id":"r-1"}"#,
        ),
        (
            Payload::Send(SendPayload {
                draft_id: Some("r-1".into()),
                ..Default::default()
            }),
            r#"{"draft_id":"r-1"}"#,
        ),
    ];
    for (payload, json) in written {
        assert_eq!(payload.to_json().unwrap(), json);
    }
}

#[test]
fn kinds_and_statuses_keep_their_stored_strings() {
    for (kind, s) in [
        (OpKind::Modify, "modify"),
        (OpKind::Trash, "trash"),
        (OpKind::Send, "send"),
    ] {
        assert_eq!(kind.as_str(), s);
        assert_eq!(OpKind::parse(s), Some(kind));
    }
    for (status, s) in [
        (OpStatus::Pending, "pending"),
        (OpStatus::Checking, "checking"),
        (OpStatus::Unconfirmed, "unconfirmed"),
        (OpStatus::Failed, "failed"),
        (OpStatus::Cleanup, "cleanup"),
    ] {
        assert_eq!(status.as_str(), s);
        assert_eq!(OpStatus::parse(s), Some(status));
    }
    assert_eq!(OpKind::parse("archive"), None);
    assert_eq!(OpStatus::parse("done"), None);
}
