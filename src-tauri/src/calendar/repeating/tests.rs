use crate::calendar::edit::{EventEdit, TimeInput};
use crate::calendar::error::CalendarError;
use crate::calendar::fake::timed;
use crate::calendar::service::tests::{harness, ms, Harness};
use crate::calendar::service::CalendarEventDto;
use crate::calendar::writes::EditScope;
use crate::db;
use crate::db::calendar::DbEvent;
use crate::gmail::calendar::SendUpdates;
use crate::gmail::GmailError;
use chrono::{NaiveDate, TimeZone};
use chrono_tz::America::New_York;
use serde_json::{json, Value};

const CAL: &str = "a@example.com";
const RULE: &str = "RRULE:FREQ=WEEKLY;COUNT=10;BYDAY=TU";
/// The moved occurrence in week 6 (originally Tuesday 24 November, 10:00 New York).
const WEEK_6: &str = "weekly_20261124T150000Z";

/// Ten Tuesdays at 10:00 New York from 20 October 2026 (across the end of DST).
fn weekly() -> Value {
    let mut e = timed(
        "weekly",
        "Weekly",
        "2026-10-20T10:00:00-04:00",
        "2026-10-20T11:00:00-04:00",
    );
    e["recurrence"] = json!([RULE]);
    e["organizer"] = json!({"email": CAL, "self": true});
    e
}

/// Week 6, moved to 14:00.
fn moved_week_6() -> Value {
    let mut e = timed(
        WEEK_6,
        "Weekly",
        "2026-11-24T14:00:00-05:00",
        "2026-11-24T15:00:00-05:00",
    );
    e["recurringEventId"] = json!("weekly");
    e["originalStartTime"] =
        json!({"dateTime": "2026-11-24T10:00:00-05:00", "timeZone": "America/New_York"});
    e
}

async fn seeded_with(master: Value) -> Harness {
    let h = harness(&["a"]).await;
    h.fake("a").put(CAL, master);
    h.fake("a").put(CAL, moved_week_6());
    h.grant("a").await;
    h.events.take();
    h
}

async fn seeded() -> Harness {
    seeded_with(weekly()).await
}

/// Week `n`'s occurrence start (10:00 New York).
fn start_of(n: u64) -> i64 {
    let day = NaiveDate::from_ymd_opt(2026, 10, 20).unwrap() + chrono::Days::new(7 * (n - 1));
    New_York
        .from_local_datetime(&day.and_hms_opt(10, 0, 0).unwrap())
        .single()
        .unwrap()
        .timestamp_millis()
}

/// Week `n`'s instance id.
fn occ(n: u64) -> String {
    let utc = chrono::Utc.timestamp_millis_opt(start_of(n)).unwrap();
    format!("weekly_{}", utc.format("%Y%m%dT%H%M%SZ"))
}

fn at(ms: i64) -> TimeInput {
    TimeInput {
        ms: Some(ms),
        date: None,
        time_zone: None,
    }
}

fn day(d: &str) -> TimeInput {
    TimeInput {
        ms: None,
        date: Some(d.into()),
        time_zone: None,
    }
}

fn times(start: TimeInput, end: TimeInput) -> EventEdit {
    EventEdit {
        start: Some(start),
        end: Some(end),
        ..Default::default()
    }
}

fn summary(s: &str) -> EventEdit {
    EventEdit {
        summary: Some(s.into()),
        ..Default::default()
    }
}

async fn update(
    h: &Harness,
    id: &str,
    scope: EditScope,
    edit: EventEdit,
) -> Result<crate::calendar::writes::EventRef, CalendarError> {
    h.service
        .update_event("a", CAL, id, scope, edit, SendUpdates::None)
        .await
}

async fn delete(h: &Harness, id: &str, scope: EditScope) -> Result<(), CalendarError> {
    h.service
        .delete_event("a", CAL, id, scope, SendUpdates::None)
        .await
}

async fn cached(h: &Harness, id: &str) -> Option<DbEvent> {
    db::calendar::event(&h.service.db, "a", CAL, id)
        .await
        .unwrap()
}

/// Everything shown from 19 October to the end of the year.
async fn shown(h: &Harness) -> Vec<CalendarEventDto> {
    h.service
        .events(
            ms("2026-10-19T00:00:00Z"),
            ms("2027-01-01T00:00:00Z"),
            "America/New_York",
        )
        .await
        .unwrap()
}

/// "Tue 03 Nov 10:00 Weekly", in New York; all-day events by their date.
fn line(e: &CalendarEventDto) -> String {
    let when = match (e.start.ms, &e.start.date) {
        (Some(ms), _) => New_York
            .timestamp_millis_opt(ms)
            .unwrap()
            .format("%a %d %b %H:%M")
            .to_string(),
        (None, Some(d)) => NaiveDate::parse_from_str(d, "%Y-%m-%d")
            .unwrap()
            .format("%a %d %b all-day")
            .to_string(),
        _ => "?".into(),
    };
    format!("{when} {}", e.summary.as_deref().unwrap_or_default())
}

async fn lines(h: &Harness) -> Vec<String> {
    shown(h).await.iter().map(line).collect()
}

fn rows_sql() -> &'static str {
    "SELECT id, etag, raw FROM events ORDER BY id"
}

async fn rows(h: &Harness) -> Vec<(String, String, String)> {
    sqlx::query_as(rows_sql())
        .fetch_all(&h.service.db)
        .await
        .unwrap()
}

fn api_500() -> GmailError {
    GmailError::Api {
        status: 500,
        reason: Some("backendError".into()),
        message: "Backend Error".into(),
    }
}

#[tokio::test]
async fn this_edit_patches_instance_only() {
    let h = seeded().await;
    let r = update(&h, &occ(3), EditScope::This, summary("Moved"))
        .await
        .unwrap();
    assert_eq!(r.id, occ(3));
    let writes = h.fake("a").writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].method, "patch");
    assert_eq!(writes[0].event_id.as_deref(), Some(occ(3).as_str()));
    assert_eq!(
        writes[0].if_match, None,
        "an unstored occurrence has no etag"
    );
    assert_eq!(writes[0].body, json!({"summary": "Moved"}));
    assert_eq!(
        h.fake("a").event(CAL, "weekly").unwrap()["summary"],
        "Weekly"
    );

    let shown = lines(&h).await;
    assert_eq!(shown.len(), 10);
    assert_eq!(shown[2], "Tue 03 Nov 10:00 Moved");
    assert_eq!(shown.iter().filter(|l| l.ends_with("Moved")).count(), 1);
    assert_eq!(h.events.names(), vec!["calendar:updated"]);
}

#[tokio::test]
async fn this_edit_of_a_changed_occurrence_sends_its_etag() {
    let h = seeded().await;
    update(&h, WEEK_6, EditScope::This, summary("Late"))
        .await
        .unwrap();
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(w.event_id.as_deref(), Some(WEEK_6));
    assert_eq!(
        w.if_match.as_deref(),
        Some(format!("\"{WEEK_6}\"").as_str())
    );
    assert!(lines(&h)
        .await
        .contains(&"Tue 24 Nov 14:00 Late".to_owned()));
}

#[tokio::test]
async fn this_scope_refuses_a_repeat_change() {
    let h = seeded().await;
    let edit = EventEdit {
        recurrence: Some(vec!["RRULE:FREQ=DAILY".into()]),
        ..Default::default()
    };
    let err = update(&h, &occ(3), EditScope::This, edit)
        .await
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    assert_eq!(
        err.to_string(),
        "Repeat can only change for the whole series."
    );
    assert!(h.fake("a").writes().is_empty());
}

#[tokio::test]
async fn this_delete_hides_one_occurrence() {
    let h = seeded().await;
    delete(&h, &occ(3), EditScope::This).await.unwrap();
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(w.method, "delete");
    assert_eq!(w.event_id.as_deref(), Some(occ(3).as_str()));
    assert_eq!(w.if_match, None);
    let row = cached(&h, &occ(3)).await.unwrap();
    assert_eq!(row.status, "cancelled");
    assert_eq!(row.recurring_event_id.as_deref(), Some("weekly"));
    assert_eq!(row.original_start_ms, Some(start_of(3)));

    let shown = lines(&h).await;
    assert_eq!(shown.len(), 9);
    assert!(!shown.iter().any(|l| l.contains("03 Nov")));
    assert_eq!(h.events.names(), vec!["calendar:updated"]);
}

#[tokio::test]
async fn this_delete_of_a_changed_occurrence_sends_its_etag() {
    let h = seeded().await;
    delete(&h, WEEK_6, EditScope::This).await.unwrap();
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(
        w.if_match.as_deref(),
        Some(format!("\"{WEEK_6}\"").as_str())
    );
    let shown = lines(&h).await;
    assert_eq!(shown.len(), 9);
    assert!(!shown.iter().any(|l| l.contains("24 Nov")));
}

#[tokio::test]
async fn all_edit_new_time_shifts_master() {
    let h = seeded().await;
    // Week 3 dragged from 10:00 to 11:00, and made 90 minutes long.
    let edit = times(
        at(ms("2026-11-03T16:00:00Z")),
        at(ms("2026-11-03T17:30:00Z")),
    );
    let r = update(&h, &occ(3), EditScope::All, edit).await.unwrap();
    assert_eq!(r.id, "weekly");
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(w.method, "patch");
    assert_eq!(w.event_id.as_deref(), Some("weekly"));
    assert_eq!(w.if_match.as_deref(), Some("\"weekly\""));
    assert_eq!(w.body["start"]["dateTime"], "2026-10-20T11:00:00-04:00");
    assert_eq!(w.body["end"]["dateTime"], "2026-10-20T12:30:00-04:00");
    assert_eq!(w.body["recurrence"], json!([RULE]));

    let series: Vec<CalendarEventDto> = shown(&h)
        .await
        .into_iter()
        .filter(|e| e.id != WEEK_6)
        .collect();
    assert_eq!(series.len(), 10);
    for e in &series {
        let l = line(e);
        assert!(l.starts_with("Tue") && l.contains(" 11:00 "), "{l}");
        assert_eq!(e.end.ms.unwrap() - e.start.ms.unwrap(), 90 * 60_000);
    }
}

#[tokio::test]
async fn all_edit_new_day_shifts_byday() {
    let h = seeded().await;
    let edit = times(
        at(ms("2026-11-04T15:00:00Z")),
        at(ms("2026-11-04T16:00:00Z")),
    );
    update(&h, &occ(3), EditScope::All, edit).await.unwrap();
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(w.body["start"]["dateTime"], "2026-10-21T10:00:00-04:00");
    assert_eq!(
        w.body["recurrence"],
        json!(["RRULE:FREQ=WEEKLY;COUNT=10;BYDAY=WE"])
    );
    let google = h.fake("a").event(CAL, "weekly").unwrap();
    assert_eq!(google["recurrence"], w.body["recurrence"]);

    let series: Vec<String> = shown(&h)
        .await
        .iter()
        .filter(|e| e.id != WEEK_6)
        .map(line)
        .collect();
    assert_eq!(series.len(), 10);
    assert!(
        series
            .iter()
            .all(|l| l.starts_with("Wed") && l.contains(" 10:00 ")),
        "{series:?}"
    );
}

#[tokio::test]
async fn all_edit_switches_kind_when_the_rule_has_no_dates() {
    let h = seeded().await;
    // Week 3 made all-day: the series becomes all-day from its first date.
    update(
        &h,
        &occ(3),
        EditScope::All,
        times(day("2026-11-03"), day("2026-11-04")),
    )
    .await
    .unwrap();
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(w.event_id.as_deref(), Some("weekly"));
    assert_eq!(w.body["start"]["date"], "2026-10-20");
    assert_eq!(w.body["end"]["date"], "2026-10-21");
    assert!(w.body.get("recurrence").is_none(), "the rule is kept as is");
    let master = cached(&h, "weekly").await.unwrap();
    assert!(master.is_all_day());
    let all_day: Vec<String> = shown(&h)
        .await
        .iter()
        .filter(|e| e.all_day)
        .map(line)
        .collect();
    assert_eq!(all_day.len(), 10);
    assert!(all_day.iter().all(|l| l.starts_with("Tue")), "{all_day:?}");

    // And back: week 3 at 09:00 puts the series' first date at 09:00.
    update(
        &h,
        "weekly_20261103",
        EditScope::All,
        times(
            at(ms("2026-11-03T14:00:00Z")),
            at(ms("2026-11-03T15:00:00Z")),
        ),
    )
    .await
    .unwrap();
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(w.body["start"]["dateTime"], "2026-10-20T09:00:00-04:00");
    assert_eq!(w.body["end"]["dateTime"], "2026-10-20T10:00:00-04:00");
    assert!(w.body.get("recurrence").is_none());
    assert!(!cached(&h, "weekly").await.unwrap().is_all_day());
}

#[tokio::test]
async fn all_edit_refuses_kind_switch_when_the_rule_has_dates() {
    let mut master = weekly();
    master["recurrence"] = json!([RULE, "EXDATE;TZID=America/New_York:20261201T100000"]);
    let h = seeded_with(master).await;
    let to_all_day = || times(day("2026-11-03"), day("2026-11-04"));
    let err = update(&h, &occ(3), EditScope::All, to_all_day())
        .await
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    assert_eq!(
        err.to_string(),
        "Change this series to all-day or timed from the editor's Repeat setting."
    );

    // Without dates in the rule, a switch that also moves the day is refused too.
    let h2 = seeded().await;
    let err = update(
        &h2,
        &occ(3),
        EditScope::All,
        times(day("2026-11-04"), day("2026-11-05")),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    assert!(h.fake("a").writes().is_empty());
    assert!(h2.fake("a").writes().is_empty());
}

#[tokio::test]
async fn following_edit_on_count_series() {
    let mut master = weekly();
    master["hangoutLink"] = json!("https://meet.google.com/abc");
    master["conferenceData"] = json!({
        "conferenceId": "abc",
        "conferenceSolution": {"key": {"type": "hangoutsMeet"}},
        "entryPoints": [{"entryPointType": "video", "uri": "https://meet.google.com/abc"}],
        "createRequest": {"requestId": "r1", "status": {"statusCode": "success"}}
    });
    let h = seeded_with(master).await;
    let r = update(&h, &occ(4), EditScope::Following, summary("Renamed"))
        .await
        .unwrap();
    let writes = h.fake("a").writes();
    assert_eq!(writes.len(), 2, "{writes:?}");

    let insert = &writes[0];
    assert_eq!(insert.method, "insert");
    assert_eq!(insert.send_updates, Some(SendUpdates::None));
    assert_eq!(insert.body["id"], r.id.as_str());
    assert_eq!(r.id.len(), 32);
    assert_eq!(insert.body["summary"], "Renamed");
    assert_eq!(
        insert.body["recurrence"],
        json!(["RRULE:FREQ=WEEKLY;COUNT=7;BYDAY=TU"])
    );
    assert_eq!(
        insert.body["start"]["dateTime"],
        "2026-11-10T10:00:00-05:00"
    );
    assert_eq!(insert.body["end"]["dateTime"], "2026-11-10T11:00:00-05:00");
    for key in [
        "iCalUID",
        "etag",
        "organizer",
        "hangoutLink",
        "recurringEventId",
    ] {
        assert!(insert.body.get(key).is_none(), "{key} should be stripped");
    }
    assert_eq!(insert.body["conferenceData"]["conferenceId"], "abc");
    assert!(insert.body["conferenceData"].get("createRequest").is_none());
    assert!(insert.conference);

    let truncate = &writes[1];
    assert_eq!(truncate.method, "patch");
    assert_eq!(truncate.event_id.as_deref(), Some("weekly"));
    assert_eq!(truncate.if_match.as_deref(), Some("\"weekly\""));
    let old = json!({"recurrence": ["RRULE:FREQ=WEEKLY;UNTIL=20261110T145959Z;BYDAY=TU"]});
    assert_eq!(truncate.body, old);
    assert_eq!(
        h.fake("a").event(CAL, "weekly").unwrap()["recurrence"],
        old["recurrence"]
    );

    assert!(
        cached(&h, WEEK_6).await.is_none(),
        "dropped with the old tail"
    );
    let shown = lines(&h).await;
    assert_eq!(shown.len(), 10, "{shown:?}");
    assert!(shown[..3].iter().all(|l| l.ends_with(" 10:00 Weekly")));
    assert!(shown[3..].iter().all(|l| l.ends_with(" 10:00 Renamed")));
    assert_eq!(shown[3], "Tue 10 Nov 10:00 Renamed");
    assert_eq!(shown[9], "Tue 22 Dec 10:00 Renamed");
    assert_eq!(h.events.names(), vec!["calendar:updated"]);
}

/// `ms` as "Tue 03 Nov 10:00" in Tokyo.
fn tokyo(ms: i64) -> String {
    chrono_tz::Asia::Tokyo
        .timestamp_millis_opt(ms)
        .unwrap()
        .format("%a %d %b %H:%M")
        .to_string()
}

fn in_tokyo(ms: i64) -> TimeInput {
    TimeInput {
        time_zone: Some("Asia/Tokyo".into()),
        ..at(ms)
    }
}

/// Tuesday 10:00 in Tokyo is Monday evening in New York: the days follow the new zone.
#[tokio::test]
async fn all_edit_new_zone_keeps_days_in_the_new_zone() {
    let mut master = weekly();
    master["recurrence"] = json!([RULE, "EXDATE;TZID=America/New_York:20261201T100000"]);
    let h = seeded_with(master).await;
    let edit = times(
        in_tokyo(ms("2026-11-03T01:00:00Z")),
        in_tokyo(ms("2026-11-03T02:00:00Z")),
    );
    update(&h, &occ(3), EditScope::All, edit).await.unwrap();
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(w.body["start"]["dateTime"], "2026-10-20T10:00:00+09:00");
    assert_eq!(w.body["start"]["timeZone"], "Asia/Tokyo");
    assert_eq!(
        w.body["recurrence"],
        json!([RULE, "EXDATE;TZID=America/New_York:20261130T200000"])
    );

    let series: Vec<String> = shown(&h)
        .await
        .iter()
        .filter(|e| e.id != WEEK_6)
        .map(|e| tokyo(e.start.ms.unwrap()))
        .collect();
    assert_eq!(series.len(), 9, "{series:?}");
    assert!(
        series
            .iter()
            .all(|l| l.starts_with("Tue") && l.ends_with(" 10:00")),
        "{series:?}"
    );
    assert!(!series.iter().any(|l| l.contains("01 Dec")), "{series:?}");
}

#[tokio::test]
async fn following_edit_new_zone_keeps_days_in_the_new_zone() {
    let mut master = weekly();
    master["recurrence"] = json!([RULE, "EXDATE;TZID=America/New_York:20261201T100000"]);
    let h = seeded_with(master).await;
    let edit = times(
        in_tokyo(ms("2026-11-10T01:00:00Z")),
        in_tokyo(ms("2026-11-10T02:00:00Z")),
    );
    update(&h, &occ(4), EditScope::Following, edit)
        .await
        .unwrap();
    let insert = &h.fake("a").writes()[0];
    assert_eq!(
        insert.body["start"]["dateTime"],
        "2026-11-10T10:00:00+09:00"
    );
    assert_eq!(
        insert.body["recurrence"],
        json!([
            "RRULE:FREQ=WEEKLY;COUNT=7;BYDAY=TU",
            "EXDATE;TZID=America/New_York:20261130T200000"
        ])
    );
    let shown = shown(&h).await;
    assert_eq!(
        shown.len(),
        9,
        "{:?}",
        shown.iter().map(line).collect::<Vec<_>>()
    );
    assert!(shown[..3]
        .iter()
        .all(|e| line(e).contains("Tue") && line(e).contains(" 10:00 ")));
    let later: Vec<String> = shown[3..]
        .iter()
        .map(|e| tokyo(e.start.ms.unwrap()))
        .collect();
    assert!(
        later
            .iter()
            .all(|l| l.starts_with("Tue") && l.ends_with(" 10:00")),
        "{later:?}"
    );
    assert!(!later.iter().any(|l| l.contains("01 Dec")), "{later:?}");
}

#[tokio::test]
async fn following_edit_moving_the_time_moves_the_new_series_exceptions() {
    let mut master = weekly();
    master["recurrence"] = json!([RULE, "EXDATE;TZID=America/New_York:20261201T100000"]);
    let h = seeded_with(master).await;
    let edit = times(
        at(ms("2026-11-10T16:00:00Z")),
        at(ms("2026-11-10T17:00:00Z")),
    );
    update(&h, &occ(4), EditScope::Following, edit)
        .await
        .unwrap();
    let insert = &h.fake("a").writes()[0];
    assert_eq!(
        insert.body["start"]["dateTime"],
        "2026-11-10T11:00:00-05:00"
    );
    assert_eq!(
        insert.body["recurrence"],
        json!([
            "RRULE:FREQ=WEEKLY;COUNT=7;BYDAY=TU",
            "EXDATE;TZID=America/New_York:20261201T110000"
        ])
    );
    let shown = lines(&h).await;
    assert_eq!(shown.len(), 9, "{shown:?}");
    assert!(shown[..3].iter().all(|l| l.contains(" 10:00 ")));
    assert!(shown[3..].iter().all(|l| l.contains(" 11:00 ")));
    assert!(!shown.iter().any(|l| l.contains("01 Dec")));
}

#[tokio::test]
async fn following_split_rolls_back_new_series_when_truncate_fails() {
    let h = seeded().await;
    let before = rows(&h).await;
    h.fake("a").fail_write(1, api_500);
    let err = update(&h, &occ(4), EditScope::Following, summary("Renamed"))
        .await
        .unwrap_err();
    assert_eq!(err.code(), "api");
    let writes = h.fake("a").writes();
    let methods = methods(&writes);
    assert_eq!(methods, vec!["insert", "patch", "delete"]);
    let new_id = writes[0].body["id"].as_str().unwrap();
    assert_eq!(writes[2].event_id.as_deref(), Some(new_id));
    assert_split_undone(&h, new_id);
    assert_eq!(rows(&h).await, before, "the cache is unchanged");
    assert!(h.events.names().is_empty());
}

#[tokio::test]
async fn following_edit_of_a_changed_occurrence_keeps_its_changes() {
    let h = harness(&["a"]).await;
    h.fake("a").put(CAL, weekly());
    // Week 6 renamed and moved from 10:00 to 12:00.
    let mut late = moved_week_6();
    late["summary"] = json!("Weekly (late)");
    late["start"] =
        json!({"dateTime": "2026-11-24T12:00:00-05:00", "timeZone": "America/New_York"});
    late["end"] = json!({"dateTime": "2026-11-24T13:00:00-05:00", "timeZone": "America/New_York"});
    h.fake("a").put(CAL, late);
    h.grant("a").await;

    let edit = EventEdit {
        location: Some("Room 2".into()),
        ..Default::default()
    };
    update(&h, WEEK_6, EditScope::Following, edit)
        .await
        .unwrap();
    let insert = &h.fake("a").writes()[0];
    assert_eq!(insert.method, "insert");
    assert_eq!(insert.body["summary"], "Weekly (late)");
    assert_eq!(insert.body["location"], "Room 2");
    assert_eq!(
        insert.body["start"]["dateTime"],
        "2026-11-24T12:00:00-05:00"
    );
    assert_eq!(insert.body["end"]["dateTime"], "2026-11-24T13:00:00-05:00");
    assert_eq!(
        insert.body["recurrence"],
        json!(["RRULE:FREQ=WEEKLY;COUNT=5;BYDAY=TU"])
    );
    for key in ["recurringEventId", "originalStartTime"] {
        assert!(insert.body.get(key).is_none(), "{key} should be stripped");
    }

    let shown = lines(&h).await;
    assert_eq!(shown.len(), 10, "{shown:?}");
    assert!(shown[..5].iter().all(|l| l.ends_with(" 10:00 Weekly")));
    assert!(
        shown[5..]
            .iter()
            .all(|l| l.ends_with(" 12:00 Weekly (late)")),
        "{shown:?}"
    );
}

/// `weekly` with a guest besides its organizer.
fn weekly_with_guest() -> Value {
    let mut e = weekly();
    e["attendees"] = json!([
        {"email": CAL, "organizer": true, "self": true, "responseStatus": "accepted"},
        {"email": "b@example.com", "responseStatus": "accepted"}
    ]);
    e
}

async fn update_telling_guests(
    h: &Harness,
    id: &str,
    edit: EventEdit,
) -> Result<crate::calendar::writes::EventRef, CalendarError> {
    h.service
        .update_event("a", CAL, id, EditScope::Following, edit, SendUpdates::All)
        .await
}

#[tokio::test]
async fn following_split_invites_guests_only_after_the_cut() {
    let h = seeded_with(weekly_with_guest()).await;
    let r = update_telling_guests(&h, &occ(4), summary("Renamed"))
        .await
        .unwrap();
    let writes = h.fake("a").writes();
    let methods = methods(&writes);
    assert_eq!(methods, vec!["insert", "patch", "patch"]);
    assert_eq!(writes[0].send_updates, Some(SendUpdates::None));
    assert!(writes[0].body.get("attendees").is_none(), "no guests yet");
    assert_eq!(writes[1].event_id.as_deref(), Some("weekly"));
    assert_eq!(writes[1].send_updates, Some(SendUpdates::All));
    assert_eq!(writes[2].event_id.as_deref(), Some(r.id.as_str()));
    assert_eq!(writes[2].send_updates, Some(SendUpdates::All));
    assert_eq!(
        writes[2].body,
        json!({"attendees": weekly_with_guest()["attendees"]})
    );
    let google = h.fake("a").event(CAL, &r.id).unwrap();
    assert_eq!(google["attendees"], weekly_with_guest()["attendees"]);
    assert_eq!(google["summary"], "Renamed");
}

#[tokio::test]
async fn following_split_rollback_tells_no_guest() {
    let h = seeded_with(weekly_with_guest()).await;
    let before = rows(&h).await;
    h.fake("a").fail_write(1, || GmailError::Api {
        status: 412,
        reason: Some("conditionNotMet".into()),
        message: "Precondition Failed".into(),
    });
    let err = update_telling_guests(&h, &occ(4), summary("Renamed"))
        .await
        .unwrap_err();
    assert!(matches!(err, CalendarError::Conflict), "{err:?}");
    let writes = h.fake("a").writes();
    let methods = methods(&writes);
    assert_eq!(methods, vec!["insert", "patch", "delete"]);
    let new_id = writes[0].body["id"].as_str().unwrap();
    for w in writes
        .iter()
        .filter(|w| w.event_id.as_deref() != Some("weekly"))
    {
        assert_eq!(w.send_updates, Some(SendUpdates::None), "{w:?}");
    }
    assert!(writes[0].body.get("attendees").is_none());
    assert_eq!(
        h.fake("a").event(CAL, new_id).unwrap()["status"],
        "cancelled"
    );
    assert_eq!(rows(&h).await, before, "the cache is unchanged");
}

#[tokio::test]
async fn following_split_reports_guests_it_could_not_invite() {
    let h = seeded_with(weekly_with_guest()).await;
    h.fake("a").fail_write(2, api_500);
    let err = update_telling_guests(&h, &occ(4), summary("Renamed"))
        .await
        .unwrap_err();
    assert_eq!(err.code(), "incomplete");
    let shown = lines(&h).await;
    assert_eq!(shown.len(), 10, "both halves are shown: {shown:?}");
    assert!(shown[3..].iter().all(|l| l.ends_with("Renamed")));
}

#[tokio::test]
async fn following_from_an_extra_date_is_refused_but_can_be_deleted() {
    // The rule's Tuesdays would move to the extra date's Wednesday noon.
    let extra = "weekly_20261111T170000Z";
    let mut master = weekly();
    master["recurrence"] = json!([RULE, "RDATE;TZID=America/New_York:20261111T120000"]);
    let h = seeded_with(master).await;
    let before = lines(&h).await;
    let err = update(&h, extra, EditScope::Following, summary("Renamed"))
        .await
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    assert!(h.fake("a").writes().is_empty());

    delete(&h, extra, EditScope::Following).await.unwrap();
    assert_eq!(lines(&h).await, before[..4]);
}

#[tokio::test]
async fn following_split_reports_incomplete_when_rollback_fails() {
    let h = seeded().await;
    h.fake("a").fail_write(1, api_500);
    h.fake("a").fail_write(2, api_500);
    let err = update(&h, &occ(4), EditScope::Following, summary("Renamed"))
        .await
        .unwrap_err();
    assert_eq!(err.code(), "incomplete");
    assert_eq!(
        err.to_string(),
        "The change was saved as a new series, but the old one couldn't be shortened, so \
             some occurrences show twice. Delete the extra ones."
    );
    let new_id = h.fake("a").writes()[0].body["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        h.fake("a").event(CAL, &new_id).unwrap()["status"],
        "confirmed"
    );
    assert!(
        cached(&h, &new_id).await.is_some(),
        "what Google has is shown"
    );
}

#[tokio::test]
async fn following_split_keeps_both_halves_when_the_truncate_reply_is_lost() {
    let h = seeded().await;
    h.fake("a").lose_reply(1);
    update(&h, &occ(4), EditScope::Following, summary("Renamed"))
        .await
        .unwrap();
    let methods: Vec<&str> = h.fake("a").writes().iter().map(|w| w.method).collect();
    assert_eq!(methods, vec!["insert", "patch"], "nothing rolled back");
    let shown = lines(&h).await;
    assert_eq!(shown.len(), 10, "{shown:?}");
    assert!(shown[3..].iter().all(|l| l.ends_with("Renamed")));
}

/// Splits the series at its fourth occurrence while Google can't be read: the edit ends
/// unconfirmed. Returns the writes it made.
async fn unconfirmed_split(h: &Harness) -> Vec<crate::calendar::fake::FakeWrite> {
    h.fake("a").fail_reads(Some(offline));
    let err = update(h, &occ(4), EditScope::Following, summary("Renamed"))
        .await
        .unwrap_err();
    assert!(matches!(err, CalendarError::Unconfirmed), "{err:?}");
    h.fake("a").writes()
}

/// The Calendar API calls a write made, in order.
fn methods(writes: &[crate::calendar::fake::FakeWrite]) -> Vec<&'static str> {
    writes.iter().map(|w| w.method).collect()
}

/// The new series was taken back and the old one repeats as it did.
fn assert_split_undone(h: &Harness, new_id: &str) {
    assert_eq!(
        h.fake("a").event(CAL, new_id).unwrap()["status"],
        "cancelled"
    );
    assert_eq!(
        h.fake("a").event(CAL, "weekly").unwrap()["recurrence"],
        json!([RULE])
    );
}

fn offline() -> GmailError {
    GmailError::Offline("down".into())
}

#[tokio::test]
async fn following_split_keeps_the_new_series_when_the_cut_fails_ambiguously() {
    let h = seeded().await;
    // The cut lands but answers 503, and Google can't be asked what it has.
    h.fake("a").fail_after_apply(1, || GmailError::Api {
        status: 503,
        reason: Some("backendError".into()),
        message: "Service Unavailable".into(),
    });
    let writes = unconfirmed_split(&h).await;
    let methods = methods(&writes);
    assert_eq!(
        methods,
        vec!["insert", "patch"],
        "the new series isn't undone"
    );
    let new_id = writes[0].body["id"].as_str().unwrap();
    assert_eq!(
        h.fake("a").event(CAL, new_id).unwrap()["status"],
        "confirmed"
    );
    assert!(h.service.is_forced("a"));

    h.fake("a").fail_reads(None);
    h.service.tick(crate::sync::engine::now_ms()).await;
    let series: Vec<String> = shown(&h)
        .await
        .iter()
        .filter(|e| e.id != WEEK_6)
        .map(line)
        .collect();
    assert_eq!(series.len(), 10, "{series:?}");
    assert!(series[..3].iter().all(|l| l.ends_with("Weekly")));
    assert!(series[3..].iter().all(|l| l.ends_with("Renamed")));
}

#[tokio::test]
async fn following_split_removes_a_new_series_it_cannot_confirm() {
    let h = seeded().await;
    let before = rows(&h).await;
    // The insert lands but its reply is lost, and Google can't be asked about it.
    h.fake("a").lose_reply(0);
    let writes = unconfirmed_split(&h).await;
    let methods = methods(&writes);
    assert_eq!(methods, vec!["insert", "delete"]);
    let new_id = writes[0].body["id"].as_str().unwrap();
    assert_eq!(writes[1].event_id.as_deref(), Some(new_id));
    assert_eq!(writes[1].if_match, None);
    assert_split_undone(&h, new_id);
    assert_eq!(rows(&h).await, before);
    assert!(h.service.is_forced("a"));
}

#[tokio::test]
async fn following_delete_truncates_and_drops_later_overrides() {
    let h = seeded().await;
    delete(&h, &occ(4), EditScope::Following).await.unwrap();
    let writes = h.fake("a").writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].method, "patch");
    assert_eq!(writes[0].event_id.as_deref(), Some("weekly"));
    assert_eq!(writes[0].if_match.as_deref(), Some("\"weekly\""));
    assert_eq!(
        writes[0].body,
        json!({"recurrence": ["RRULE:FREQ=WEEKLY;UNTIL=20261110T145959Z;BYDAY=TU"]})
    );
    assert!(cached(&h, WEEK_6).await.is_none());
    let shown = lines(&h).await;
    assert_eq!(
        shown,
        vec![
            "Tue 20 Oct 10:00 Weekly",
            "Tue 27 Oct 10:00 Weekly",
            "Tue 03 Nov 10:00 Weekly",
        ]
    );
}

#[tokio::test]
async fn following_at_first_occurrence_acts_on_all() {
    let h = seeded().await;
    update(&h, &occ(1), EditScope::Following, summary("Renamed"))
        .await
        .unwrap();
    let writes = h.fake("a").writes();
    assert_eq!(writes.len(), 1, "no new series");
    assert_eq!(writes[0].method, "patch");
    assert_eq!(writes[0].event_id.as_deref(), Some("weekly"));
    assert_eq!(writes[0].if_match.as_deref(), Some("\"weekly\""));
    assert_eq!(writes[0].body, json!({"summary": "Renamed"}));

    delete(&h, &occ(1), EditScope::Following).await.unwrap();
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(w.method, "delete");
    assert_eq!(w.event_id.as_deref(), Some("weekly"));
    assert!(w.if_match.is_some());
    assert!(cached(&h, "weekly").await.is_none());
    assert!(cached(&h, WEEK_6).await.is_none());
    assert!(shown(&h).await.is_empty());
}

#[tokio::test]
async fn all_delete_removes_the_series() {
    let h = seeded().await;
    delete(&h, &occ(3), EditScope::All).await.unwrap();
    let w = h.fake("a").writes().pop().unwrap();
    assert_eq!(w.method, "delete");
    assert_eq!(w.event_id.as_deref(), Some("weekly"));
    assert_eq!(w.if_match.as_deref(), Some("\"weekly\""));
    assert!(shown(&h).await.is_empty());
}

#[tokio::test]
async fn guest_cannot_change_the_series() {
    let mut master = weekly();
    master["organizer"] = json!({"email": "boss@example.com"});
    let h = seeded_with(master).await;
    for scope in [EditScope::This, EditScope::Following, EditScope::All] {
        let err = update(&h, &occ(4), scope, summary("Mine"))
            .await
            .unwrap_err();
        assert_eq!(err.code(), "read_only", "{scope:?}");
    }
    assert!(h.fake("a").writes().is_empty());
}
