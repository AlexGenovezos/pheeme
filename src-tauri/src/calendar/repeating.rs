//! Changing repeating events three ways, as calendar.google.com does: one occurrence ("this
//! event"), an occurrence and every later one ("this and following", which splits the
//! series in two), or the whole series ("all events"). A mangled series (occurrences lost
//! or shown twice) is worse than a refused change, so anything that can't be done exactly is
//! refused before Google is called.

use super::edit::{self, EventEdit, OriginalStart, TimeInput};
use super::error::CalendarError;
use super::recurrence;
use super::series::{self, Split};
use super::service::{unstored_occurrence, CalendarService};
use super::writes::{can_edit, new_id, raw, zone_of, EditScope, EventRef, Target, NOT_COPIED};
use crate::db;
use crate::db::calendar::{DbCalendar, DbEvent};
use crate::gmail::calendar::{ApiEvent, SendUpdates, WriteOptions};
use crate::gmail::GmailError;
use chrono::{NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use serde_json::{json, Value};

const THIS_KEEPS_REPEAT: &str = "Repeat can only change for the whole series.";
const KIND_SWITCH: &str =
    "Change this series to all-day or timed from the editor's Repeat setting.";
const SPLIT_INCOMPLETE: &str = "The change was saved as a new series, but the old one couldn't \
     be shortened, so some occurrences show twice. Delete the extra ones.";
const NO_SERIES: &str =
    "Pheeme doesn't have the rest of this series, so only this event can change.";
const EXTRA_DATE: &str = "This is an extra date; change only this event or all events.";
const UNREADABLE_TIMES: &str = "Pheeme couldn't read this series' times.";
const NO_SUCH_TIME: &str =
    "That time doesn't exist on the series' first day, because the clocks change then.";
const ORGANIZER_ONLY: &str = "Only the organizer can change this event.";
const GUESTS_NOT_INVITED: &str = "The change was saved, but its guests couldn't be invited \
     to the new series. Open the event and add them again.";
const SPLIT_UNKNOWN: &str = "Pheeme couldn't tell whether the new part of this series was \
     saved, so some occurrences may show twice. Check this series on calendar.google.com.";

/// A write error after which the write may still have landed: a lost reply, or a server
/// error (writes with an etag aren't retried).
pub(super) fn ambiguous(e: &GmailError) -> bool {
    matches!(e, GmailError::Network(_))
        || matches!(e, GmailError::Api { status, .. } if *status >= 500)
}

/// Whether Google's answer to a read says the event is gone.
fn is_gone(read: &Result<ApiEvent, GmailError>) -> bool {
    match read {
        Ok(e) => e.status.as_deref() == Some("cancelled"),
        Err(e) => e.is_not_found() || e.is_gone(),
    }
}

fn invalid(message: &str) -> CalendarError {
    CalendarError::Invalid(message.to_owned())
}

/// What a write addresses once a series is involved.
pub(super) enum Resolved {
    /// An event that neither repeats nor belongs to a series.
    Single(Box<DbEvent>),
    Series(Box<InSeries>),
}

/// One occurrence of a series: the series (when cached), the occurrence's original start,
/// and its own row when it was changed before.
pub(super) struct InSeries {
    pub(super) master: Option<DbEvent>,
    pub(super) at: OriginalStart,
    pub(super) row: Option<DbEvent>,
}

impl InSeries {
    /// The occurrence's id at Google: its row's, or the instance id.
    fn id(&self) -> String {
        match (&self.row, &self.master) {
            (Some(r), _) => r.id.clone(),
            (None, Some(m)) => edit::instance_id(&m.id, &self.at),
            (None, None) => String::new(),
        }
    }

    fn zone<'a>(&'a self, calendar: &'a DbCalendar) -> &'a str {
        self.master
            .iter()
            .chain(&self.row)
            .find_map(|e| e.time_zone.as_deref())
            .unwrap_or_else(|| zone_of(calendar))
    }
}

/// A series' first start, as an instance id would name it.
fn first_start(e: &DbEvent) -> Result<OriginalStart, CalendarError> {
    match (&e.start_date, e.start_ms) {
        (Some(d), _) => NaiveDate::parse_from_str(d, "%Y-%m-%d")
            .map(OriginalStart::Date)
            .map_err(|_| invalid(UNREADABLE_TIMES)),
        (None, Some(ms)) => Ok(OriginalStart::Ms(ms)),
        _ => Err(invalid(UNREADABLE_TIMES)),
    }
}

fn is_first(master: &DbEvent, at: &OriginalStart) -> bool {
    first_start(master).is_ok_and(|f| f == *at)
}

/// A changed occurrence's original start.
pub(super) fn original_start(e: &DbEvent) -> Option<OriginalStart> {
    match (&e.original_start_date, e.original_start_ms) {
        (Some(d), _) => NaiveDate::parse_from_str(d, "%Y-%m-%d")
            .ok()
            .map(OriginalStart::Date),
        (None, Some(ms)) => Some(OriginalStart::Ms(ms)),
        _ => None,
    }
}

/// `originalStartTime` as Google writes it.
pub(super) fn original_start_json(at: &OriginalStart, zone: &str) -> Value {
    match at {
        OriginalStart::Date(d) => json!({ "date": d.format("%Y-%m-%d").to_string() }),
        OriginalStart::Ms(ms) => {
            let utc = Utc.timestamp_millis_opt(*ms).single().unwrap_or_default();
            json!({
                "dateTime": utc.to_rfc3339_opts(SecondsFormat::Secs, true),
                "timeZone": zone,
            })
        }
    }
}

fn parse_date(d: &str) -> Result<NaiveDate, CalendarError> {
    NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|_| invalid(UNREADABLE_TIMES))
}

fn date_input(d: NaiveDate) -> TimeInput {
    TimeInput {
        ms: None,
        date: Some(d.format("%Y-%m-%d").to_string()),
        time_zone: None,
    }
}

/// A series' new first times after an edit moved one occurrence (`at`), and where the
/// first occurrence lands when its rule has to move with it.
struct Moved {
    start: TimeInput,
    end: TimeInput,
    /// The new first start, when the series moved in time without changing kind.
    shift: Option<OriginalStart>,
    /// The series' new zone, when the move also changes it.
    zone: Option<chrono_tz::Tz>,
}

/// Switching a whole series between all-day and timed keeps its RRULE as is, which is
/// exact only when nothing in it names a date or time.
fn check_kind_switch(master: &DbEvent, own_rule: bool) -> Result<(), CalendarError> {
    let dated = recurrence::recurrence_lines(master).iter().any(|line| {
        let upper = line.trim().to_ascii_uppercase();
        upper.starts_with("EXDATE")
            || upper.starts_with("RDATE")
            || (upper.starts_with("RRULE") && upper.contains("UNTIL="))
    });
    if dated && !own_rule {
        return Err(invalid(KIND_SWITCH));
    }
    Ok(())
}

/// The times `master` gets when its occurrence `at` is moved to `start`..`end`: the series
/// moves by the same change, in wall-clock time from `zone` to the edit's zone (days for
/// all-day series), and keeps the edit's length. Between all-day and timed, the first date stays and takes the
/// edit's time; that can't also change the day.
fn series_times(
    master: &DbEvent,
    at: &OriginalStart,
    start: &TimeInput,
    end: &TimeInput,
    zone: &str,
    own_rule: bool,
) -> Result<Moved, CalendarError> {
    let tz = recurrence::zone(Some(zone));
    let local_in = |tz: chrono_tz::Tz, ms: i64| -> Result<NaiveDateTime, CalendarError> {
        tz.timestamp_millis_opt(ms)
            .single()
            .map(|t| t.naive_local())
            .ok_or_else(|| invalid(UNREADABLE_TIMES))
    };
    let local = |ms: i64| local_in(tz, ms);
    let instant = |zone: chrono_tz::Tz, t: NaiveDateTime| {
        zone.from_local_datetime(&t)
            .earliest()
            .map(|t| t.timestamp_millis())
            .ok_or_else(|| invalid(NO_SUCH_TIME))
    };
    let timed = |ms: i64, like: &TimeInput| TimeInput {
        ms: Some(ms),
        date: None,
        time_zone: like.time_zone.clone(),
    };
    match (
        at,
        start.ms,
        end.ms,
        start.date.as_deref(),
        end.date.as_deref(),
    ) {
        (OriginalStart::Ms(at), Some(s), Some(e), None, None) => {
            // The edit's wall clock is read in its own zone, which the series moves to.
            let new_tz = start
                .time_zone
                .as_deref()
                .and_then(|z| z.parse().ok())
                .unwrap_or(tz);
            let rezoned = (new_tz != tz).then_some(new_tz);
            let from = master.start_ms.ok_or_else(|| invalid(UNREADABLE_TIMES))?;
            let first = instant(new_tz, local(from)? + (local_in(new_tz, s)? - local(*at)?))?;
            Ok(Moved {
                start: timed(first, start),
                end: timed(first + (e - s), end),
                shift: (first != from || rezoned.is_some()).then_some(OriginalStart::Ms(first)),
                zone: rezoned,
            })
        }
        (OriginalStart::Date(at), None, None, Some(s), Some(e)) => {
            let (s, e) = (parse_date(s)?, parse_date(e)?);
            let from = parse_date(master.start_date.as_deref().unwrap_or_default())?;
            let first = from + (s - *at);
            Ok(Moved {
                start: date_input(first),
                end: date_input(first + (e - s)),
                shift: (first != from).then_some(OriginalStart::Date(first)),
                zone: None,
            })
        }
        (OriginalStart::Ms(at), None, None, Some(s), Some(e)) => {
            check_kind_switch(master, own_rule)?;
            let (s, e) = (parse_date(s)?, parse_date(e)?);
            if s != local(*at)?.date() {
                return Err(invalid(KIND_SWITCH));
            }
            let from = master.start_ms.ok_or_else(|| invalid(UNREADABLE_TIMES))?;
            let first = local(from)?.date();
            Ok(Moved {
                start: date_input(first),
                end: date_input(first + (e - s)),
                shift: None,
                zone: None,
            })
        }
        (OriginalStart::Date(at), Some(s), Some(e), None, None) => {
            check_kind_switch(master, own_rule)?;
            let edit_tz = recurrence::zone(Some(start.time_zone.as_deref().unwrap_or(zone)));
            let at_time = edit_tz
                .timestamp_millis_opt(s)
                .single()
                .map(|t| t.naive_local())
                .ok_or_else(|| invalid(UNREADABLE_TIMES))?;
            if at_time.date() != *at {
                return Err(invalid(KIND_SWITCH));
            }
            let from = parse_date(master.start_date.as_deref().unwrap_or_default())?;
            let first = instant(edit_tz, from.and_time(at_time.time()))?;
            Ok(Moved {
                start: timed(first, start),
                end: timed(first + (e - s), end),
                shift: None,
                zone: None,
            })
        }
        _ => Err(invalid(UNREADABLE_TIMES)),
    }
}

impl CalendarService {
    /// Works out whether `target` is part of a series, and which occurrence. A series' own
    /// id stands for its first occurrence.
    pub(super) async fn resolve(
        &self,
        account_id: &str,
        calendar_id: &str,
        target: Target,
        scope: EditScope,
    ) -> Result<Resolved, CalendarError> {
        match target {
            Target::Occurrence { master, at } => Ok(Resolved::Series(Box::new(InSeries {
                master: Some(*master),
                at,
                row: None,
            }))),
            Target::Stored(e) if e.recurrence.is_some() => {
                let at = first_start(&e)?;
                // "This event" on a series' own id is its first occurrence, which may have a
                // row of its own.
                let row = if scope == EditScope::This {
                    let id = edit::instance_id(&e.id, &at);
                    match self.target(account_id, calendar_id, &id).await? {
                        Target::Stored(r) => Some(*r),
                        Target::Occurrence { .. } => None,
                    }
                } else {
                    None
                };
                Ok(Resolved::Series(Box::new(InSeries {
                    master: Some(*e),
                    at,
                    row,
                })))
            }
            Target::Stored(e) => {
                let Some(master_id) = e.recurring_event_id.clone() else {
                    return Ok(Resolved::Single(e));
                };
                let at = original_start(&e).ok_or(CalendarError::NotFound)?;
                let master = db::calendar::event(&self.db, account_id, calendar_id, &master_id)
                    .await?
                    .filter(|m| m.recurrence.is_some() && m.status != "cancelled");
                Ok(Resolved::Series(Box::new(InSeries {
                    master,
                    at,
                    row: Some(*e),
                })))
            }
        }
    }

    /// Changes one occurrence, it and the later ones, or the whole series.
    pub(super) async fn update_in_series(
        &self,
        calendar: &DbCalendar,
        s: Box<InSeries>,
        scope: EditScope,
        edit: EventEdit,
        send: SendUpdates,
    ) -> Result<EventRef, CalendarError> {
        // An occurrence that names no organizer follows its series' rules.
        let own_flags = s
            .row
            .as_ref()
            .map(raw)
            .filter(|r| scope == EditScope::This && r.get("organizer").is_some());
        let flags = own_flags
            .or_else(|| s.master.as_ref().map(raw))
            .or_else(|| s.row.as_ref().map(raw))
            .unwrap_or_default();
        if !can_edit(calendar, &flags) {
            return Err(CalendarError::ReadOnly(ORGANIZER_ONLY.into()));
        }
        edit::validate(&edit, false)?;
        if scope == EditScope::This {
            return self.update_this(calendar, &s, &edit, send).await;
        }
        let master = s.master.as_ref().ok_or_else(|| invalid(NO_SERIES))?;
        if scope == EditScope::Following && !is_first(master, &s.at) {
            if let Some(split) = series::split(master, &s.at)? {
                // The rule would start again from a date that isn't one of its own, moving
                // every occurrence after it.
                let extra = recurrence::rule_position(master, &s.at)
                    .is_some_and(|p| p.continues && !p.is_occurrence);
                if extra && edit.recurrence.is_none() {
                    return Err(invalid(EXTRA_DATE));
                }
                let row = s.row.as_ref().filter(|r| r.status != "cancelled");
                return self
                    .update_following(calendar, master, row, &s.at, split, &edit, send)
                    .await;
            }
        }
        self.update_all(calendar, master, &s.at, &edit, send).await
    }

    /// "This event": a patch of the occurrence alone, guarded by its etag when it has a row.
    async fn update_this(
        &self,
        calendar: &DbCalendar,
        s: &InSeries,
        edit: &EventEdit,
        send: SendUpdates,
    ) -> Result<EventRef, CalendarError> {
        if edit.recurrence.is_some() {
            return Err(invalid(THIS_KEEPS_REPEAT));
        }
        let (account_id, calendar_id) = (calendar.account_id.as_str(), calendar.id.as_str());
        let existing = s.row.as_ref().or(s.master.as_ref()).map(raw);
        let body = edit::body(edit, existing.as_ref(), s.zone(calendar));
        let opts = WriteOptions {
            send_updates: send,
            if_match: s.row.as_ref().map(|r| r.etag.as_str()),
            conference: edit::touches_conference(edit, existing.as_ref()),
        };
        let api = (self.api_for)(account_id);
        let result = api.patch_event(calendar_id, &s.id(), body, opts).await;
        let row_id = s.row.as_ref().map(|r| r.id.as_str());
        let saved = self.settle(account_id, calendar_id, row_id, result).await?;
        self.save(account_id, calendar_id, saved).await
    }

    /// "All events": a patch of the series. A new time or day for the occurrence `at` moves
    /// every occurrence by the same change, rule included.
    async fn update_all(
        &self,
        calendar: &DbCalendar,
        master: &DbEvent,
        at: &OriginalStart,
        edit: &EventEdit,
        send: SendUpdates,
    ) -> Result<EventRef, CalendarError> {
        let (account_id, calendar_id) = (calendar.account_id.as_str(), calendar.id.as_str());
        let zone = master
            .time_zone
            .as_deref()
            .unwrap_or_else(|| zone_of(calendar));
        let mut edit = edit.clone();
        if let (Some(start), Some(end)) = (&edit.start, &edit.end) {
            let own_rule = edit.recurrence.is_some();
            let moved = series_times(master, at, start, end, zone, own_rule)?;
            if let (false, Some(first)) = (own_rule, &moved.shift) {
                edit.recurrence = Some(series::shift(master, first, moved.zone)?);
            }
            edit.start = Some(moved.start);
            edit.end = Some(moved.end);
        }
        let existing = raw(master);
        let body = edit::body(&edit, Some(&existing), zone);
        let opts = WriteOptions {
            send_updates: send,
            if_match: Some(&master.etag),
            conference: edit::touches_conference(&edit, Some(&existing)),
        };
        let api = (self.api_for)(account_id);
        let result = api.patch_event(calendar_id, &master.id, body, opts).await;
        let saved = self
            .settle(account_id, calendar_id, Some(&master.id), result)
            .await?;
        self.save(account_id, calendar_id, saved).await
    }

    /// "This and following": a new series from `at` (`row` is the occurrence's own changed
    /// copy, when it has one) with the edit, then the old one cut short just before it. If
    /// the old one can't be cut, the new one is deleted again, so no occurrence shows twice.
    ///
    /// Guests hear nothing until the cut has landed: the new series is inserted without
    /// them and silently, and they are added (which is what invites them) only after the
    /// old series is cut. So a refused cut (someone else changed the series) undoes a series
    /// no guest was ever told about, rather than inviting and then cancelling.
    #[allow(clippy::too_many_arguments)]
    async fn update_following(
        &self,
        calendar: &DbCalendar,
        master: &DbEvent,
        row: Option<&DbEvent>,
        at: &OriginalStart,
        split: Split,
        edit: &EventEdit,
        send: SendUpdates,
    ) -> Result<EventRef, CalendarError> {
        let (account_id, calendar_id) = (calendar.account_id.as_str(), calendar.id.as_str());
        let zone = master
            .time_zone
            .as_deref()
            .unwrap_or_else(|| zone_of(calendar));
        let mut body = new_series_body(master, row, at, &split, edit, zone)?;
        let id = body["id"].as_str().unwrap_or_default().to_owned();
        let conference = body.get("conferenceData").is_some();
        // Guests are invited after the cut, when they'd be told at all.
        let guests = match (send, body.as_object_mut()) {
            (SendUpdates::None, _) | (_, None) => None,
            (_, Some(fields)) => fields
                .remove("attendees")
                .filter(|a| a.as_array().is_some_and(|a| !a.is_empty())),
        };
        let api = (self.api_for)(account_id);

        // 1. The new series. If it may have landed unseen, it's looked for, and removed when
        //    it can't be found, so the unchanged old series doesn't show twice. Nobody is
        //    told yet: with guests to tell, it has none until step 4.
        let quiet = if guests.is_some() {
            SendUpdates::None
        } else {
            send
        };
        let opts = WriteOptions {
            send_updates: quiet,
            if_match: None,
            conference,
        };
        let result = match api.insert_event(calendar_id, body, opts).await {
            Err(e) if ambiguous(&e) => match api.get_event(calendar_id, &id).await {
                Ok(found) => Ok(found),
                Err(_) => {
                    self.trigger(Some(account_id.to_owned()));
                    let opts = WriteOptions {
                        send_updates: quiet,
                        if_match: None,
                        conference: false,
                    };
                    if api.delete_event(calendar_id, &id, opts).await.is_err() {
                        return Err(CalendarError::Incomplete(SPLIT_UNKNOWN.into()));
                    }
                    Err(e)
                }
            },
            other => other,
        };
        let inserted = self.settle(account_id, calendar_id, None, result).await?;

        // 2. The old series ends just before it.
        let opts = WriteOptions {
            send_updates: send,
            if_match: Some(&master.etag),
            conference: false,
        };
        let cut = json!({ "recurrence": split.old });
        let result = match api.patch_event(calendar_id, &master.id, cut, opts).await {
            // The cut may have landed: only an unchanged series is safe to undo the new one for.
            Err(err) if ambiguous(&err) => match api.get_event(calendar_id, &master.id).await {
                Ok(e) if e.recurrence == split.old => Ok(e),
                Ok(e) if e.etag == master.etag => Err(err),
                _ => {
                    self.trigger(Some(account_id.to_owned()));
                    return Err(CalendarError::Unconfirmed);
                }
            },
            other => other,
        };

        // 3. If it couldn't be cut, undo the new series.
        let truncated = match result {
            Ok(e) => e,
            Err(err) => {
                let opts = WriteOptions {
                    send_updates: quiet,
                    if_match: Some(&inserted.etag),
                    conference: false,
                };
                let undone = match api.delete_event(calendar_id, &inserted.id, opts).await {
                    Err(e) if ambiguous(&e) => {
                        is_gone(&api.get_event(calendar_id, &inserted.id).await)
                    }
                    r => r.is_ok(),
                };
                if !undone {
                    self.save(account_id, calendar_id, inserted).await?;
                    return Err(CalendarError::Incomplete(SPLIT_INCOMPLETE.into()));
                }
                return self
                    .settle(account_id, calendar_id, Some(&master.id), Err(err))
                    .await;
            }
        };

        // 4. The old series is cut: now the guests join the new one, and are invited.
        let mut guests_failed = None;
        let inserted = match guests {
            None => inserted,
            Some(attendees) => {
                let opts = WriteOptions {
                    send_updates: send,
                    if_match: None,
                    conference: false,
                };
                let invite = json!({ "attendees": attendees });
                match api
                    .patch_event(calendar_id, &inserted.id, invite, opts)
                    .await
                {
                    Ok(e) => e,
                    Err(e) => {
                        tracing::warn!(error = %e, "couldn't invite the new series' guests");
                        self.trigger(Some(account_id.to_owned()));
                        guests_failed = Some(e);
                        inserted
                    }
                }
            }
        };

        // 5. Changed occurrences from `at` on went with the old tail (Google drops them too).
        db::calendar::delete_overrides_from(
            &self.db,
            account_id,
            calendar_id,
            &master.id,
            recurrence::at_ms(at),
        )
        .await?;
        let new_id = inserted.id.clone();
        self.save_all(account_id, calendar_id, vec![truncated, inserted])
            .await?;
        if guests_failed.is_some() {
            return Err(CalendarError::Incomplete(GUESTS_NOT_INVITED.into()));
        }
        Ok(EventRef {
            account_id: account_id.to_owned(),
            calendar_id: calendar_id.to_owned(),
            id: new_id,
        })
    }

    /// Deletes one occurrence, it and the later ones, or the whole series.
    pub(super) async fn delete_in_series(
        &self,
        calendar: &DbCalendar,
        s: Box<InSeries>,
        scope: EditScope,
        send: SendUpdates,
    ) -> Result<(), CalendarError> {
        let (account_id, calendar_id) = (calendar.account_id.as_str(), calendar.id.as_str());
        if scope == EditScope::This {
            let id = s.id();
            let opts = WriteOptions {
                send_updates: send,
                if_match: s.row.as_ref().map(|r| r.etag.as_str()),
                conference: false,
            };
            let api = (self.api_for)(account_id);
            let result = api.delete_event(calendar_id, &id, opts).await;
            let row_id = s.row.as_ref().map(|r| r.id.as_str());
            self.settle(account_id, calendar_id, row_id, result).await?;
            let master_id = s
                .row
                .as_ref()
                .and_then(|r| r.recurring_event_id.clone())
                .or_else(|| s.master.as_ref().map(|m| m.id.clone()));
            let cancelled = json!({
                "id": id,
                "status": "cancelled",
                "recurringEventId": master_id,
                "originalStartTime": original_start_json(&s.at, s.zone(calendar)),
            });
            self.save(account_id, calendar_id, ApiEvent::try_from(cancelled)?)
                .await?;
            return Ok(());
        }
        let master = s.master.as_ref().ok_or_else(|| invalid(NO_SERIES))?;
        if scope == EditScope::Following && !is_first(master, &s.at) {
            if let Some(old) = series::truncate(master, &s.at)? {
                if !can_edit(calendar, &raw(master)) {
                    return Err(CalendarError::ReadOnly(ORGANIZER_ONLY.into()));
                }
                let opts = WriteOptions {
                    send_updates: send,
                    if_match: Some(&master.etag),
                    conference: false,
                };
                let api = (self.api_for)(account_id);
                let cut = json!({ "recurrence": old });
                let result = api.patch_event(calendar_id, &master.id, cut, opts).await;
                let saved = self
                    .settle(account_id, calendar_id, Some(&master.id), result)
                    .await?;
                db::calendar::delete_overrides_from(
                    &self.db,
                    account_id,
                    calendar_id,
                    &master.id,
                    recurrence::at_ms(&s.at),
                )
                .await?;
                self.save(account_id, calendar_id, saved).await?;
                return Ok(());
            }
        }
        self.delete_stored(account_id, calendar_id, master, send)
            .await
    }
}

/// Whether two events start and end at the same times (all-day ones on the same dates).
fn same_times(a: &DbEvent, b: &DbEvent) -> bool {
    a.start_date == b.start_date
        && a.end_date == b.end_date
        && (a.start_date.is_some() || (a.start_ms == b.start_ms && a.end_ms == b.end_ms))
}

/// The insert body of the series that takes over at `at`, as calendar.google.com builds it
/// from what the occurrence shows: its fields (from `row`, its own changed copy, when it
/// has one, else the old series') without Google's ids (its Meet kept, minus the request
/// that made it), at the occurrence's times, the edit on top. A new time or day moves its
/// rule too, and so does the occurrence's own move (as if the edit had made it).
fn new_series_body(
    master: &DbEvent,
    row: Option<&DbEvent>,
    at: &OriginalStart,
    split: &Split,
    edit: &EventEdit,
    zone: &str,
) -> Result<Value, CalendarError> {
    // The new series as it would be with no edit: the old one from `at`, with the new lines.
    let (occ, _) = unstored_occurrence(master, "", at);
    let midnight = |d: &Option<String>| {
        d.as_deref()
            .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
            .map(|d| {
                d.and_time(chrono::NaiveTime::MIN)
                    .and_utc()
                    .timestamp_millis()
            })
    };
    let mut tail = master.clone();
    tail.start_ms = occ.start_ms.or_else(|| midnight(&occ.start_date));
    tail.end_ms = occ.end_ms.or_else(|| midnight(&occ.end_date));
    tail.start_date = occ.start_date.clone();
    tail.end_date = occ.end_date.clone();
    tail.recurrence = Some(serde_json::to_string(&split.new).map_err(anyhow::Error::from)?);

    let time = |ms: Option<i64>, date: Option<String>| TimeInput {
        ms: date.is_none().then_some(ms).flatten(),
        date,
        time_zone: master.time_zone.clone(),
    };
    let mut edit = edit.clone();
    // An occurrence moved before starts the new series where it shows, unless this edit
    // moves it again.
    if let (None, None, Some(r)) = (&edit.start, &edit.end, row) {
        if !same_times(r, &tail) {
            let zone = r.time_zone.clone().or_else(|| master.time_zone.clone());
            let shown = |ms: Option<i64>, date: &Option<String>| TimeInput {
                ms: date.is_none().then_some(ms).flatten(),
                date: date.clone(),
                time_zone: zone.clone(),
            };
            edit.start = Some(shown(r.start_ms, &r.start_date));
            edit.end = Some(shown(r.end_ms, &r.end_date));
        }
    }
    let mut lines = edit.recurrence.clone().unwrap_or_else(|| split.new.clone());
    match (&edit.start, &edit.end) {
        (Some(start), Some(end)) => {
            let own_rule = edit.recurrence.is_some();
            let moved = series_times(&tail, at, start, end, zone, own_rule)?;
            if let (false, Some(first)) = (own_rule, &moved.shift) {
                lines = series::shift(&tail, first, moved.zone)?;
            }
            edit.start = Some(moved.start);
            edit.end = Some(moved.end);
        }
        _ => {
            edit.start = Some(time(occ.start_ms, occ.start_date));
            edit.end = Some(time(occ.end_ms, occ.end_date));
        }
    }
    edit.recurrence = None;

    let existing = raw(row.unwrap_or(master));
    let mut body = existing.clone();
    let fields = body.as_object_mut().ok_or(CalendarError::NotFound)?;
    for key in NOT_COPIED.iter().filter(|k| **k != "conferenceData") {
        fields.remove(*key);
    }
    fields.remove("recurrence");
    if let Some(Value::Object(conference)) = fields.get_mut("conferenceData") {
        conference.remove("createRequest");
    }
    if let Value::Object(changes) = edit::body(&edit, Some(&existing), zone) {
        fields.extend(changes);
    }
    if !lines.is_empty() {
        fields.insert("recurrence".into(), json!(lines));
    }
    fields.insert("id".into(), Value::String(new_id()));
    fields.retain(|_, v| !v.is_null());
    Ok(body)
}

#[cfg(test)]
mod tests;
