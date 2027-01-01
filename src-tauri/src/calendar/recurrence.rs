//! Repeating events, expanded locally. The cache holds a series once (its `recurrence` lines:
//! RRULE, EXDATE, RDATE) plus its changed and cancelled occurrences; the views ask for the
//! occurrences in a range, which are generated here so every view is instant and offline.

use super::availability::local_time;
use super::edit::OriginalStart;
use super::series;
use crate::db::calendar::DbEvent;
use chrono::{DateTime, Days, NaiveDate, TimeZone, Utc};
use rrule::RRuleSet;
use std::collections::{HashMap, HashSet};

/// Most occurrences one call returns, so a malformed or huge range can't flood the UI.
pub const MAX_OCCURRENCES: usize = 1000;
/// Most occurrences generated while looking for the range: a daily series begun 25 years
/// ago is ~9,000 steps.
const MAX_STEPS: usize = 50_000;
/// Most steps spent finding where a bounded series ends; past it, treat it as open-ended.
const MAX_BOUND_STEPS: usize = 10_000;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
/// Ranges are clamped to 1900–2200, which every zone conversion handles.
const MIN_MS: i64 = -2_208_988_800_000;
const MAX_MS: i64 = 7_258_118_400_000;

/// One generated occurrence of a series. Timed occurrences carry ms; all-day ones carry
/// dates only (end exclusive).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Occurrence {
    /// The series' event id (`None` only for the fallback when the rule can't be read).
    pub master_id: Option<String>,
    /// Google's instance id (`{master}_{YYYYMMDD}T{HHMMSS}Z`, or `{master}_{YYYYMMDD}`), so
    /// writes can address this occurrence.
    pub event_id: String,
    pub start_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub original_start_ms: Option<i64>,
}

pub(crate) fn zone(name: Option<&str>) -> chrono_tz::Tz {
    name.and_then(|n| n.parse().ok()).unwrap_or(chrono_tz::UTC)
}

fn date(s: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()
}

/// Google's recurrence lines as the `rrule` crate reads them.
fn rule_text(recurrence: &[String], all_day: bool, tz: chrono_tz::Tz) -> String {
    recurrence
        .iter()
        .map(|l| {
            let line = l.trim();
            if all_day {
                dates_at_utc_midnight(line)
            } else {
                times_as_utc(&until_as_utc(line, tz), tz)
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// A timed series' EXDATE or RDATE in UTC: `rrule` can't read a local time that the clocks
/// repeat or skip, and drops the whole rule. Any other line, or one it can't read, stays.
fn times_as_utc(line: &str, tz: chrono_tz::Tz) -> String {
    let utc = || {
        let (head, values) = line.split_once(':')?;
        let name = series::name_of(head);
        if name != "EXDATE" && name != "RDATE" {
            return None;
        }
        let tz = match series::param(head, "TZID") {
            Some(zone) => zone.trim_matches('"').parse().ok()?,
            None => tz,
        };
        let times = values.split(',').map(|v| {
            let at = Utc.timestamp_millis_opt(series::value_ms(v.trim(), tz)?);
            Some(at.single()?.format("%Y%m%dT%H%M%SZ").to_string())
        });
        let times = times.collect::<Option<Vec<_>>>()?;
        Some(format!("{name}:{}", times.join(",")))
    };
    utc().unwrap_or_else(|| line.to_owned())
}

/// A timed series' `UNTIL` as UTC, which `rrule` requires when DTSTART has a zone. A
/// date-only value covers that whole day in the series' zone (RFC 5545), so it becomes the
/// end of that local day; a floating date-time is local time in the series' zone. A value
/// already in UTC, or one that doesn't read as a time, stays as it is.
fn until_as_utc(line: &str, tz: chrono_tz::Tz) -> String {
    static UNTIL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)UNTIL=(\d{8})(?:T(\d{6}))?(Z?)(;|$)").unwrap()
    });
    UNTIL
        .replace(line, |c: &regex::Captures| {
            let keep = || c[0].to_owned();
            if !c[3].is_empty() {
                return keep();
            }
            let time = c.get(2).map_or("235959", |t| t.as_str());
            let Ok(local) = chrono::NaiveDateTime::parse_from_str(
                &format!("{}T{time}", &c[1]),
                "%Y%m%dT%H%M%S",
            ) else {
                return keep();
            };
            // Both ends of a repeated hour are before the end of a day; take the later. A time
            // in the hour skipped as clocks go forward is an hour later.
            let Some(at) = tz.from_local_datetime(&local).latest().or_else(|| {
                tz.from_local_datetime(&(local + chrono::TimeDelta::hours(1)))
                    .latest()
            }) else {
                return keep();
            };
            format!(
                "UNTIL={}{}",
                at.with_timezone(&Utc).format("%Y%m%dT%H%M%SZ"),
                &c[4]
            )
        })
        .into_owned()
}

/// An all-day series' date-only values as UTC midnights, to match its DTSTART:
/// `EXDATE;VALUE=DATE:20261111` (with any other parameters, or none) →
/// `EXDATE:20261111T000000Z`, and `UNTIL=20261231` → the end of that day.
fn dates_at_utc_midnight(line: &str) -> String {
    static DATE_LIST: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?i)(EXDATE|RDATE)(?:;[^:]*)?:(\d{8}(?:\s*,\s*\d{8})*)\s*$").unwrap()
    });
    static UNTIL: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)UNTIL=(\d{8})(;|$)").unwrap());
    if let Some(c) = DATE_LIST.captures(line) {
        let dates: Vec<String> = c[2]
            .split(',')
            .map(|d| format!("{}T000000Z", d.trim()))
            .collect();
        return format!("{}:{}", &c[1], dates.join(","));
    }
    UNTIL.replace(line, "UNTIL=${1}T235959Z${2}").into_owned()
}

fn event_starts(event: &DbEvent, recurrence: &[String]) -> Option<impl Iterator<Item = i64>> {
    let all_day = event.start_date.as_deref().and_then(date);
    let tz = zone(event.time_zone.as_deref());
    starts(recurrence, event.start_ms?, all_day, tz)
}

/// When each occurrence starts, in ms and in order. Dates are pinned to UTC midnight: `rrule`
/// reads a floating date in the machine's own zone, which shifts every date for anyone east
/// or west of UTC.
///
/// Iterates in the crate's limited mode: a rule that yields nothing
/// (`FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30`) ends after 100,000 empty steps instead of
/// spinning to the year limit. Rules that do yield are unaffected.
fn starts(
    recurrence: &[String],
    start_ms: i64,
    all_day_start: Option<NaiveDate>,
    tz: chrono_tz::Tz,
) -> Option<impl Iterator<Item = i64>> {
    let (tz, local) = match all_day_start {
        Some(d) => (chrono_tz::UTC, d.and_time(chrono::NaiveTime::MIN)),
        None => {
            let start = DateTime::from_timestamp(start_ms.div_euclid(1000), 0)?;
            (tz, start.with_timezone(&tz).naive_local())
        }
    };
    // `rrule` generates the earlier of a repeated hour's two times, so a series that starts
    // at the later one is read from the earlier, and its first occurrence put back.
    let first = local_time(tz, local)?;
    let first_ms = first.timestamp_millis();
    let start_ms = all_day_start.map_or(start_ms, |_| first_ms);
    let set = RRuleSet::new(first.with_timezone(&rrule::Tz::from(tz)))
        .set_from_string(&rule_text(recurrence, all_day_start.is_some(), tz))
        .ok()?
        .limit();
    let first_excluded = (set.get_exdate().iter()).any(|d| d.timestamp_millis() == start_ms);
    Some(set.into_iter().filter_map(move |at| {
        let ms = at.timestamp_millis();
        if ms == first_ms {
            (!first_excluded).then_some(start_ms)
        } else {
            Some(ms)
        }
    }))
}

pub(crate) fn recurrence_lines(event: &DbEvent) -> Vec<String> {
    event
        .recurrence
        .as_deref()
        .and_then(|r| serde_json::from_str(r).ok())
        .unwrap_or_default()
}

/// `at` as the ms `expand` generates for it: an all-day occurrence is its date's UTC
/// midnight.
pub(crate) fn at_ms(at: &OriginalStart) -> i64 {
    match at {
        OriginalStart::Ms(ms) => *ms,
        OriginalStart::Date(d) => d
            .and_time(chrono::NaiveTime::MIN)
            .and_utc()
            .timestamp_millis(),
    }
}

/// Where a point in time falls among the occurrences `recurrence` generates from `master`'s
/// start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Position {
    /// Occurrences before it.
    pub before: usize,
    /// It is an occurrence itself.
    pub is_occurrence: bool,
    /// Something occurs at or after it.
    pub continues: bool,
}

/// [`Position`] of `at` among `recurrence`'s occurrences for `master`. `None` when the lines
/// can't be read or `at` lies too many occurrences in.
pub(crate) fn position(
    master: &DbEvent,
    recurrence: &[String],
    at: &OriginalStart,
) -> Option<Position> {
    let starts = event_starts(master, recurrence)?;
    let at_ms = at_ms(at);
    let mut p = Position {
        before: 0,
        is_occurrence: false,
        continues: false,
    };
    for (i, start) in starts.enumerate() {
        if i >= MAX_STEPS {
            return None;
        }
        if start < at_ms {
            p.before += 1;
        } else {
            p.is_occurrence = start == at_ms;
            p.continues = true;
            break;
        }
    }
    Some(p)
}

fn is_rrule(line: &str) -> bool {
    line.trim_start()
        .get(..6)
        .is_some_and(|h| h.eq_ignore_ascii_case("RRULE:") || h.eq_ignore_ascii_case("RRULE;"))
}

/// How many occurrences `master`'s RRULE lines alone generate before `at`. EXDATE and RDATE
/// are left out, as RFC 5545 counts COUNT before exclusions; 0 for a rule that can't be read.
pub(crate) fn rule_count_before(master: &DbEvent, at: &OriginalStart) -> usize {
    rule_position(master, at).map_or(0, |p| p.before)
}

/// [`Position`] of `at` among the occurrences of `master`'s RRULE lines alone.
pub(super) fn rule_position(master: &DbEvent, at: &OriginalStart) -> Option<Position> {
    let rules: Vec<String> = recurrence_lines(master)
        .into_iter()
        .filter(|l| is_rrule(l))
        .collect();
    position(master, &rules, at)
}

/// The occurrences of `master` overlapping `[from_ms, to_ms)`, minus those replaced by one
/// of `overrides` (changed or cancelled occurrences, matched by their original start). The
/// replacements themselves are the caller's to add. All-day occurrences overlap by their
/// dates as seen in `display_tz`.
pub fn expand(
    master: &DbEvent,
    overrides: &[&DbEvent],
    from_ms: i64,
    to_ms: i64,
    display_tz: chrono_tz::Tz,
) -> Vec<Occurrence> {
    let Some(start_ms) = master.start_ms else {
        return Vec::new();
    };
    let (from_ms, to_ms) = (from_ms.clamp(MIN_MS, MAX_MS), to_ms.clamp(MIN_MS, MAX_MS));
    let duration_ms = master
        .end_ms
        .unwrap_or(start_ms)
        .saturating_sub(start_ms)
        .max(0);
    let all_day = master.start_date.as_deref().and_then(date);
    let day_span = match (all_day, master.end_date.as_deref().and_then(date)) {
        (Some(s), Some(e)) => (e - s).num_days().max(1) as u64,
        _ => 1,
    };
    let replaced_ms: HashSet<i64> = overrides
        .iter()
        .filter_map(|o| o.original_start_ms)
        .collect();
    let replaced_dates: HashSet<&str> = overrides
        .iter()
        .filter_map(|o| o.original_start_date.as_deref())
        .collect();
    let to_local_date = |ms: i64| {
        display_tz
            .timestamp_millis_opt(ms)
            .single()
            .map(|d| d.date_naive())
    };
    let (Some(from_date), Some(last_date)) = (to_local_date(from_ms), to_local_date(to_ms - 1))
    else {
        return Vec::new();
    };

    let occurrence = |start: i64| -> Option<Occurrence> {
        if all_day.is_some() {
            let d = Utc.timestamp_millis_opt(start).single()?.date_naive();
            let end = d.checked_add_days(Days::new(day_span))?;
            if d > last_date
                || end <= from_date
                || replaced_dates.contains(d.format("%Y-%m-%d").to_string().as_str())
            {
                return None;
            }
            Some(Occurrence {
                master_id: Some(master.id.clone()),
                event_id: format!("{}_{}", master.id, d.format("%Y%m%d")),
                start_ms: None,
                end_ms: None,
                start_date: Some(d.format("%Y-%m-%d").to_string()),
                end_date: Some(end.format("%Y-%m-%d").to_string()),
                original_start_ms: None,
            })
        } else {
            let end = start + duration_ms;
            let overlaps =
                start < to_ms && (end > from_ms || (duration_ms == 0 && start >= from_ms));
            if !overlaps || replaced_ms.contains(&start) {
                return None;
            }
            let utc = Utc.timestamp_millis_opt(start).single()?;
            Some(Occurrence {
                master_id: Some(master.id.clone()),
                event_id: format!("{}_{}", master.id, utc.format("%Y%m%dT%H%M%SZ")),
                start_ms: Some(start),
                end_ms: Some(end),
                start_date: None,
                end_date: None,
                original_start_ms: Some(start),
            })
        }
    };

    let Some(starts) = event_starts(master, &recurrence_lines(master)) else {
        // A rule we can't read: show the series' first occurrence rather than nothing.
        return occurrence(start_ms)
            .map(|mut o| {
                o.event_id = master.id.clone();
                vec![o]
            })
            .unwrap_or_default();
    };
    // All-day occurrences are UTC midnights; pad so dates a zone away still count.
    let stop_ms = to_ms + if all_day.is_some() { DAY_MS } else { 0 };
    let mut out = Vec::new();
    for start in starts.take(MAX_STEPS) {
        if start >= stop_ms || out.len() >= MAX_OCCURRENCES {
            break;
        }
        if let Some(o) = occurrence(start) {
            out.push(o);
        }
    }
    out
}

/// What a stored event shows in a range: the stored row itself (a single event, or a changed
/// occurrence), or one generated occurrence of the series the row holds.
#[derive(Debug)]
pub struct Instance<'a> {
    /// The stored row: the event itself, or the series `occ` was generated from.
    pub row: &'a DbEvent,
    /// `None` when `row` is the event itself.
    pub occ: Option<Occurrence>,
}

/// The changed and cancelled occurrences among some rows, by the series they belong to
/// (account, calendar, series id).
pub struct Overrides<'a>(HashMap<(&'a str, &'a str, &'a str), Vec<&'a DbEvent>>);

impl<'a> Overrides<'a> {
    pub fn of(rows: &'a [DbEvent]) -> Self {
        let mut by_series: HashMap<_, Vec<&DbEvent>> = HashMap::new();
        for e in rows {
            if let Some(master) = &e.recurring_event_id {
                by_series
                    .entry((
                        e.account_id.as_str(),
                        e.calendar_id.as_str(),
                        master.as_str(),
                    ))
                    .or_default()
                    .push(e);
            }
        }
        Self(by_series)
    }

    fn of_series<'s>(&'s self, series: &'s DbEvent) -> &'s [&'a DbEvent] {
        self.0
            .get(&(
                series.account_id.as_str(),
                series.calendar_id.as_str(),
                series.id.as_str(),
            ))
            .map(Vec::as_slice)
            .unwrap_or_default()
    }
}

/// What `row` shows in `[from_ms, to_ms)`: for a series, its occurrences not replaced by one
/// of `overrides`; any other row, itself unless cancelled. A single event is not checked
/// against the range (that depends on the caller's reading of all-day dates).
pub fn instances_of<'a>(
    row: &'a DbEvent,
    overrides: &Overrides<'_>,
    from_ms: i64,
    to_ms: i64,
    display_tz: chrono_tz::Tz,
) -> Vec<Instance<'a>> {
    if row.recurrence.is_some() {
        expand(row, overrides.of_series(row), from_ms, to_ms, display_tz)
            .into_iter()
            .map(|occ| Instance {
                row,
                occ: Some(occ),
            })
            .collect()
    } else if row.status != "cancelled" {
        vec![Instance { row, occ: None }]
    } else {
        Vec::new()
    }
}

/// [`instances_of`] for every row, in row order, each in the zone `zone` names for it.
pub fn instances<'a>(
    rows: &'a [DbEvent],
    from_ms: i64,
    to_ms: i64,
    zone: impl Fn(&DbEvent) -> chrono_tz::Tz,
) -> Vec<Instance<'a>> {
    let overrides = Overrides::of(rows);
    rows.iter()
        .flat_map(|row| instances_of(row, &overrides, from_ms, to_ms, zone(row)))
        .collect()
}

/// When a bounded series (every RRULE has COUNT or UNTIL) ends: the last occurrence's end.
/// `None` for a series that never ends, or one too long to walk.
pub fn recur_until_ms(
    recurrence: &[String],
    start_ms: i64,
    end_ms: i64,
    tz: &str,
    all_day: bool,
) -> Option<i64> {
    let rules: Vec<&String> = recurrence
        .iter()
        .filter(|l| l.trim_start().to_ascii_uppercase().starts_with("RRULE"))
        .collect();
    let bounded = |l: &&String| {
        let upper = l.to_ascii_uppercase();
        upper.contains("COUNT=") || upper.contains("UNTIL=")
    };
    if !rules.iter().all(bounded) {
        return None;
    }
    let tz = zone(Some(tz));
    let all_day_start = all_day
        .then(|| Utc.timestamp_millis_opt(start_ms).single())
        .flatten()
        .map(|d| d.date_naive());
    let mut last = None;
    for (i, start) in starts(recurrence, start_ms, all_day_start, tz)?.enumerate() {
        if i >= MAX_BOUND_STEPS {
            return None;
        }
        last = Some(start);
    }
    Some(last.unwrap_or(start_ms) + (end_ms - start_ms).max(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::calendar::DbEvent;
    use chrono::{TimeZone, Utc};

    const NY: &str = "America/New_York";

    fn ms(s: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(s)
            .unwrap()
            .timestamp_millis()
    }

    fn series(start: &str, end: &str, recurrence: &[&str]) -> DbEvent {
        DbEvent {
            account_id: "a".into(),
            calendar_id: "c".into(),
            id: "abc".into(),
            ical_uid: None,
            recurring_event_id: None,
            original_start_ms: None,
            original_start_date: None,
            status: "confirmed".into(),
            start_ms: Some(ms(start)),
            end_ms: Some(ms(end)),
            start_date: None,
            end_date: None,
            time_zone: Some(NY.into()),
            recurrence: Some(serde_json::to_string(recurrence).unwrap()),
            recur_until_ms: None,
            summary: None,
            location: None,
            description: None,
            organizer_email: None,
            self_response: None,
            attendees: "[]".into(),
            conference: None,
            color_id: None,
            transparency: None,
            visibility: None,
            reminders: None,
            html_link: None,
            etag: String::new(),
            updated_ms: 0,
            raw: "{}".into(),
        }
    }

    fn override_of(master: &DbEvent, original: &str, status: &str) -> DbEvent {
        let mut o = master.clone();
        o.id = format!("abc_{original}");
        o.recurrence = None;
        o.recurring_event_id = Some(master.id.clone());
        o.original_start_ms = Some(ms(original));
        o.status = status.into();
        o
    }

    fn starts(occ: &[Occurrence]) -> Vec<String> {
        occ.iter()
            .map(|o| {
                Utc.timestamp_millis_opt(o.start_ms.unwrap())
                    .unwrap()
                    .format("%Y-%m-%dT%H:%MZ")
                    .to_string()
            })
            .collect()
    }

    fn weekly_monday_standup() -> DbEvent {
        series(
            "2026-10-26T09:00:00-04:00",
            "2026-10-26T09:15:00-04:00",
            &["RRULE:FREQ=WEEKLY;BYDAY=MO"],
        )
    }

    #[test]
    fn weekly_series_in_its_zone_across_dst() {
        let got = expand(
            &weekly_monday_standup(),
            &[],
            ms("2026-10-26T00:00:00Z"),
            ms("2026-11-17T00:00:00Z"),
            chrono_tz::UTC,
        );
        assert_eq!(
            starts(&got),
            vec![
                "2026-10-26T13:00Z",
                "2026-11-02T14:00Z",
                "2026-11-09T14:00Z",
                "2026-11-16T14:00Z"
            ]
        );
        assert_eq!(got[1].end_ms, Some(ms("2026-11-02T14:15:00Z")));
        assert_eq!(got[1].master_id.as_deref(), Some("abc"));
        assert_eq!(got[1].original_start_ms, got[1].start_ms);
    }

    #[test]
    fn exdate_is_skipped() {
        let master = series(
            "2026-10-26T09:00:00-04:00",
            "2026-10-26T09:15:00-04:00",
            &[
                "RRULE:FREQ=WEEKLY;BYDAY=MO",
                "EXDATE;TZID=America/New_York:20261109T090000",
            ],
        );
        let got = expand(
            &master,
            &[],
            ms("2026-11-01T00:00:00Z"),
            ms("2026-11-17T00:00:00Z"),
            chrono_tz::UTC,
        );
        assert_eq!(starts(&got), vec!["2026-11-02T14:00Z", "2026-11-16T14:00Z"]);
    }

    #[test]
    fn clock_changes_dont_end_a_series() {
        let daily = "RRULE:FREQ=DAILY;COUNT=3";
        for (start, exdate, expected) in [
            // The repeated hour, from either of its halves, and the skipped one.
            (
                "2026-11-01T01:30:00-04:00",
                None,
                vec![
                    "2026-11-01T05:30Z",
                    "2026-11-02T06:30Z",
                    "2026-11-03T06:30Z",
                ],
            ),
            (
                "2026-11-01T01:30:00-05:00",
                None,
                vec![
                    "2026-11-01T06:30Z",
                    "2026-11-02T06:30Z",
                    "2026-11-03T06:30Z",
                ],
            ),
            (
                "2026-11-01T01:30:00-05:00",
                Some("EXDATE:20261101T063000Z"),
                vec!["2026-11-02T06:30Z", "2026-11-03T06:30Z"],
            ),
            (
                "2026-10-31T01:30:00-04:00",
                Some("EXDATE;TZID=America/New_York:20261101T013000"),
                vec!["2026-10-31T05:30Z", "2026-11-02T06:30Z"],
            ),
            (
                "2027-03-13T02:30:00-05:00",
                Some("EXDATE;TZID=America/New_York:20270314T023000"),
                vec!["2027-03-13T07:30Z", "2027-03-15T06:30Z"],
            ),
        ] {
            let lines: Vec<&str> = std::iter::once(daily).chain(exdate).collect();
            let got = expand(
                &series(start, start, &lines),
                &[],
                ms(start),
                ms(start) + 7 * DAY_MS,
                chrono_tz::UTC,
            );
            assert_eq!(starts(&got), expected, "{start} {exdate:?}");
        }
    }

    #[test]
    fn moved_occurrence_appears_once_at_new_time() {
        let master = weekly_monday_standup();
        let moved = override_of(&master, "2026-11-09T09:00:00-05:00", "confirmed");
        let got = expand(
            &master,
            &[&moved],
            ms("2026-11-01T00:00:00Z"),
            ms("2026-11-17T00:00:00Z"),
            chrono_tz::UTC,
        );
        assert_eq!(starts(&got), vec!["2026-11-02T14:00Z", "2026-11-16T14:00Z"]);
    }

    #[test]
    fn cancelled_occurrence_is_skipped() {
        let master = weekly_monday_standup();
        let cancelled = override_of(&master, "2026-11-02T09:00:00-05:00", "cancelled");
        let got = expand(
            &master,
            &[&cancelled],
            ms("2026-11-01T00:00:00Z"),
            ms("2026-11-10T00:00:00Z"),
            chrono_tz::UTC,
        );
        assert_eq!(starts(&got), vec!["2026-11-09T14:00Z"]);
    }

    #[test]
    fn all_day_series_keeps_dates() {
        let mut master = series(
            "2026-11-10T00:00:00Z",
            "2026-11-11T00:00:00Z",
            &["RRULE:FREQ=DAILY;COUNT=3"],
        );
        master.start_date = Some("2026-11-10".into());
        master.end_date = Some("2026-11-11".into());
        master.time_zone = None;
        // Los Angeles, Nov 9 16:00 – Nov 13 16:00 local.
        let got = expand(
            &master,
            &[],
            ms("2026-11-10T00:00:00Z"),
            ms("2026-11-14T00:00:00Z"),
            chrono_tz::America::Los_Angeles,
        );
        let dates: Vec<(&str, &str)> = got
            .iter()
            .map(|o| {
                (
                    o.start_date.as_deref().unwrap(),
                    o.end_date.as_deref().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            dates,
            vec![
                ("2026-11-10", "2026-11-11"),
                ("2026-11-11", "2026-11-12"),
                ("2026-11-12", "2026-11-13")
            ]
        );
        assert!(got.iter().all(|o| o.start_ms.is_none()));
        assert_eq!(got[0].event_id, "abc_20261110");
    }

    #[test]
    fn all_day_override_is_matched_by_date() {
        let mut master = series(
            "2026-11-10T00:00:00Z",
            "2026-11-11T00:00:00Z",
            &["RRULE:FREQ=DAILY;COUNT=3"],
        );
        master.start_date = Some("2026-11-10".into());
        master.end_date = Some("2026-11-11".into());
        let mut gone = master.clone();
        gone.id = "abc_20261111".into();
        gone.recurrence = None;
        gone.recurring_event_id = Some("abc".into());
        gone.original_start_date = Some("2026-11-11".into());
        gone.status = "cancelled".into();
        let got = expand(
            &master,
            &[&gone],
            ms("2026-11-01T00:00:00Z"),
            ms("2026-11-30T00:00:00Z"),
            chrono_tz::UTC,
        );
        let dates: Vec<&str> = got
            .iter()
            .map(|o| o.start_date.as_deref().unwrap())
            .collect();
        assert_eq!(dates, vec!["2026-11-10", "2026-11-12"]);
    }

    #[test]
    fn count_and_until_bound_series() {
        let start = ms("2026-10-26T09:00:00-04:00");
        let end = ms("2026-10-26T09:15:00-04:00");
        let count = recur_until_ms(&["RRULE:FREQ=WEEKLY;COUNT=3".into()], start, end, NY, false);
        assert_eq!(count, Some(ms("2026-11-09T14:15:00Z")));
        let until = recur_until_ms(
            &["RRULE:FREQ=WEEKLY;UNTIL=20261103T045959Z".into()],
            start,
            end,
            NY,
            false,
        );
        assert_eq!(until, Some(ms("2026-11-02T14:15:00Z")));
        assert_eq!(
            recur_until_ms(&["RRULE:FREQ=WEEKLY".into()], start, end, NY, false),
            None
        );
    }

    #[test]
    fn all_day_rules_have_no_floating_dates() {
        // `rrule` reads a floating date in the machine's zone; every date must be UTC.
        let text = rule_text(
            &[
                "RRULE:FREQ=DAILY;UNTIL=20261112".into(),
                "EXDATE;VALUE=DATE:20261111,20261113".into(),
                "RDATE;VALUE=DATE:20261120".into(),
            ],
            true,
            chrono_tz::UTC,
        );
        assert_eq!(
            text,
            "RRULE:FREQ=DAILY;UNTIL=20261112T235959Z\n\
             EXDATE:20261111T000000Z,20261113T000000Z\n\
             RDATE:20261120T000000Z"
        );
    }

    #[test]
    fn all_day_until_bounds_the_series() {
        let start = ms("2026-11-10T00:00:00Z");
        let until = recur_until_ms(
            &["RRULE:FREQ=DAILY;UNTIL=20261112".into()],
            start,
            start + 24 * 3_600_000,
            "UTC",
            true,
        );
        assert_eq!(until, Some(ms("2026-11-13T00:00:00Z")));
    }

    #[test]
    fn timed_series_until_without_a_utc_marker_still_expands() {
        let mondays = vec![
            "2026-12-07T14:00Z",
            "2026-12-14T14:00Z",
            "2026-12-21T14:00Z",
            "2026-12-28T14:00Z",
        ];
        for until in ["20261231", "20261231T235959", "20261231T235959Z"] {
            let rule = format!("RRULE:FREQ=WEEKLY;UNTIL={until};BYDAY=MO");
            let master = series(
                "2026-12-07T09:00:00-05:00",
                "2026-12-07T09:30:00-05:00",
                &[rule.as_str()],
            );
            let got = expand(
                &master,
                &[],
                ms("2026-12-01T00:00:00Z"),
                ms("2027-02-01T00:00:00Z"),
                chrono_tz::UTC,
            );
            assert_eq!(starts(&got), mondays, "UNTIL={until}");
            // The series ends on the last Monday, not at its first occurrence.
            let end = recur_until_ms(
                std::slice::from_ref(&rule),
                master.start_ms.unwrap(),
                master.end_ms.unwrap(),
                NY,
                false,
            );
            assert_eq!(end, Some(ms("2026-12-28T14:30:00Z")), "UNTIL={until}");
        }
        // A whole local day: an occurrence late on the UNTIL date still counts.
        let late = series(
            "2026-12-31T22:00:00-05:00",
            "2026-12-31T22:30:00-05:00",
            &["RRULE:FREQ=DAILY;UNTIL=20261231"],
        );
        let got = expand(
            &late,
            &[],
            ms("2026-12-30T00:00:00Z"),
            ms("2027-01-10T00:00:00Z"),
            chrono_tz::UTC,
        );
        assert_eq!(starts(&got), vec!["2027-01-01T03:00Z"]);
    }

    #[test]
    fn rule_that_never_yields_returns_promptly() {
        let master = series(
            "2026-10-26T09:00:00-04:00",
            "2026-10-26T09:15:00-04:00",
            &["RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30"],
        );
        let began = std::time::Instant::now();
        let got = expand(
            &master,
            &[],
            ms("2026-11-01T00:00:00Z"),
            ms("2026-12-01T00:00:00Z"),
            chrono_tz::UTC,
        );
        assert!(got.is_empty());
        let at = OriginalStart::Ms(ms("2026-11-02T14:00:00Z"));
        let recurrence = recurrence_lines(&master);
        assert!(position(&master, &recurrence, &at).is_some());
        assert_eq!(
            recur_until_ms(
                &["RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30;COUNT=3".to_owned()],
                master.start_ms.unwrap(),
                master.end_ms.unwrap(),
                NY,
                false,
            ),
            Some(ms("2026-10-26T13:15:00Z"))
        );
        assert!(
            began.elapsed() < std::time::Duration::from_secs(20),
            "took {:?}",
            began.elapsed()
        );
    }

    #[test]
    fn instance_ids_match_google_format() {
        let got = expand(
            &weekly_monday_standup(),
            &[],
            ms("2026-11-09T00:00:00Z"),
            ms("2026-11-10T00:00:00Z"),
            chrono_tz::UTC,
        );
        assert_eq!(got[0].event_id, "abc_20261109T140000Z");
    }

    #[test]
    fn unparseable_rule_yields_only_first_occurrence() {
        let master = series(
            "2026-10-26T09:00:00-04:00",
            "2026-10-26T09:15:00-04:00",
            &["RRULE:FREQ=SOMETIMES"],
        );
        let got = expand(
            &master,
            &[],
            ms("2026-10-01T00:00:00Z"),
            ms("2026-12-01T00:00:00Z"),
            chrono_tz::UTC,
        );
        assert_eq!(starts(&got), vec!["2026-10-26T13:00Z"]);
        assert_eq!(got[0].event_id, "abc");
    }

    #[test]
    fn long_running_daily_series_is_capped() {
        let master = series(
            "2000-01-01T09:00:00-05:00",
            "2000-01-01T09:15:00-05:00",
            &["RRULE:FREQ=DAILY"],
        );
        let got = expand(
            &master,
            &[],
            ms("2026-11-09T00:00:00Z"),
            ms("2026-11-16T00:00:00Z"),
            chrono_tz::UTC,
        );
        assert_eq!(got.len(), 7);
        let got = expand(&master, &[], 0, i64::MAX / 2, chrono_tz::UTC);
        assert_eq!(got.len(), MAX_OCCURRENCES);
    }

    fn single(id: &str, status: &str) -> DbEvent {
        let mut e = series(
            "2026-11-03T10:00:00-05:00",
            "2026-11-03T11:00:00-05:00",
            &[],
        );
        e.id = id.into();
        e.recurrence = None;
        e.status = status.into();
        e
    }

    fn shown(rows: &[DbEvent]) -> Vec<(&str, Option<String>)> {
        instances(
            rows,
            ms("2026-10-26T00:00:00Z"),
            ms("2026-11-17T00:00:00Z"),
            |_| chrono_tz::UTC,
        )
        .into_iter()
        .map(|i| (i.row.id.as_str(), i.occ.map(|o| o.event_id)))
        .collect()
    }

    #[test]
    fn instances_of_a_series_leave_out_moved_and_cancelled_occurrences() {
        let master = weekly_monday_standup();
        // Nov 2 moved (the changed occurrence is its own row), Nov 9 cancelled. Results
        // follow row order: the series' occurrences, then the changed occurrence.
        let mut moved = override_of(&master, "2026-11-02T14:00:00Z", "confirmed");
        moved.start_ms = Some(ms("2026-11-02T18:00:00Z"));
        let cancelled = override_of(&master, "2026-11-09T14:00:00Z", "cancelled");
        let rows = [master, moved, cancelled];
        assert_eq!(
            shown(&rows),
            vec![
                ("abc", Some("abc_20261026T130000Z".into())),
                ("abc", Some("abc_20261116T140000Z".into())),
                ("abc_2026-11-02T14:00:00Z", None),
            ]
        );
    }

    #[test]
    fn a_single_event_is_itself_unless_cancelled() {
        let rows = [single("one", "confirmed"), single("two", "cancelled")];
        assert_eq!(shown(&rows), vec![("one", None)]);
    }

    #[test]
    fn an_override_whose_series_is_outside_the_rows_stands_alone() {
        let master = weekly_monday_standup();
        let orphan = override_of(&master, "2026-11-02T14:00:00Z", "confirmed");
        let rows = [orphan];
        assert_eq!(shown(&rows), vec![("abc_2026-11-02T14:00:00Z", None)]);
    }

    #[test]
    fn overrides_only_replace_occurrences_of_their_own_calendar() {
        let master = weekly_monday_standup();
        let mut other = override_of(&master, "2026-11-02T14:00:00Z", "cancelled");
        other.calendar_id = "other".into();
        let rows = [master, other];
        assert_eq!(shown(&rows).len(), 4);
    }

    #[test]
    fn floating_until_in_the_skipped_hour_still_converts() {
        // 02:30 on 2026-03-08 doesn't exist in New York; it reads as 03:30 EDT.
        let ny: chrono_tz::Tz = NY.parse().unwrap();
        assert_eq!(
            until_as_utc("RRULE:FREQ=DAILY;UNTIL=20260308T023000", ny),
            "RRULE:FREQ=DAILY;UNTIL=20260308T073000Z"
        );
    }

    #[test]
    fn all_day_dates_with_other_parameters_or_none_are_utc_midnights() {
        assert_eq!(
            dates_at_utc_midnight("EXDATE;TZID=UTC;VALUE=DATE:20261111"),
            "EXDATE:20261111T000000Z"
        );
        assert_eq!(
            dates_at_utc_midnight("EXDATE:20261111,20261113"),
            "EXDATE:20261111T000000Z,20261113T000000Z"
        );
        assert_eq!(
            dates_at_utc_midnight("rdate;value=date:20261120"),
            "rdate:20261120T000000Z"
        );
        // Date-times are left alone.
        assert_eq!(
            dates_at_utc_midnight("EXDATE:20261111T000000Z"),
            "EXDATE:20261111T000000Z"
        );
    }
}
