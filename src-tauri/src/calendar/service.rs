//! The calendar service the commands call: every account's calendars and the events in a
//! range (series expanded), answered from the cache, plus the background loop that keeps the
//! cache current. Runs apart from mail sync, so a calendar problem never holds mail up.

use super::edit::OriginalStart;
use super::error::CalendarError;
use super::meeting::{self, MeetingLink};
use super::recurrence::{self, Occurrence};
use super::sync::{sync_account, SyncError, SyncReport};
use super::task_block;
use super::writes::{can_edit, can_write, Target};
use super::{CalendarApi, CalendarFactory};
use crate::db;
use crate::db::calendar::{DbCalendarAccess, DbEvent};
use crate::gmail::calendar::{ApiAttendee, ApiPerson};
use crate::google_access::{AccessDto, AccessStatus, Adapter, Intervals, Poller, SyncFailure};
use crate::mail::MailError;
use crate::sync::engine::now_ms;
use crate::sync::{SyncEvent, SyncEvents};
use chrono::{NaiveDate, TimeZone};
use serde::Serialize;
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

/// How many meetings with a person are listed, ahead and behind each.
const PERSON_EVENTS: usize = 5;

/// The Google Calendar API page in the user's Google Cloud project.
pub const CALENDAR_API_URL: &str =
    "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com";

/// Calendars are checked every minute while the app runs, every 15 s while Calendar mode is
/// in front, the first time once launch and mail's first sync have settled.
const INTERVALS: Intervals = Intervals {
    first: Duration::from_secs(5),
    background: Duration::from_secs(60),
    foreground: Duration::from_secs(15),
};
/// How often Calendar settings are re-read; the calendar list is checked on every sync.
const SETTINGS_INTERVAL_MS: i64 = 15 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventTimeDto {
    /// UTC ms, for timed events.
    pub ms: Option<i64>,
    /// `YYYY-MM-DD`, for all-day events (the end is exclusive).
    pub date: Option<String>,
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarEventDto {
    pub account_id: String,
    pub calendar_id: String,
    /// The event's id, or Google's instance id for an occurrence of a series.
    pub id: String,
    /// The series this is an occurrence of.
    pub master_id: Option<String>,
    pub summary: Option<String>,
    pub start: EventTimeDto,
    pub end: EventTimeDto,
    pub all_day: bool,
    pub status: String,
    pub self_response: Option<String>,
    pub location: Option<String>,
    pub has_conference: bool,
    /// The video call to join (any provider): see [`meeting::for_event`].
    pub meeting: Option<MeetingLink>,
    pub color_id: Option<String>,
    pub transparency: Option<String>,
    pub recurring: bool,
    /// The account may change its details (move, resize, edit): see [`can_edit`]. Never for
    /// a task block.
    pub can_edit: bool,
    /// Google's task block for this task (`https://tasks.google.com/task/<code>`): see
    /// [`task_block::task_link`]. Not editable here.
    pub task_link: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonDto {
    pub email: Option<String>,
    pub name: Option<String>,
    pub is_self: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendeeDto {
    pub email: Option<String>,
    pub name: Option<String>,
    pub response: Option<String>,
    pub optional: bool,
    pub organizer: bool,
    pub is_self: bool,
    pub resource: bool,
    pub comment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderDto {
    /// `popup` or `email`.
    pub method: String,
    pub minutes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemindersDto {
    pub use_default: bool,
    pub overrides: Vec<ReminderDto>,
}

/// Everything the event panel shows and edits about one event or occurrence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDetailDto {
    #[serde(flatten)]
    pub event: CalendarEventDto,
    pub description: Option<String>,
    pub organizer: Option<PersonDto>,
    pub attendees: Vec<AttendeeDto>,
    /// The first video entry point of the conference.
    pub meet_url: Option<String>,
    /// A Meet link was asked for and Google hasn't made it yet.
    pub conference_pending: bool,
    /// The series' recurrence lines (an occurrence gets its series').
    pub recurrence: Vec<String>,
    /// For an occurrence: when it was originally scheduled.
    pub original_start: Option<EventTimeDto>,
    pub reminders: RemindersDto,
    pub visibility: Option<String>,
    pub html_link: Option<String>,
    pub guests_can_modify: bool,
    pub guests_can_invite_others: bool,
    pub guests_can_see_other_guests: bool,
    pub can_edit: bool,
    pub can_rsvp: bool,
    pub can_delete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarDto {
    pub id: String,
    pub summary: String,
    pub background_color: Option<String>,
    pub foreground_color: Option<String>,
    pub access_role: String,
    pub primary: bool,
    pub hidden: bool,
}

/// Whether the account allowed calendar access (`unknown` until it did) and how its last
/// calendar sync went.
pub type CalendarAccessDto = AccessDto;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarAccountDto {
    pub account_id: String,
    pub email: String,
    pub access: CalendarAccessDto,
    /// The user's Google Calendar time zone.
    pub time_zone: Option<String>,
    /// 0 Sunday, 1 Monday, 6 Saturday.
    pub week_start: Option<u8>,
    pub calendars: Vec<CalendarDto>,
}

fn status_of(access: Option<&DbCalendarAccess>) -> AccessStatus {
    access.map_or(AccessStatus::Unknown, |a| {
        AccessStatus::from_stored(&a.status, a.detail.as_deref())
    })
}

fn access_dto(access: Option<&DbCalendarAccess>) -> CalendarAccessDto {
    status_of(access).dto(CALENDAR_API_URL, access.and_then(|a| a.synced_at))
}

impl From<SyncError> for SyncFailure {
    fn from(e: SyncError) -> Self {
        match e {
            SyncError::Api(e) => SyncFailure::Google(e),
            SyncError::Db(e) => SyncFailure::Cache(e),
        }
    }
}

pub struct CalendarService {
    pub(super) db: SqlitePool,
    pub(super) api_for: CalendarFactory,
    pub(super) events: Arc<dyn SyncEvents>,
    pub(super) poller: Poller,
}

impl CalendarService {
    pub fn new(db: SqlitePool, api_for: CalendarFactory, events: Arc<dyn SyncEvents>) -> Arc<Self> {
        Arc::new(Self {
            db,
            api_for,
            events,
            poller: Poller::new(INTERVALS),
        })
    }

    /// Drop a removed account's sync bookkeeping.
    pub fn forget(&self, account_id: &str) {
        self.poller.forget(account_id);
    }

    /// Every account with its calendar access, settings and calendars.
    pub async fn accounts(&self) -> Result<Vec<CalendarAccountDto>, MailError> {
        let accounts = db::accounts::list_accounts(&self.db).await?;
        let calendars = db::calendar::calendars(&self.db, None).await?;
        let mut out = Vec::with_capacity(accounts.len());
        for account in accounts {
            let access = db::calendar::access(&self.db, &account.id).await?;
            out.push(CalendarAccountDto {
                access: access_dto(access.as_ref()),
                time_zone: access.as_ref().and_then(|a| a.time_zone.clone()),
                week_start: access
                    .as_ref()
                    .and_then(|a| a.week_start)
                    .and_then(|d| u8::try_from(d).ok()),
                calendars: calendars
                    .iter()
                    .filter(|c| c.account_id == account.id)
                    .map(|c| CalendarDto {
                        id: c.id.clone(),
                        summary: c.summary.clone(),
                        background_color: c.background_color.clone(),
                        foreground_color: c.foreground_color.clone(),
                        access_role: c.access_role.clone(),
                        primary: c.primary,
                        hidden: c.hidden,
                    })
                    .collect(),
                account_id: account.id,
                email: account.email,
            });
        }
        Ok(out)
    }

    /// Events of shown calendars overlapping `[from_ms, to_ms)`, series expanded, sorted by
    /// start. All-day events count by their dates as seen in `display_tz`.
    pub async fn events(
        &self,
        from_ms: i64,
        to_ms: i64,
        display_tz: &str,
    ) -> Result<Vec<CalendarEventDto>, MailError> {
        let rows = db::calendar::events_overlapping(&self.db, from_ms, to_ms).await?;
        let shown = self
            .expand_rows(&rows, from_ms, to_ms, display_tz, None, |_| true)
            .await?;
        Ok(shown.into_iter().map(|(_, dto)| dto).collect())
    }

    /// Events of shown calendars in `[from_ms, to_ms)` whose title, location, description or
    /// guests contain every word of `query` (any case), sorted by start. Past `limit`, the
    /// oldest go first, then the furthest ahead: a fifth of it stays for the days before today.
    pub async fn search_events(
        &self,
        query: &str,
        from_ms: i64,
        to_ms: i64,
        display_tz: &str,
        limit: usize,
    ) -> Result<Vec<CalendarEventDto>, MailError> {
        let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
        if words.is_empty() {
            return Ok(Vec::new());
        }
        let rows = db::calendar::events_overlapping(&self.db, from_ms, to_ms).await?;
        // A changed occurrence matches by its own text; any other by its series'.
        let mut found: Vec<CalendarEventDto> = self
            .expand_rows(&rows, from_ms, to_ms, display_tz, None, |e| {
                matches_words(e, &words)
            })
            .await?
            .into_iter()
            .map(|(_, dto)| dto)
            .collect();
        if found.len() > limit {
            let tz = super::recurrence::zone(Some(display_tz));
            let day = |ms: i64| tz.timestamp_millis_opt(ms).single().map(|t| t.date_naive());
            let today = day(now_ms());
            let past = found.partition_point(|e| {
                let date = e.start.date.as_deref().and_then(|d| d.parse().ok());
                date.or_else(|| e.start.ms.and_then(day)) < today
            });
            let skip = past.saturating_sub(limit / 5).min(found.len() - limit);
            found.drain(..skip);
            found.truncate(limit);
        }
        Ok(found)
    }

    /// At most five meetings in `[from_ms, to_ms)` that `address` organizes or attends (and
    /// neither they nor the user declined): the first five by start, or with `latest` the last
    /// five, newest first. Series expanded, all-day events counted by their dates in `display_tz`.
    pub async fn events_with_person(
        &self,
        account_id: &str,
        address: &str,
        from_ms: i64,
        to_ms: i64,
        display_tz: &str,
        latest: bool,
    ) -> Result<Vec<CalendarEventDto>, MailError> {
        let rows = db::calendar::events_overlapping_for(&self.db, from_ms, to_ms, Some(account_id))
            .await?;
        let range = (from_ms, to_ms);
        let mut found = self
            .person_events_in(&rows, account_id, address, range, display_tz, latest)
            .await?;
        found.truncate(PERSON_EVENTS);
        Ok(found)
    }

    /// [`Self::events_with_person`] for the meetings ahead, in `[now_ms, until_ms)`, and those
    /// behind, in `[since_ms, now_ms)` newest first, from one read of the cache. A meeting still
    /// going on is ahead, not behind.
    pub async fn meetings_with_person(
        &self,
        account_id: &str,
        address: &str,
        (since_ms, now_ms, until_ms): (i64, i64, i64),
        display_tz: &str,
    ) -> Result<(Vec<CalendarEventDto>, Vec<CalendarEventDto>), MailError> {
        let rows =
            db::calendar::events_overlapping_for(&self.db, since_ms, until_ms, Some(account_id))
                .await?;
        let ahead = (now_ms, until_ms);
        let mut upcoming = self
            .person_events_in(&rows, account_id, address, ahead, display_tz, false)
            .await?;
        let behind = (since_ms, now_ms);
        let mut past = self
            .person_events_in(&rows, account_id, address, behind, display_tz, true)
            .await?;
        past.retain(|p| {
            !upcoming.iter().any(|e| {
                e.calendar_id == p.calendar_id
                    && e.id == p.id
                    && e.start.ms == p.start.ms
                    && e.start.date == p.start.date
            })
        });
        upcoming.truncate(PERSON_EVENTS);
        past.truncate(PERSON_EVENTS);
        Ok((upcoming, past))
    }

    /// [`Self::events_with_person`] over rows already read for a range that covers `range`.
    async fn person_events_in(
        &self,
        rows: &[DbEvent],
        account_id: &str,
        address: &str,
        (from_ms, to_ms): (i64, i64),
        display_tz: &str,
        latest: bool,
    ) -> Result<Vec<CalendarEventDto>, MailError> {
        let participates = |e: &DbEvent| {
            e.organizer_email
                .as_deref()
                .is_some_and(|a| a.eq_ignore_ascii_case(address))
                || serde_json::from_str::<Vec<ApiAttendee>>(&e.attendees)
                    .unwrap_or_default()
                    .iter()
                    .any(|a| {
                        a.email
                            .as_deref()
                            .is_some_and(|email| email.eq_ignore_ascii_case(address))
                            && a.response_status.as_deref() != Some("declined")
                    })
        };
        let mut found = self
            .expand_rows(rows, from_ms, to_ms, display_tz, Some(account_id), |e| {
                e.self_response.as_deref() != Some("declined") && participates(e)
            })
            .await?;
        // The same meeting may be present on several calendars. Keep its first visible copy.
        let mut seen = HashSet::new();
        found.retain(|(row, e)| {
            let uid = row.ical_uid.as_deref().unwrap_or(&e.id);
            seen.insert((uid.to_owned(), e.start.ms, e.start.date.clone()))
        });
        let mut found: Vec<_> = found.into_iter().map(|(_, dto)| dto).collect();
        if latest {
            found.reverse();
        }
        Ok(found)
    }

    /// The events of `rows` in the range as DTOs, each with the stored row it comes from
    /// (a series for its occurrences), sorted by start. Only those whose row `keep` accepts.
    async fn expand_rows<'a>(
        &self,
        rows: &'a [DbEvent],
        from_ms: i64,
        to_ms: i64,
        display_tz: &str,
        account_id: Option<&str>,
        keep: impl Fn(&DbEvent) -> bool,
    ) -> Result<Vec<(&'a DbEvent, CalendarEventDto)>, MailError> {
        let tz: chrono_tz::Tz = display_tz.parse().unwrap_or(chrono_tz::UTC);
        let calendars = db::calendar::calendars(&self.db, account_id).await?;
        let calendars: HashMap<_, _> = calendars
            .iter()
            .map(|c| ((c.account_id.as_str(), c.id.as_str()), c))
            .collect();
        let overrides = recurrence::Overrides::of(rows);
        let mut out = Vec::new();
        for e in rows {
            if e.status == "cancelled"
                || (e.recurrence.is_none() && !overlaps(e, from_ms, to_ms, tz))
                || !keep(e)
            {
                continue;
            }
            let instances = recurrence::instances_of(e, &overrides, from_ms, to_ms, tz);
            if instances.is_empty() {
                continue;
            }
            let raw = serde_json::from_str(&e.raw).unwrap_or_default();
            let task_link = task_block::task_link(&raw, e.description.as_deref());
            let meeting = meeting::of_event(e, Some(&raw));
            // A task block is edited in Google Tasks, never here.
            let can_edit = task_link.is_none()
                && calendars
                    .get(&(e.account_id.as_str(), e.calendar_id.as_str()))
                    .is_some_and(|c| can_edit(c, &raw));
            out.extend(instances.into_iter().map(|instance| {
                let dto = CalendarEventDto {
                    can_edit,
                    meeting: meeting.clone(),
                    task_link: task_link.clone(),
                    ..base_dto(e, instance.occ.as_ref())
                };
                (e, dto)
            }));
        }
        let start_key = |e: &CalendarEventDto| {
            e.start.ms.unwrap_or_else(|| {
                e.start
                    .date
                    .as_deref()
                    .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
                    .and_then(|d| super::availability::local_midnight_ms(tz, d))
                    .unwrap_or(0)
            })
        };
        out.sort_by_key(|(_, e)| (start_key(e), !e.all_day, e.id.clone()));
        Ok(out)
    }

    /// The full detail of one event, or of one occurrence of a series (stored or not).
    /// An occurrence nobody changed is answered from its series, at its own time.
    pub async fn event_detail(
        &self,
        account_id: &str,
        calendar_id: &str,
        event_id: &str,
    ) -> Result<EventDetailDto, CalendarError> {
        let calendar = self.calendar(account_id, calendar_id).await?;
        let (row, occurrence, master, original) = match self
            .target(account_id, calendar_id, event_id)
            .await?
        {
            Target::Stored(e) => {
                let master = match &e.recurring_event_id {
                    Some(id) => db::calendar::event(&self.db, account_id, calendar_id, id).await?,
                    None => None,
                };
                let original = (e.original_start_ms.is_some() || e.original_start_date.is_some())
                    .then(|| EventTimeDto {
                        ms: e
                            .original_start_date
                            .is_none()
                            .then_some(e.original_start_ms)
                            .flatten(),
                        date: e.original_start_date.clone(),
                        time_zone: e.time_zone.clone(),
                    });
                (*e, None, master, original)
            }
            Target::Occurrence { master, at } => {
                let (occ, original) = unstored_occurrence(&master, event_id, &at);
                (*master, Some(occ), None, Some(original))
            }
        };
        // The series' lines, also for an occurrence.
        let recurrence = recurrence::recurrence_lines(master.as_ref().unwrap_or(&row));
        let raw: serde_json::Value = serde_json::from_str(&row.raw).unwrap_or_default();
        // Permissions are the series' when this is an unstored occurrence of it.
        let raw_flags: serde_json::Value = match (&occurrence, &master) {
            (None, Some(m)) if raw.get("organizer").is_none() => {
                serde_json::from_str(&m.raw).unwrap_or_default()
            }
            _ => raw.clone(),
        };
        let organizer: Option<ApiPerson> = raw_flags
            .get("organizer")
            .and_then(|o| serde_json::from_value(o.clone()).ok());
        let attendees: Vec<ApiAttendee> = serde_json::from_str(&row.attendees).unwrap_or_default();
        let flag = |key: &str, default: bool| {
            raw_flags
                .get(key)
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(default)
        };
        let guests_can_modify = flag("guestsCanModify", false);
        let writable = can_write(&calendar);
        let conference = raw.get("conferenceData");
        let meet_url = conference
            .and_then(|c| c.get("entryPoints"))
            .and_then(|e| e.as_array())
            .and_then(|points| {
                points
                    .iter()
                    .find(|p| p.get("entryPointType").and_then(|t| t.as_str()) == Some("video"))
            })
            .and_then(|p| p.get("uri"))
            .and_then(|u| u.as_str())
            .map(str::to_owned);
        let conference_pending = conference
            .and_then(|c| c.get("createRequest"))
            .and_then(|r| r.get("status"))
            .and_then(|s| s.get("statusCode"))
            .and_then(|c| c.as_str())
            == Some("pending");
        let reminders = raw.get("reminders");
        let reminders = RemindersDto {
            use_default: reminders
                .and_then(|r| r.get("useDefault"))
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(true),
            overrides: reminders
                .and_then(|r| r.get("overrides"))
                .and_then(|o| o.as_array())
                .map(|list| {
                    list.iter()
                        .filter_map(|o| {
                            Some(ReminderDto {
                                method: o.get("method")?.as_str()?.to_owned(),
                                minutes: o.get("minutes")?.as_i64()?,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
        };
        let can_rsvp = attendees.iter().any(|a| a.is_self && !a.organizer);
        let task_link = task_block::task_link(&raw, row.description.as_deref());
        // A task block is edited and deleted in Google Tasks, never here.
        let task_block = task_link.is_some();
        let editable = !task_block && can_edit(&calendar, &raw_flags);
        let base = base_dto(&row, occurrence.as_ref());
        // A flight ends in another zone than it starts in; the row keeps only the start's.
        let end_zone = raw["end"]["timeZone"].as_str().map(str::to_owned);
        Ok(EventDetailDto {
            event: CalendarEventDto {
                end: EventTimeDto {
                    time_zone: end_zone.or(base.end.time_zone),
                    ..base.end
                },
                can_edit: editable,
                task_link,
                meeting: meeting::of_event(&row, Some(&raw)),
                ..base
            },
            description: row.description.clone(),
            organizer: organizer.as_ref().map(|o| PersonDto {
                email: o.email.clone(),
                name: o.display_name.clone(),
                is_self: o.is_self,
            }),
            attendees: attendees
                .into_iter()
                .map(|a| AttendeeDto {
                    email: a.email,
                    name: a.display_name,
                    response: a.response_status,
                    optional: a.optional,
                    organizer: a.organizer,
                    is_self: a.is_self,
                    resource: a.resource,
                    comment: a.comment,
                })
                .collect(),
            meet_url,
            conference_pending,
            recurrence,
            original_start: original,
            reminders,
            visibility: row.visibility.clone(),
            html_link: row.html_link.clone(),
            guests_can_modify,
            guests_can_invite_others: flag("guestsCanInviteOthers", true),
            guests_can_see_other_guests: flag("guestsCanSeeOtherGuests", true),
            can_edit: editable,
            can_rsvp,
            can_delete: writable && !task_block,
        })
    }

    /// Show or hide a calendar's events (local only).
    pub async fn set_calendar_hidden(
        &self,
        account_id: &str,
        calendar_id: &str,
        hidden: bool,
    ) -> Result<(), MailError> {
        db::calendar::set_hidden(&self.db, account_id, calendar_id, hidden).await?;
        self.events.emit(SyncEvent::CalendarUpdated {
            account_id: account_id.to_owned(),
        });
        Ok(())
    }

    /// Sync the account now, whatever its status (after allowing access, or "Check again"),
    /// re-reading its calendar list and settings; returns where its access stands.
    pub async fn sync_now(&self, account_id: &str) -> Result<CalendarAccessDto, MailError> {
        self.poller.sync_now(self, account_id, now_ms()).await?;
        let access = db::calendar::access(&self.db, account_id).await?;
        Ok(access_dto(access.as_ref()))
    }

    /// Calendar mode is (or stopped being) in front: check every 15 s instead of 60 s.
    pub fn set_foreground(&self, on: bool) {
        self.poller.set_foreground(on);
    }

    /// Check `account_id` (or every account) soon; an account named here is checked even if
    /// it never allowed calendar access, so signing in finds out whether it now has.
    pub fn trigger(&self, account_id: Option<String>) {
        self.poller.trigger(account_id);
    }

    /// Whether a sync of `account_id` was asked for and hasn't run yet.
    #[cfg(test)]
    pub(super) fn is_forced(&self, account_id: &str) -> bool {
        self.poller.is_forced(account_id)
    }

    /// One pass: every account that allowed calendar access and isn't waiting on the user,
    /// plus any triggered account.
    pub async fn tick(&self, now: i64) {
        self.poller.tick(self, now).await;
    }

    /// Check calendars soon after launch, then every minute (15 s while Calendar mode is in
    /// front) on the shared clock, or sooner when triggered.
    pub async fn run(self: Arc<Self>) {
        self.poller.run(&*self).await;
    }
}

#[async_trait::async_trait]
impl Adapter for CalendarService {
    const NAME: &'static str = "calendar";

    fn pool(&self) -> &SqlitePool {
        &self.db
    }

    /// A row with `unknown` is stored once settings are read, before access is known.
    async fn access(&self, account_id: &str) -> anyhow::Result<AccessStatus> {
        Ok(status_of(
            db::calendar::access(&self.db, account_id).await?.as_ref(),
        ))
    }

    /// Accounts that allowed calendar access and aren't waiting on the user.
    async fn due(&self, _account_id: &str, status: &AccessStatus) -> anyhow::Result<bool> {
        Ok(!status.is_unknown() && !status.is_held())
    }

    /// Settings are re-read when asked, or every 15 minutes.
    async fn sync(&self, account_id: &str, now: i64, asked: bool) -> Result<(), SyncFailure> {
        let refresh_settings = asked
            || db::calendar::access(&self.db, account_id)
                .await
                .map_err(SyncFailure::Cache)?
                .and_then(|a| a.settings_checked_at)
                .is_none_or(|at| now - at >= SETTINGS_INTERVAL_MS);
        let api: Arc<dyn CalendarApi> = (self.api_for)(account_id);
        let mut report = SyncReport::default();
        let result = sync_account(
            &self.db,
            api.as_ref(),
            account_id,
            now,
            refresh_settings,
            &mut report,
        )
        .await;
        // Calendars synced before a failure are in the cache: tell the UI either way.
        if report.changed {
            self.events.emit(SyncEvent::CalendarUpdated {
                account_id: account_id.to_owned(),
            });
        }
        Ok(result?)
    }

    async fn record(
        &self,
        account_id: &str,
        status: &AccessStatus,
        now: i64,
    ) -> anyhow::Result<()> {
        db::calendar::set_access(&self.db, account_id, status.as_str(), status.detail(), now).await
    }

    fn access_changed(&self, account_id: &str, status: &AccessStatus) {
        self.events.emit(SyncEvent::CalendarAccess {
            account_id: account_id.to_owned(),
            status: status.as_str().to_owned(),
        });
    }
}

/// Whether a single event (or a changed occurrence) overlaps the range; all-day events by
/// their dates in `tz`.
fn overlaps(e: &DbEvent, from_ms: i64, to_ms: i64, tz: chrono_tz::Tz) -> bool {
    if let (Some(start), Some(end)) = (e.start_date.as_deref(), e.end_date.as_deref()) {
        let local = |ms: i64| tz.timestamp_millis_opt(ms).single().map(|d| d.date_naive());
        let parse = |d: &str| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok();
        return match (local(from_ms), local(to_ms - 1), parse(start), parse(end)) {
            (Some(first), Some(last), Some(start), Some(end)) => start <= last && end > first,
            _ => false,
        };
    }
    match (e.start_ms, e.end_ms) {
        (Some(start), Some(end)) => {
            start < to_ms && (end > from_ms || (end == start && start >= from_ms))
        }
        _ => false,
    }
}

/// An occurrence with no row of its own: the series' length from the occurrence's original
/// start, and that start as the DTO reports it.
pub(super) fn unstored_occurrence(
    master: &DbEvent,
    event_id: &str,
    at: &OriginalStart,
) -> (Occurrence, EventTimeDto) {
    let zone = master.time_zone.clone();
    match at {
        OriginalStart::Ms(start) => {
            let length = match (master.start_ms, master.end_ms) {
                (Some(s), Some(e)) => e - s,
                _ => 0,
            };
            (
                Occurrence {
                    master_id: Some(master.id.clone()),
                    event_id: event_id.to_owned(),
                    start_ms: Some(*start),
                    end_ms: Some(start + length),
                    start_date: None,
                    end_date: None,
                    original_start_ms: Some(*start),
                },
                EventTimeDto {
                    ms: Some(*start),
                    date: None,
                    time_zone: zone,
                },
            )
        }
        OriginalStart::Date(day) => {
            let parse = |d: &Option<String>| {
                d.as_deref()
                    .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
            };
            let days = match (parse(&master.start_date), parse(&master.end_date)) {
                (Some(s), Some(e)) => (e - s).num_days().max(1),
                _ => 1,
            };
            let end = *day + chrono::Days::new(days.unsigned_abs());
            let fmt = |d: &NaiveDate| d.format("%Y-%m-%d").to_string();
            (
                Occurrence {
                    master_id: Some(master.id.clone()),
                    event_id: event_id.to_owned(),
                    start_ms: None,
                    end_ms: None,
                    start_date: Some(fmt(day)),
                    end_date: Some(fmt(&end)),
                    original_start_ms: day
                        .and_time(chrono::NaiveTime::MIN)
                        .and_utc()
                        .timestamp_millis()
                        .into(),
                },
                EventTimeDto {
                    ms: None,
                    date: Some(fmt(day)),
                    time_zone: zone,
                },
            )
        }
    }
}

/// The event's time and display fields. The caller adds metadata shared by its occurrences.
fn base_dto(e: &DbEvent, occ: Option<&Occurrence>) -> CalendarEventDto {
    let time = |ms: Option<i64>, date: Option<String>| EventTimeDto {
        ms,
        date,
        time_zone: e.time_zone.clone(),
    };
    let (id, master_id, start, end) = match occ {
        Some(o) => (
            o.event_id.clone(),
            o.master_id.clone(),
            time(o.start_ms, o.start_date.clone()),
            time(o.end_ms, o.end_date.clone()),
        ),
        None => (
            e.id.clone(),
            e.recurring_event_id.clone(),
            time(
                e.start_date.is_none().then_some(e.start_ms).flatten(),
                e.start_date.clone(),
            ),
            time(
                e.end_date.is_none().then_some(e.end_ms).flatten(),
                e.end_date.clone(),
            ),
        ),
    };
    CalendarEventDto {
        account_id: e.account_id.clone(),
        calendar_id: e.calendar_id.clone(),
        id,
        recurring: master_id.is_some(),
        master_id,
        summary: e.summary.clone(),
        start,
        end,
        all_day: e.is_all_day(),
        status: e.status.clone(),
        self_response: e.self_response.clone(),
        location: e.location.clone(),
        has_conference: e.conference.is_some(),
        meeting: None,
        color_id: e.color_id.clone(),
        transparency: e.transparency.clone(),
        can_edit: false,
        task_link: None,
    }
}

/// Whether the event's title, location, description or a guest's name or address holds
/// every one of `words` (lowercase).
fn matches_words(e: &DbEvent, words: &[String]) -> bool {
    let attendees: Vec<ApiAttendee> = serde_json::from_str(&e.attendees).unwrap_or_default();
    let mut text = String::new();
    for part in [&e.summary, &e.location, &e.description]
        .into_iter()
        .flatten()
    {
        text.push_str(part);
        text.push('\n');
    }
    for a in &attendees {
        for part in [&a.email, &a.display_name].into_iter().flatten() {
            text.push_str(part);
            text.push('\n');
        }
    }
    let text = text.to_lowercase();
    words.iter().all(|w| text.contains(w.as_str()))
}

#[cfg(test)]
pub(super) mod tests;
