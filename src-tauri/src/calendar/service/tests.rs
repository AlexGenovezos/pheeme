use super::*;
use crate::calendar::fake::{calendar, timed, FakeCalendar};
use crate::db::test_support::TestDb;
use crate::gmail::GmailError;
use crate::sync::events::RecordingEvents;
use serde_json::json;
use std::collections::HashMap;

pub(in crate::calendar) fn ms(s: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(s)
        .unwrap()
        .timestamp_millis()
}

pub(in crate::calendar) struct Harness {
    _db: TestDb,
    fakes: HashMap<String, Arc<FakeCalendar>>,
    pub(in crate::calendar) events: Arc<RecordingEvents>,
    pub(in crate::calendar) service: Arc<CalendarService>,
}

pub(in crate::calendar) async fn harness(accounts: &[&str]) -> Harness {
    let db = TestDb::new().await;
    let mut fakes = HashMap::new();
    for id in accounts {
        db.add_account(id).await;
        let fake = Arc::new(FakeCalendar::default());
        let mut primary = calendar(&format!("{id}@example.com"));
        primary.primary = true;
        fake.add_calendar(primary);
        fakes.insert((*id).to_owned(), fake);
    }
    let by_account = fakes.clone();
    let api_for: CalendarFactory =
        Arc::new(move |account_id: &str| by_account[account_id].clone() as Arc<dyn CalendarApi>);
    let events = Arc::new(RecordingEvents::default());
    let service = CalendarService::new(db.pool.clone(), api_for, events.clone());
    Harness {
        _db: db,
        fakes,
        events,
        service,
    }
}

impl Harness {
    pub(in crate::calendar) fn fake(&self, account: &str) -> &FakeCalendar {
        &self.fakes[account]
    }

    pub(in crate::calendar) async fn grant(&self, account: &str) {
        self.service.sync_now(account).await.unwrap();
    }
}

pub(in crate::calendar) fn standup_series() -> serde_json::Value {
    let mut e = timed(
        "standup",
        "Standup",
        "2026-10-26T09:00:00-04:00",
        "2026-10-26T09:15:00-04:00",
    );
    e["recurrence"] = json!(["RRULE:FREQ=WEEKLY;BYDAY=MO"]);
    e
}

#[tokio::test]
async fn events_merges_accounts_and_expands_series() {
    let h = harness(&["a", "b"]).await;
    h.fake("a").put("a@example.com", standup_series());
    h.fake("b").put(
        "b@example.com",
        timed(
            "lunch",
            "Lunch",
            "2026-11-10T12:00:00-05:00",
            "2026-11-10T13:00:00-05:00",
        ),
    );
    h.grant("a").await;
    h.grant("b").await;

    let got = h
        .service
        .events(
            ms("2026-11-08T00:00:00Z"),
            ms("2026-11-15T00:00:00Z"),
            "UTC",
        )
        .await
        .unwrap();

    let summary: Vec<(&str, &str, &str)> = got
        .iter()
        .map(|e| {
            (
                e.account_id.as_str(),
                e.id.as_str(),
                e.summary.as_deref().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            ("a", "standup_20261109T140000Z", "Standup"),
            ("b", "lunch", "Lunch")
        ]
    );
    assert_eq!(got[0].master_id.as_deref(), Some("standup"));
    assert!(got[0].recurring);
    assert_eq!(got[0].start.ms, Some(ms("2026-11-09T14:00:00Z")));
    assert!(!got[1].recurring);
}

#[tokio::test]
async fn range_includes_override_moved_into_range() {
    let h = harness(&["a"]).await;
    h.fake("a").put("a@example.com", standup_series());
    let mut moved = timed(
        "standup_20261102T140000Z",
        "Standup (moved)",
        "2026-11-10T10:00:00-05:00",
        "2026-11-10T10:15:00-05:00",
    );
    moved["recurringEventId"] = json!("standup");
    moved["originalStartTime"] =
        json!({"dateTime": "2026-11-02T09:00:00-05:00", "timeZone": "America/New_York"});
    h.fake("a").put("a@example.com", moved);
    h.grant("a").await;

    let week = h
        .service
        .events(
            ms("2026-11-09T00:00:00Z"),
            ms("2026-11-16T00:00:00Z"),
            "UTC",
        )
        .await
        .unwrap();
    let ids: Vec<&str> = week.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["standup_20261109T140000Z", "standup_20261102T140000Z"]
    );
    assert_eq!(week[1].summary.as_deref(), Some("Standup (moved)"));
    assert_eq!(week[1].master_id.as_deref(), Some("standup"));

    let before = h
        .service
        .events(
            ms("2026-10-26T00:00:00Z"),
            ms("2026-11-09T00:00:00Z"),
            "UTC",
        )
        .await
        .unwrap();
    let ids: Vec<&str> = before.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(ids, vec!["standup_20261026T130000Z"]);
}

#[tokio::test]
async fn all_day_events_are_trimmed_by_the_viewers_zone() {
    let h = harness(&["a"]).await;
    h.fake("a").put(
        "a@example.com",
        json!({"id": "holiday", "status": "confirmed", "etag": "\"h\"", "summary": "Holiday",
                   "start": {"date": "2026-11-12"}, "end": {"date": "2026-11-13"}}),
    );
    h.grant("a").await;
    // Nov 11 in Los Angeles ends at Nov 12 08:00Z; the holiday is on Nov 12.
    let nov_11 = h
        .service
        .events(
            ms("2026-11-11T08:00:00Z"),
            ms("2026-11-12T08:00:00Z"),
            "America/Los_Angeles",
        )
        .await
        .unwrap();
    assert!(nov_11.is_empty(), "{nov_11:?}");
    let nov_12 = h
        .service
        .events(
            ms("2026-11-12T08:00:00Z"),
            ms("2026-11-13T08:00:00Z"),
            "America/Los_Angeles",
        )
        .await
        .unwrap();
    assert!(nov_12[0].all_day);
    assert_eq!(nov_12[0].start.date.as_deref(), Some("2026-11-12"));
    assert_eq!(nov_12[0].end.date.as_deref(), Some("2026-11-13"));
}

#[tokio::test]
async fn hidden_calendar_events_are_left_out_and_toggle_emits_update() {
    let h = harness(&["a"]).await;
    h.fake("a").put(
        "a@example.com",
        timed(
            "lunch",
            "Lunch",
            "2026-11-10T12:00:00-05:00",
            "2026-11-10T13:00:00-05:00",
        ),
    );
    h.grant("a").await;
    h.events.take();

    h.service
        .set_calendar_hidden("a", "a@example.com", true)
        .await
        .unwrap();
    let got = h
        .service
        .events(
            ms("2026-11-10T00:00:00Z"),
            ms("2026-11-11T00:00:00Z"),
            "UTC",
        )
        .await
        .unwrap();
    assert!(got.is_empty());
    assert_eq!(h.events.names(), vec!["calendar:updated"]);
    let accounts = h.service.accounts().await.unwrap();
    assert!(accounts[0].calendars[0].hidden);
}

#[tokio::test]
async fn regular_tick_removes_unsubscribed_calendars_and_notifies_the_sidebar() {
    let h = harness(&["a"]).await;
    h.fake("a").add_calendar(calendar("team"));
    h.fake("a").put("team", standup_series());
    h.grant("a").await;
    assert_eq!(h.service.accounts().await.unwrap()[0].calendars.len(), 2);
    assert_eq!(
        h.service
            .events(
                ms("2026-11-09T00:00:00Z"),
                ms("2026-11-10T00:00:00Z"),
                "UTC",
            )
            .await
            .unwrap()
            .len(),
        1
    );
    let checked_at = db::calendar::access(&h.service.db, "a")
        .await
        .unwrap()
        .unwrap()
        .settings_checked_at
        .unwrap();
    h.events.take();

    h.fake("a").remove_calendar("team");
    h.service.tick(checked_at + 15_000).await;

    let accounts = h.service.accounts().await.unwrap();
    assert_eq!(accounts[0].calendars.len(), 1);
    assert_eq!(accounts[0].calendars[0].id, "a@example.com");
    assert!(h
        .service
        .events(
            ms("2026-11-09T00:00:00Z"),
            ms("2026-11-10T00:00:00Z"),
            "UTC",
        )
        .await
        .unwrap()
        .is_empty());
    assert_eq!(h.events.names(), vec!["calendar:updated"]);
    assert_eq!(
        db::calendar::access(&h.service.db, "a")
            .await
            .unwrap()
            .unwrap()
            .settings_checked_at,
        Some(checked_at),
        "settings keep their slower refresh interval"
    );
}

#[tokio::test]
async fn missing_scope_marks_status_and_skips_until_reset() {
    let h = harness(&["a"]).await;
    h.grant("a").await;
    h.events.take();
    h.fake("a").fail_with(|| GmailError::Api {
        status: 403,
        reason: Some("insufficientPermissions".into()),
        message: "Request had insufficient authentication scopes.".into(),
    });

    h.service.tick(1_000).await;
    let accounts = h.service.accounts().await.unwrap();
    assert_eq!(accounts[0].access.status, "missing_scope");
    assert_eq!(h.events.names(), vec!["calendar:access"]);

    let calls = h.fake("a").calls();
    h.service.tick(2_000).await;
    assert_eq!(h.fake("a").calls(), calls, "a held account isn't polled");

    h.fake("a").succeed();
    let access = h.service.sync_now("a").await.unwrap();
    assert_eq!(access.status, "on");
    assert!(h.fake("a").calls() > calls);
    assert_eq!(h.events.names(), vec!["calendar:access"]);
}

#[tokio::test]
async fn offline_leaves_the_status_alone() {
    let h = harness(&["a"]).await;
    h.grant("a").await;
    h.fake("a")
        .fail_with(|| GmailError::Offline("no route".into()));
    h.service.tick(1_000).await;
    assert_eq!(h.service.accounts().await.unwrap()[0].access.status, "on");
}

#[tokio::test]
async fn api_disabled_links_to_the_project() {
    let h = harness(&["a"]).await;
    h.fake("a").fail_with(|| GmailError::Api {
        status: 403,
        reason: Some("accessNotConfigured".into()),
        message: "Google Calendar API has not been used in project 42 before or it is disabled."
            .into(),
    });
    let access = h.service.sync_now("a").await.unwrap();
    assert_eq!(access.status, "api_disabled");
    assert_eq!(
        access.enable_url.as_deref(),
        Some(
            "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com?project=42"
        )
    );
}

#[tokio::test]
async fn accounts_lists_never_granted_accounts_as_unknown() {
    let h = harness(&["a", "b"]).await;
    h.grant("a").await;
    let accounts = h.service.accounts().await.unwrap();
    assert_eq!(accounts.len(), 2);
    assert_eq!(accounts[0].account_id, "a");
    assert_eq!(accounts[0].access.status, "on");
    assert_eq!(accounts[0].calendars.len(), 1);
    assert!(accounts[0].calendars[0].primary);
    assert_eq!(accounts[1].email, "b@example.com");
    assert_eq!(accounts[1].access.status, "unknown");
    assert!(accounts[1].calendars.is_empty());
}

#[tokio::test]
async fn tick_only_syncs_granted_accounts_and_reports_changes() {
    let h = harness(&["a", "b"]).await;
    h.grant("a").await;
    h.events.take();
    let b_calls = h.fake("b").calls();

    h.fake("a").put(
        "a@example.com",
        timed(
            "new",
            "New",
            "2026-11-10T12:00:00-05:00",
            "2026-11-10T13:00:00-05:00",
        ),
    );
    h.service.tick(5_000).await;

    assert_eq!(h.fake("b").calls(), b_calls, "never-granted b isn't polled");
    assert_eq!(h.events.names(), vec!["calendar:updated"]);
    h.service.tick(6_000).await;
    assert!(
        h.events.names().is_empty(),
        "nothing changed, nothing emitted"
    );
}

#[tokio::test]
async fn a_requested_sync_that_failed_offline_is_retried_next_tick() {
    let h = harness(&["a"]).await;
    h.fake("a")
        .fail_with(|| GmailError::Offline("no route".into()));
    h.service.trigger(Some("a".into()));
    h.service.tick(1_000).await;
    assert_eq!(
        h.service.accounts().await.unwrap()[0].access.status,
        "unknown"
    );

    h.fake("a").succeed();
    h.service.tick(2_000).await;
    assert_eq!(h.service.accounts().await.unwrap()[0].access.status, "on");
}

#[tokio::test]
async fn triggered_account_is_synced_even_when_never_granted() {
    let h = harness(&["a"]).await;
    h.service.trigger(Some("a".into()));
    h.service.tick(1_000).await;
    assert_eq!(h.service.accounts().await.unwrap()[0].access.status, "on");
}

pub(in crate::calendar) fn guest_event() -> serde_json::Value {
    let mut e = timed(
        "review",
        "Review",
        "2026-11-10T10:00:00-05:00",
        "2026-11-10T11:00:00-05:00",
    );
    e["organizer"] = json!({"email": "boss@example.com", "displayName": "Boss"});
    e["attendees"] = json!([
        {"email": "boss@example.com", "organizer": true, "responseStatus": "accepted"},
        {"email": "a@example.com", "self": true, "responseStatus": "needsAction"}
    ]);
    e
}

#[tokio::test]
async fn detail_of_single_event() {
    let h = harness(&["a"]).await;
    let mut e = timed(
        "planning",
        "Planning",
        "2026-11-10T10:00:00-05:00",
        "2026-11-10T11:00:00-05:00",
    );
    e["description"] = json!("Agenda");
    e["htmlLink"] = json!("https://calendar.google.com/e/1");
    e["visibility"] = json!("private");
    e["organizer"] = json!({"email": "a@example.com", "self": true});
    e["attendees"] = json!([
        {"email": "a@example.com", "self": true, "organizer": true, "responseStatus": "accepted"},
        {"email": "bo@example.com", "displayName": "Bo", "responseStatus": "tentative",
         "optional": true, "comment": "maybe"}
    ]);
    e["conferenceData"] = json!({"entryPoints": [
        {"entryPointType": "phone", "uri": "tel:+1"},
        {"entryPointType": "video", "uri": "https://meet.google.com/abc"}
    ]});
    e["reminders"] =
        json!({"useDefault": false, "overrides": [{"method": "popup", "minutes": 10}]});
    e["guestsCanInviteOthers"] = json!(false);
    h.fake("a").put("a@example.com", e);
    h.grant("a").await;

    let d = h
        .service
        .event_detail("a", "a@example.com", "planning")
        .await
        .unwrap();
    assert_eq!(d.event.summary.as_deref(), Some("Planning"));
    assert_eq!(d.description.as_deref(), Some("Agenda"));
    assert_eq!(
        d.organizer.as_ref().unwrap().email.as_deref(),
        Some("a@example.com")
    );
    assert!(d.organizer.as_ref().unwrap().is_self);
    assert_eq!(d.attendees.len(), 2);
    assert_eq!(d.attendees[1].response.as_deref(), Some("tentative"));
    assert!(d.attendees[1].optional);
    assert_eq!(d.attendees[1].comment.as_deref(), Some("maybe"));
    assert_eq!(d.meet_url.as_deref(), Some("https://meet.google.com/abc"));
    assert!(!d.conference_pending);
    assert!(d.recurrence.is_empty());
    assert!(d.original_start.is_none());
    assert!(!d.reminders.use_default);
    assert_eq!(
        d.reminders.overrides,
        vec![ReminderDto {
            method: "popup".into(),
            minutes: 10
        }]
    );
    assert_eq!(d.visibility.as_deref(), Some("private"));
    assert_eq!(
        d.html_link.as_deref(),
        Some("https://calendar.google.com/e/1")
    );
    assert!(!d.guests_can_modify);
    assert!(!d.guests_can_invite_others);
    assert!(d.guests_can_see_other_guests);
    assert!(d.can_edit && d.can_delete);
    assert!(!d.can_rsvp, "the organizer doesn't RSVP");
    let json = serde_json::to_value(&d).unwrap();
    assert_eq!(json["summary"], "Planning");
    assert_eq!(json["meetUrl"], "https://meet.google.com/abc");
}

#[tokio::test]
async fn detail_of_unstored_occurrence_uses_master_at_its_time() {
    let h = harness(&["a"]).await;
    let mut series = standup_series();
    series["recurrence"] = json!(["RRULE:FREQ=WEEKLY;BYDAY=MO"]);
    h.fake("a").put("a@example.com", series);
    h.grant("a").await;

    let d = h
        .service
        .event_detail("a", "a@example.com", "standup_20261109T140000Z")
        .await
        .unwrap();
    assert_eq!(d.event.id, "standup_20261109T140000Z");
    assert_eq!(d.event.master_id.as_deref(), Some("standup"));
    assert!(d.event.recurring);
    assert_eq!(d.event.summary.as_deref(), Some("Standup"));
    assert_eq!(d.event.start.ms, Some(ms("2026-11-09T14:00:00Z")));
    assert_eq!(d.event.end.ms, Some(ms("2026-11-09T14:15:00Z")));
    assert_eq!(
        d.original_start.unwrap().ms,
        Some(ms("2026-11-09T14:00:00Z"))
    );
    assert_eq!(d.recurrence, vec!["RRULE:FREQ=WEEKLY;BYDAY=MO".to_owned()]);

    // Not an occurrence of the rule (a Tuesday): not found.
    let err = h
        .service
        .event_detail("a", "a@example.com", "standup_20261110T140000Z")
        .await
        .unwrap_err();
    assert_eq!(err.code(), "not_found");
}

#[tokio::test]
async fn detail_of_unstored_all_day_occurrence() {
    let h = harness(&["a"]).await;
    h.fake("a").put(
        "a@example.com",
        json!({"id": "trip", "status": "confirmed", "etag": "\"t\"", "summary": "Trip",
                   "start": {"date": "2026-11-02"}, "end": {"date": "2026-11-04"},
                   "recurrence": ["RRULE:FREQ=WEEKLY"]}),
    );
    h.grant("a").await;
    let d = h
        .service
        .event_detail("a", "a@example.com", "trip_20261109")
        .await
        .unwrap();
    assert!(d.event.all_day);
    assert_eq!(d.event.start.date.as_deref(), Some("2026-11-09"));
    assert_eq!(d.event.end.date.as_deref(), Some("2026-11-11"));
    assert_eq!(
        d.original_start.unwrap().date.as_deref(),
        Some("2026-11-09")
    );
}

#[tokio::test]
async fn detail_flags_for_reader_calendar_and_guest_event() {
    let h = harness(&["a"]).await;
    h.fake("a").put("a@example.com", guest_event());
    let mut open = guest_event();
    open["id"] = json!("open");
    open["guestsCanModify"] = json!(true);
    h.fake("a").put("a@example.com", open);
    let mut ro = calendar("holidays");
    ro.access_role = "reader".into();
    h.fake("a").add_calendar(ro);
    let mut mine = timed(
        "mine",
        "Mine",
        "2026-11-10T10:00:00-05:00",
        "2026-11-10T11:00:00-05:00",
    );
    mine["organizer"] = json!({"email": "a@example.com", "self": true});
    h.fake("a").put("holidays", mine);
    h.grant("a").await;

    let guest = h
        .service
        .event_detail("a", "a@example.com", "review")
        .await
        .unwrap();
    assert!(!guest.can_edit, "a guest can't edit unless allowed");
    assert!(guest.can_rsvp);
    assert!(guest.can_delete);
    assert!(!guest.organizer.unwrap().is_self);
    let open = h
        .service
        .event_detail("a", "a@example.com", "open")
        .await
        .unwrap();
    assert!(open.can_edit && open.guests_can_modify);

    let reader = h
        .service
        .event_detail("a", "holidays", "mine")
        .await
        .unwrap();
    assert!(!reader.can_edit && !reader.can_delete);
}

#[tokio::test]
async fn listed_events_say_whether_they_can_be_edited() {
    let h = harness(&["a"]).await;
    h.fake("a").put("a@example.com", guest_event());
    h.fake("a").put("a@example.com", standup_series());
    let mut ro = calendar("holidays");
    ro.access_role = "reader".into();
    h.fake("a").add_calendar(ro);
    h.fake("a").put(
        "holidays",
        timed(
            "holiday",
            "Holiday",
            "2026-11-11T10:00:00-05:00",
            "2026-11-11T11:00:00-05:00",
        ),
    );
    h.grant("a").await;

    let got = h
        .service
        .events(
            ms("2026-11-08T00:00:00Z"),
            ms("2026-11-15T00:00:00Z"),
            "UTC",
        )
        .await
        .unwrap();
    let can = |id: &str| got.iter().find(|e| e.id.starts_with(id)).unwrap().can_edit;
    assert!(can("standup_"), "an occurrence of your own series");
    assert!(!can("review"), "someone else's invite");
    assert!(!can("holiday"), "a read-only calendar");
}

#[tokio::test]
async fn listed_events_carry_their_video_call() {
    let h = harness(&["a"]).await;
    let mut series = standup_series();
    series["location"] = json!("https://acme.zoom.us/j/42?pwd=z");
    h.fake("a").put("a@example.com", series);
    let mut teams = timed(
        "sync",
        "Sync",
        "2026-11-10T12:00:00-05:00",
        "2026-11-10T13:00:00-05:00",
    );
    teams["description"] = json!(
        "<a href=\"https://teams.microsoft.com/l/meetup-join/19%3a1%40thread.v2/0\">Join</a>"
    );
    h.fake("a").put("a@example.com", teams);
    let mut meet = timed(
        "meet",
        "Meet",
        "2026-11-11T12:00:00-05:00",
        "2026-11-11T13:00:00-05:00",
    );
    meet["hangoutLink"] = json!("https://meet.google.com/abc-defg-hij");
    h.fake("a").put("a@example.com", meet);
    h.fake("a").put(
        "a@example.com",
        timed(
            "lunch",
            "Lunch",
            "2026-11-12T12:00:00-05:00",
            "2026-11-12T13:00:00-05:00",
        ),
    );
    h.grant("a").await;

    let got = h
        .service
        .events(
            ms("2026-11-08T00:00:00Z"),
            ms("2026-11-15T00:00:00Z"),
            "UTC",
        )
        .await
        .unwrap();
    let call = |id: &str| {
        got.iter()
            .find(|e| e.id.starts_with(id))
            .unwrap()
            .meeting
            .clone()
            .map(|m| (m.provider.unwrap_or_default(), m.url))
    };
    assert_eq!(
        call("standup_"),
        Some(("Zoom".into(), "https://acme.zoom.us/j/42?pwd=z".into())),
        "an occurrence has its series' call"
    );
    assert_eq!(
        call("sync"),
        Some((
            "Microsoft Teams".into(),
            "https://teams.microsoft.com/l/meetup-join/19%3a1%40thread.v2/0".into()
        ))
    );
    assert_eq!(
        call("meet"),
        Some((
            "Google Meet".into(),
            "https://meet.google.com/abc-defg-hij".into()
        ))
    );
    assert_eq!(call("lunch"), None);
    let json = serde_json::to_value(&got[0]).unwrap();
    assert_eq!(json["meeting"]["provider"], "Zoom");
}

#[tokio::test]
async fn task_blocks_carry_their_task_link_and_cannot_be_edited() {
    let h = harness(&["a"]).await;
    let mut block = timed(
        "block",
        "Write report",
        "2026-11-10T15:00:00-05:00",
        "2026-11-10T16:00:00-05:00",
    );
    block["eventType"] = json!("focusTime");
    block["description"] = json!(
        "Changes made to the title, description, or attachments will not be saved. \
             To make edits, please go to: https://tasks.google.com/task/m6D4f5_SATtUpxoQ"
    );
    h.fake("a").put("a@example.com", block);
    h.fake("a").put(
        "a@example.com",
        timed(
            "lunch",
            "Lunch",
            "2026-11-12T12:00:00-05:00",
            "2026-11-12T13:00:00-05:00",
        ),
    );
    h.grant("a").await;

    let got = h
        .service
        .events(
            ms("2026-11-08T00:00:00Z"),
            ms("2026-11-15T00:00:00Z"),
            "UTC",
        )
        .await
        .unwrap();
    let event = |id: &str| got.iter().find(|e| e.id == id).unwrap();
    let link = "https://tasks.google.com/task/m6D4f5_SATtUpxoQ";
    assert_eq!(event("block").task_link.as_deref(), Some(link));
    assert!(!event("block").can_edit, "a task block is edited in Tasks");
    assert_eq!(event("lunch").task_link, None);
    assert!(event("lunch").can_edit);
    let json = serde_json::to_value(event("block")).unwrap();
    assert_eq!(json["taskLink"], link);

    let detail = h
        .service
        .event_detail("a", "a@example.com", "block")
        .await
        .unwrap();
    assert_eq!(detail.event.task_link.as_deref(), Some(link));
    assert!(!detail.event.can_edit && !detail.can_edit && !detail.can_delete);
}

#[tokio::test]
async fn search_matches_every_word_and_finds_occurrences() {
    let h = harness(&["a"]).await;
    h.fake("a").put("a@example.com", standup_series());
    let mut lunch = timed(
        "lunch",
        "Lunch",
        "2026-11-10T12:00:00-05:00",
        "2026-11-10T13:00:00-05:00",
    );
    lunch["location"] = json!("Tartine Bakery");
    lunch["attendees"] = json!([{"email": "dana@example.com", "displayName": "Dana Scully"}]);
    h.fake("a").put("a@example.com", lunch);
    h.grant("a").await;
    let search = |q: &'static str| {
        let service = h.service.clone();
        async move {
            service
                .search_events(
                    q,
                    ms("2026-11-01T00:00:00Z"),
                    ms("2026-12-01T00:00:00Z"),
                    "UTC",
                    100,
                )
                .await
                .unwrap()
                .into_iter()
                .map(|e| e.id)
                .collect::<Vec<_>>()
        }
    };

    assert_eq!(search("tartine LUNCH").await, vec!["lunch"]);
    assert_eq!(search("scully").await, vec!["lunch"], "a guest's name");
    assert_eq!(
        search("dana@example").await,
        vec!["lunch"],
        "a guest's address"
    );
    assert!(
        search("lunch dinner").await.is_empty(),
        "every word must match"
    );
    assert!(search("  ").await.is_empty());
    let standups = search("standup").await;
    assert_eq!(standups.len(), 5, "each Monday in November: {standups:?}");
    assert!(standups.iter().all(|id| id.starts_with("standup_")));
}

#[tokio::test]
async fn search_over_the_limit_keeps_what_is_ahead() {
    let h = harness(&["a"]).await;
    let now = now_ms();
    const DAY: i64 = 86_400_000;
    let at = |ms: i64| crate::calendar::ics::rfc3339(ms);
    for (id, days) in [("older", -3), ("old", -2), ("next", 2)] {
        let start = now + days * DAY;
        let event = timed(id, "Standup", &at(start), &at(start + 60_000));
        h.fake("a").put("a@example.com", event);
    }
    h.grant("a").await;
    let found = h
        .service
        .search_events("standup", now - 9 * DAY, now + 9 * DAY, "UTC", 2)
        .await
        .unwrap();
    let ids: Vec<_> = found.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(ids, ["old", "next"]);
}

#[tokio::test]
async fn changes_cached_before_a_later_calendar_fails_are_announced() {
    let h = harness(&["a"]).await;
    h.fake("a").add_calendar(calendar("team"));
    h.grant("a").await;
    h.events.take();
    h.fake("a").put("a@example.com", standup_series());
    h.fake("a").fail_calendar("team", || GmailError::Api {
        status: 503,
        reason: None,
        message: "Backend Error".into(),
    });
    h.service.sync_now("a").await.unwrap();
    assert_eq!(h.events.names(), vec!["calendar:updated"]);
}

#[tokio::test]
async fn person_meetings_use_exact_guests_and_apply_occurrence_overrides() {
    let h = harness(&["a", "b"]).await;
    let mut series = standup_series();
    series["attendees"] = json!([{"email": "Ada@Example.com", "responseStatus": "accepted"}]);
    h.fake("a").put("a@example.com", series.clone());
    h.fake("b").put("b@example.com", series);
    let mut changed = timed(
        "standup_20261109T140000Z",
        "Different guests",
        "2026-11-09T09:00:00-05:00",
        "2026-11-09T09:15:00-05:00",
    );
    changed["recurringEventId"] = json!("standup");
    changed["originalStartTime"] =
        json!({"dateTime":"2026-11-09T09:00:00-05:00", "timeZone":"America/New_York"});
    changed["attendees"] = json!([{"email":"notada@example.com"}]);
    h.fake("a").put("a@example.com", changed);
    let mut declined = timed(
        "declined",
        "Declined",
        "2026-11-11T09:00:00Z",
        "2026-11-11T10:00:00Z",
    );
    declined["attendees"] = json!([{"email":"ada@example.com", "responseStatus":"declined"}]);
    h.fake("a").put("a@example.com", declined);
    let mut mentioned = timed(
        "mentioned",
        "Email ada@example.com",
        "2026-11-12T09:00:00Z",
        "2026-11-12T10:00:00Z",
    );
    mentioned["description"] = json!("ada@example.com");
    h.fake("a").put("a@example.com", mentioned);
    h.grant("a").await;
    h.grant("b").await;
    let events = h
        .service
        .events_with_person(
            "a",
            "ada@example.com",
            ms("2026-11-01T00:00:00Z"),
            ms("2026-12-01T00:00:00Z"),
            "UTC",
            false,
        )
        .await
        .unwrap();
    assert_eq!(events.len(), 4);
    assert!(events
        .iter()
        .all(|e| e.account_id == "a" && e.master_id.as_deref() == Some("standup")));
    assert!(!events.iter().any(|e| e.id == "standup_20261109T140000Z"));
    let latest = h
        .service
        .events_with_person(
            "a",
            "ada@example.com",
            ms("2026-11-01T00:00:00Z"),
            ms("2026-12-01T00:00:00Z"),
            "UTC",
            true,
        )
        .await
        .unwrap();
    let ids = |list: &[CalendarEventDto]| list.iter().map(|e| e.id.clone()).collect::<Vec<_>>();
    let mut newest_first = ids(&events);
    newest_first.reverse();
    assert_eq!(ids(&latest), newest_first);

    // One read gives what the two ranges' own reads give.
    let (since, now, until) = (
        ms("2026-11-01T00:00:00Z"),
        ms("2026-11-20T00:00:00Z"),
        ms("2026-12-01T00:00:00Z"),
    );
    let with_ada = |from, to, latest| {
        h.service
            .events_with_person("a", "ada@example.com", from, to, "UTC", latest)
    };
    let ahead = with_ada(now, until, false).await.unwrap();
    let behind = with_ada(since, now, true).await.unwrap();
    assert_eq!((ahead.len(), behind.len()), (2, 2));
    let (upcoming, past) = h
        .service
        .meetings_with_person("a", "ada@example.com", (since, now, until), "UTC")
        .await
        .unwrap();
    assert_eq!((ids(&upcoming), ids(&past)), (ids(&ahead), ids(&behind)));

    // During the 21 December standup, the five before it are past and it is upcoming.
    let (now, until) = (ms("2026-12-21T14:05:00Z"), ms("2026-12-22T00:00:00Z"));
    let (upcoming, past) = h
        .service
        .meetings_with_person("a", "ada@example.com", (since, now, until), "UTC")
        .await
        .unwrap();
    let standup = |day: &str| format!("standup_2026{day}T140000Z");
    assert_eq!(ids(&upcoming), [standup("1221")]);
    assert_eq!(
        ids(&past),
        ["1214", "1207", "1130", "1123", "1116"].map(standup)
    );
}

#[tokio::test]
async fn detail_unknown_id_is_not_found() {
    let h = harness(&["a"]).await;
    h.grant("a").await;
    for id in ["nope", "nope_20261109T140000Z", "x"] {
        let err = h
            .service
            .event_detail("a", "a@example.com", id)
            .await
            .unwrap_err();
        assert_eq!(err.code(), "not_found", "{id}");
    }
    let err = h.service.event_detail("a", "gone", "x").await.unwrap_err();
    assert_eq!(err.code(), "not_found");
}

#[tokio::test]
async fn writable_save_and_refresh_after_conflict() {
    let h = harness(&["a"]).await;
    let mut ro = calendar("holidays");
    ro.access_role = "freeBusyReader".into();
    h.fake("a").add_calendar(ro);
    h.fake("a").put(
        "a@example.com",
        timed(
            "e",
            "Old",
            "2026-11-10T10:00:00-05:00",
            "2026-11-10T11:00:00-05:00",
        ),
    );
    h.grant("a").await;

    assert!(h.service.writable("a", "a@example.com").await.is_ok());
    let err = h.service.writable("a", "holidays").await.unwrap_err();
    assert_eq!(err.code(), "read_only");
    assert_eq!(err.to_string(), "You can't change events on this calendar.");

    // Google has a newer version; refresh caches it and announces it.
    let mut newer = timed(
        "e",
        "New",
        "2026-11-10T10:00:00-05:00",
        "2026-11-10T11:00:00-05:00",
    );
    newer["etag"] = json!("\"e2\"");
    h.fake("a").put("a@example.com", newer);
    h.events.take();
    h.service
        .refresh_after_conflict("a", "a@example.com", "e")
        .await;
    let d = h
        .service
        .event_detail("a", "a@example.com", "e")
        .await
        .unwrap();
    assert_eq!(d.event.summary.as_deref(), Some("New"));
    assert_eq!(h.events.names(), vec!["calendar:updated"]);

    // A cancelled event leaves the cache.
    let api = h.fake("a").event("a@example.com", "e").unwrap();
    let mut gone = api.clone();
    gone["status"] = json!("cancelled");
    let saved = h
        .service
        .save(
            "a",
            "a@example.com",
            crate::gmail::calendar::ApiEvent::try_from(gone).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(saved.id, "e");
    assert_eq!(
        h.service
            .event_detail("a", "a@example.com", "e")
            .await
            .unwrap_err()
            .code(),
        "not_found"
    );
}
