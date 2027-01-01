//! Repeating-rule arithmetic: splitting a series in two for "this and following", and moving
//! every occurrence to another day for an "all events" date change.

use super::availability::{local_ms, local_time};
use super::edit::OriginalStart;
use super::error::CalendarError;
use super::recurrence::{self, rule_count_before};
use crate::db::calendar::DbEvent;
use chrono::{Datelike, NaiveDate, NaiveDateTime, TimeDelta, TimeZone, Utc};

const UNREADABLE: &str = "Pheeme couldn't read this event's repeat rule.";
const NOT_AN_OCCURRENCE: &str = "That occurrence isn't part of this series any more.";
const CHANGE_DAY_IN_EDITOR: &str = "Change the day for this series from Repeat in the editor.";
const KIND_CHANGE: &str = "Pheeme can't move a repeating event between all-day and timed this way.";
const WEEKDAYS: [&str; 7] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

fn invalid(message: &str) -> CalendarError {
    CalendarError::Invalid(message.to_owned())
}

/// A series' recurrence lines cut at one occurrence: `old` ends just before it, `new` starts
/// at it. Together they produce the original occurrences, each once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Split {
    pub old: Vec<String>,
    pub new: Vec<String>,
}

/// Cuts `master`'s recurrence at its occurrence `at`. `None` when nothing occurs before `at`
/// (it's the first occurrence), so the change applies to the whole series. Refuses an `at`
/// that isn't one of the series' occurrences.
pub fn split(master: &DbEvent, at: &OriginalStart) -> Result<Option<Split>, CalendarError> {
    let all_day = master.is_all_day();
    if all_day != matches!(at, OriginalStart::Date(_)) {
        return Err(invalid(NOT_AN_OCCURRENCE));
    }
    let lines = recurrence::recurrence_lines(master);
    let pos = recurrence::position(master, &lines, at).ok_or_else(|| invalid(UNREADABLE))?;
    if !pos.is_occurrence {
        return Err(invalid(NOT_AN_OCCURRENCE));
    }
    if pos.before == 0 {
        return Ok(None);
    }
    let at_ms = recurrence::at_ms(at);
    let tz = recurrence::zone(master.time_zone.as_deref());
    let (mut old, mut new) = (Vec::new(), Vec::new());
    for line in &lines {
        let line = line.trim();
        let (head, values) = line.split_once(':').ok_or_else(|| invalid(UNREADABLE))?;
        let (o, n) = match name_of(head).as_str() {
            "RRULE" => split_rule(master, line, values, at)?,
            "EXDATE" | "RDATE" => split_dates(head, values, at_ms, all_day, tz)?,
            _ => return Err(invalid(UNREADABLE)),
        };
        old.extend(o);
        new.extend(n);
    }
    Ok(Some(Split { old, new }))
}

/// The recurrence that ends `master` just before `at`, for "delete this and following";
/// `None` when `at` is the first occurrence (delete the whole series).
pub fn truncate(
    master: &DbEvent,
    at: &OriginalStart,
) -> Result<Option<Vec<String>>, CalendarError> {
    Ok(split(master, at)?.map(|s| s.old))
}

pub(super) fn name_of(head: &str) -> String {
    head.split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_uppercase()
}

pub(super) fn param<'a>(head: &'a str, key: &str) -> Option<&'a str> {
    head.split(';').skip(1).find_map(|p| {
        let (k, v) = p.split_once('=')?;
        k.trim().eq_ignore_ascii_case(key).then_some(v.trim())
    })
}

fn is_part(part: &str, key: &str) -> bool {
    part.split_once('=')
        .is_some_and(|(k, _)| k.trim().eq_ignore_ascii_case(key))
}

fn part_value<'a>(parts: &[&'a str], key: &str) -> Option<&'a str> {
    parts
        .iter()
        .find(|p| is_part(p, key))
        .and_then(|p| p.split_once('='))
        .map(|(_, v)| v.trim())
}

/// One RRULE's halves. A rule that ended before `at` stays whole in the old series; one
/// that hadn't begun goes only to the new.
fn split_rule(
    master: &DbEvent,
    line: &str,
    rule: &str,
    at: &OriginalStart,
) -> Result<(Option<String>, Option<String>), CalendarError> {
    let mut single = master.clone();
    single.recurrence = Some(serde_json::to_string(&[line]).map_err(|_| invalid(UNREADABLE))?);
    let pos =
        recurrence::position(&single, &[line.to_owned()], at).ok_or_else(|| invalid(UNREADABLE))?;
    if !pos.continues {
        return Ok((Some(line.to_owned()), None));
    }
    let parts: Vec<&str> = rule.split(';').collect();
    let until = match at {
        OriginalStart::Date(d) => d
            .pred_opt()
            .ok_or_else(|| invalid(UNREADABLE))?
            .format("%Y%m%d")
            .to_string(),
        OriginalStart::Ms(ms) => Utc
            .timestamp_millis_opt(ms - 1000)
            .single()
            .ok_or_else(|| invalid(UNREADABLE))?
            .format("%Y%m%dT%H%M%SZ")
            .to_string(),
    };
    let old = (pos.before > 0).then(|| {
        let until = format!("UNTIL={until}");
        let mut out: Vec<&str> = Vec::with_capacity(parts.len() + 1);
        let mut placed = false;
        for p in &parts {
            if is_part(p, "COUNT") || is_part(p, "UNTIL") {
                if !placed {
                    out.push(&until);
                    placed = true;
                }
            } else {
                out.push(p);
            }
        }
        if !placed {
            out.push(&until);
        }
        format!("RRULE:{}", out.join(";"))
    });
    let new = match part_value(&parts, "COUNT") {
        None => Some(line.to_owned()),
        Some(count) => {
            let count: usize = count.parse().map_err(|_| invalid(UNREADABLE))?;
            let left = count.saturating_sub(rule_count_before(&single, at));
            (left > 0).then(|| {
                let replaced: Vec<String> = parts
                    .iter()
                    .map(|p| {
                        if is_part(p, "COUNT") {
                            format!("COUNT={left}")
                        } else {
                            (*p).to_owned()
                        }
                    })
                    .collect();
                format!("RRULE:{}", replaced.join(";"))
            })
        }
    };
    Ok((old, new))
}

/// One EXDATE/RDATE line's values, before `at` to the old series and the rest to the new.
fn split_dates(
    head: &str,
    values: &str,
    at_ms: i64,
    all_day: bool,
    series_tz: chrono_tz::Tz,
) -> Result<(Option<String>, Option<String>), CalendarError> {
    let kind = param(head, "VALUE").map(str::to_ascii_uppercase);
    if kind
        .as_deref()
        .is_some_and(|k| k != "DATE" && k != "DATE-TIME")
    {
        return Err(invalid(UNREADABLE));
    }
    let zone = match param(head, "TZID") {
        Some(name) => Some(
            name.trim_matches('"')
                .parse::<chrono_tz::Tz>()
                .map_err(|_| invalid(UNREADABLE))?,
        ),
        None => None,
    };
    // Floating values belong to the series: its zone, or UTC for all-day series (pinned to
    // UTC midnight when expanded).
    let zone = zone.unwrap_or(if all_day { chrono_tz::UTC } else { series_tz });
    let (mut old, mut new) = (Vec::new(), Vec::new());
    for v in values.split(',').map(str::trim).filter(|v| !v.is_empty()) {
        let ms = value_ms(v, zone).ok_or_else(|| invalid(UNREADABLE))?;
        if ms < at_ms {
            old.push(v);
        } else {
            new.push(v);
        }
    }
    let line = |vals: Vec<&str>| (!vals.is_empty()).then(|| format!("{head}:{}", vals.join(",")));
    Ok((line(old), line(new)))
}

/// An EXDATE/RDATE value as ms: `YYYYMMDD` (midnight in `zone`), `YYYYMMDDTHHMMSSZ` (UTC) or
/// `YYYYMMDDTHHMMSS` (local to `zone`).
pub(super) fn value_ms(v: &str, zone: chrono_tz::Tz) -> Option<i64> {
    let local = if v.len() == 8 {
        NaiveDate::parse_from_str(v, "%Y%m%d")
            .ok()?
            .and_time(chrono::NaiveTime::MIN)
    } else if let Some(utc) = v.strip_suffix(['Z', 'z']) {
        let t = NaiveDateTime::parse_from_str(utc, "%Y%m%dT%H%M%S").ok()?;
        return Some(t.and_utc().timestamp_millis());
    } else {
        NaiveDateTime::parse_from_str(v, "%Y%m%dT%H%M%S").ok()?
    };
    local_ms(zone, local)
}

/// How a series moves: by wall-clock time, from its old zone's clock to its new zone's.
struct Move {
    /// The series' zone before the move (UTC for all-day series, which are pinned to UTC
    /// midnight).
    from_tz: chrono_tz::Tz,
    /// Its zone after the move, the one Google reads the moved rule in.
    to_tz: chrono_tz::Tz,
    /// Whole days between the old local start date and the new one, each in its own zone.
    days: i64,
    /// The full wall-clock change, days and time of day.
    delta: TimeDelta,
    /// The new first occurrence's local date.
    new_day: NaiveDate,
}

impl Move {
    /// A date or date-time value moved in the series' wall clock, written in its own form:
    /// dates by the day part, `…Z` in UTC, and local times in `value_zone` (their TZID) or,
    /// without one, the series' zone (read in the old, written in the new).
    fn value(&self, v: &str, value_zone: Option<chrono_tz::Tz>) -> Option<String> {
        if v.len() == 8 {
            let d = NaiveDate::parse_from_str(v, "%Y%m%d").ok()?;
            return Some(
                d.checked_add_signed(TimeDelta::try_days(self.days)?)?
                    .format("%Y%m%d")
                    .to_string(),
            );
        }
        let moved = |instant: chrono::DateTime<Utc>| {
            let local = instant.with_timezone(&self.from_tz).naive_local();
            local_time(self.to_tz, local.checked_add_signed(self.delta)?)
        };
        if let Some(utc) = v.strip_suffix(['Z', 'z']) {
            let t = NaiveDateTime::parse_from_str(utc, "%Y%m%dT%H%M%S").ok()?;
            let m = moved(t.and_utc())?;
            return Some(m.with_timezone(&Utc).format("%Y%m%dT%H%M%SZ").to_string());
        }
        let t = NaiveDateTime::parse_from_str(v, "%Y%m%dT%H%M%S").ok()?;
        let instant = local_time(value_zone.unwrap_or(self.from_tz), t)?.with_timezone(&Utc);
        let m = moved(instant)?;
        let zone = value_zone.unwrap_or(self.to_tz);
        Some(m.with_timezone(&zone).format("%Y%m%dT%H%M%S").to_string())
    }
}

/// `master`'s recurrence lines once the series moves so its first occurrence starts at
/// `new_start`, measured in wall-clock time: from the series' zone to `new_zone` when the
/// move also changes it (`None` keeps it), since Google reads the moved rule in the new one.
/// BYDAY weekdays and BYMONTHDAY move by the whole days, and a yearly rule's BYMONTH follows
/// its start; UNTIL and every EXDATE/RDATE move by the whole change, so excluded occurrences
/// stay excluded. Refuses moves a rule can't follow exactly.
pub fn shift(
    master: &DbEvent,
    new_start: &OriginalStart,
    new_zone: Option<chrono_tz::Tz>,
) -> Result<Vec<String>, CalendarError> {
    let lines = recurrence::recurrence_lines(master);
    let (from_tz, to_tz, from, to) = match (master.is_all_day(), new_start) {
        (true, OriginalStart::Date(to)) => {
            let from = master
                .start_date
                .as_deref()
                .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
                .ok_or_else(|| invalid(UNREADABLE))?;
            let midnight = chrono::NaiveTime::MIN;
            (
                chrono_tz::UTC,
                chrono_tz::UTC,
                from.and_time(midnight),
                to.and_time(midnight),
            )
        }
        (false, OriginalStart::Ms(to)) => {
            let from_tz = recurrence::zone(master.time_zone.as_deref());
            let to_tz = new_zone.unwrap_or(from_tz);
            let local = |tz: chrono_tz::Tz, ms: i64| {
                tz.timestamp_millis_opt(ms)
                    .single()
                    .map(|t| t.naive_local())
                    .ok_or_else(|| invalid(UNREADABLE))
            };
            let from = master.start_ms.ok_or_else(|| invalid(UNREADABLE))?;
            (from_tz, to_tz, local(from_tz, from)?, local(to_tz, *to)?)
        }
        _ => return Err(invalid(KIND_CHANGE)),
    };
    let mv = Move {
        from_tz,
        to_tz,
        days: (to.date() - from.date()).num_days(),
        delta: to - from,
        new_day: to.date(),
    };
    // The same wall clock in another zone is another instant, so EXDATEs still move.
    if mv.delta.is_zero() && from_tz == to_tz {
        return Ok(lines);
    }
    lines
        .iter()
        .map(|line| {
            let line = line.trim();
            let (head, values) = line.split_once(':').ok_or_else(|| invalid(UNREADABLE))?;
            match name_of(head).as_str() {
                "RRULE" => Ok(format!("{head}:{}", shift_rule(values, &mv)?)),
                "EXDATE" | "RDATE" => {
                    let kind = param(head, "VALUE").map(str::to_ascii_uppercase);
                    if kind
                        .as_deref()
                        .is_some_and(|k| k != "DATE" && k != "DATE-TIME")
                    {
                        return Err(invalid(UNREADABLE));
                    }
                    let zone = match param(head, "TZID") {
                        Some(name) => Some(
                            name.trim_matches('"')
                                .parse::<chrono_tz::Tz>()
                                .map_err(|_| invalid(UNREADABLE))?,
                        ),
                        None => None,
                    };
                    let shifted = values
                        .split(',')
                        .map(|v| mv.value(v.trim(), zone).ok_or_else(|| invalid(UNREADABLE)))
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(format!("{head}:{}", shifted.join(",")))
                }
                _ => Err(invalid(UNREADABLE)),
            }
        })
        .collect()
}

fn shift_rule(rule: &str, mv: &Move) -> Result<String, CalendarError> {
    let parts: Vec<&str> = rule.split(';').collect();
    let days = mv.days;
    let old_month = (mv.new_day - TimeDelta::days(days)).month();
    if days != 0 {
        if ["BYSETPOS", "BYYEARDAY", "BYWEEKNO"]
            .iter()
            .any(|k| part_value(&parts, k).is_some())
        {
            return Err(invalid(CHANGE_DAY_IN_EDITOR));
        }
        // Monthly and yearly rules without days take their day from the start. Days 29–31
        // skip some months (also of a yearly rule that lists several) and February 29 skips
        // three years in four, so moving onto them would lose occurrences.
        let freq = |f: &str| part_value(&parts, "FREQ").is_some_and(|v| v.eq_ignore_ascii_case(f));
        let day_from_start =
            part_value(&parts, "BYDAY").is_none() && part_value(&parts, "BYMONTHDAY").is_none();
        let (month, day) = (mv.new_day.month(), mv.new_day.day());
        let monthly =
            freq("MONTHLY") || part_value(&parts, "BYMONTH").is_some_and(|m| m.contains(','));
        if day_from_start && ((monthly && day > 28) || (freq("YEARLY") && month == 2 && day == 29))
        {
            return Err(invalid(CHANGE_DAY_IN_EDITOR));
        }
        // A rule kept to some months: one set by date can move inside its month, and a yearly
        // one on its start's day into another. Any other would lose or gain days at the edges.
        if let Some(months) = part_value(&parts, "BYMONTH") {
            let by_date = (freq("MONTHLY") || freq("YEARLY"))
                && part_value(&parts, "BYDAY").is_none()
                && month == old_month;
            let follows = freq("YEARLY") && day_from_start && months.parse() == Ok(old_month);
            if !by_date && !follows {
                return Err(invalid(CHANGE_DAY_IN_EDITOR));
            }
        }
    }
    let weekly = part_value(&parts, "FREQ").is_some_and(|f| f.eq_ignore_ascii_case("WEEKLY"));
    let interval: i64 = match part_value(&parts, "INTERVAL") {
        Some(i) => i.parse().map_err(|_| invalid(UNREADABLE))?,
        None => 1,
    };
    let week_start = match part_value(&parts, "WKST") {
        Some(w) => weekday(w).ok_or_else(|| invalid(UNREADABLE))?,
        None => 0,
    };
    let step = days.rem_euclid(7) as usize;
    parts
        .iter()
        .map(|p| {
            let Some((key, value)) = p.split_once('=') else {
                return Ok((*p).to_owned());
            };
            let key = key.trim();
            if key.eq_ignore_ascii_case("UNTIL") {
                let until = mv
                    .value(value.trim(), None)
                    .ok_or_else(|| invalid(UNREADABLE))?;
                return Ok(format!("{key}={until}"));
            }
            if days == 0 {
                return Ok((*p).to_owned());
            }
            if key.eq_ignore_ascii_case("BYDAY") {
                let mut weeks = std::collections::HashSet::new();
                let shifted = value
                    .split(',')
                    .map(|entry| {
                        let entry = entry.trim();
                        let split = entry
                            .len()
                            .checked_sub(2)
                            .ok_or_else(|| invalid(UNREADABLE))?;
                        let (ordinal, code) = (&entry[..split], &entry[split..]);
                        let day = weekday(code).ok_or_else(|| invalid(UNREADABLE))?;
                        // "The 2nd Tuesday" a day later isn't always "the 2nd Wednesday".
                        if !ordinal.is_empty() {
                            return Err(invalid(CHANGE_DAY_IN_EDITOR));
                        }
                        // Which week (counted from WKST) the moved day lands in.
                        weeks.insert((((day + 7 - week_start) % 7) as i64 + days).div_euclid(7));
                        Ok(WEEKDAYS[(day + step) % 7].to_owned())
                    })
                    .collect::<Result<Vec<_>, CalendarError>>()?;
                // Every other week on Sunday and Monday, a day later, can't be said with a
                // two-week rule: the days now fall in different weeks of the cycle.
                if weekly && interval > 1 && weeks.len() > 1 {
                    return Err(invalid(CHANGE_DAY_IN_EDITOR));
                }
                Ok(format!("{key}={}", shifted.join(",")))
            } else if key.eq_ignore_ascii_case("BYMONTHDAY") {
                let shifted = value
                    .split(',')
                    .map(|d| {
                        let d: i64 = d.trim().parse().map_err(|_| invalid(UNREADABLE))?;
                        // Days 29–31 and counts from the month's end skip some months, so
                        // moving them would add or lose occurrences.
                        let moved = d + days;
                        if !(1..=28).contains(&d) || !(1..=28).contains(&moved) {
                            return Err(invalid(CHANGE_DAY_IN_EDITOR));
                        }
                        Ok(moved.to_string())
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(format!("{key}={}", shifted.join(",")))
            } else if key.eq_ignore_ascii_case("BYMONTH") && value.trim().parse() == Ok(old_month) {
                Ok(format!("{key}={}", mv.new_day.month()))
            } else {
                Ok((*p).to_owned())
            }
        })
        .collect::<Result<Vec<_>, _>>()
        .map(|parts| parts.join(";"))
}

fn weekday(code: &str) -> Option<usize> {
    WEEKDAYS.iter().position(|w| w.eq_ignore_ascii_case(code))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calendar::edit::OriginalStart;
    use crate::calendar::recurrence::{expand, rule_count_before};
    use crate::db::calendar::DbEvent;
    use chrono::{NaiveDate, TimeZone, Utc};

    const NY: &str = "America/New_York";

    fn ms(s: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(s)
            .unwrap()
            .timestamp_millis()
    }

    fn day(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    fn lines(l: &[&str]) -> Vec<String> {
        l.iter().map(|s| s.to_string()).collect()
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

    fn all_day_series(start: &str, recurrence: &[&str]) -> DbEvent {
        let d = day(start);
        let mut e = series(
            &format!("{start}T00:00:00Z"),
            &format!("{start}T00:00:00Z"),
            recurrence,
        );
        e.end_ms = Some(e.start_ms.unwrap() + 24 * 3_600_000);
        e.start_date = Some(start.into());
        e.end_date = Some(d.succ_opt().unwrap().format("%Y-%m-%d").to_string());
        e.time_zone = None;
        e
    }

    /// The second half of a split: the same event starting at `at`, with `recurrence`.
    fn continued(master: &DbEvent, at: &OriginalStart, recurrence: &[String]) -> DbEvent {
        let mut e = master.clone();
        let duration = master.end_ms.unwrap() - master.start_ms.unwrap();
        match at {
            OriginalStart::Ms(t) => e.start_ms = Some(*t),
            OriginalStart::Date(d) => {
                e.start_ms = Some(d.and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp_millis());
                e.start_date = Some(d.format("%Y-%m-%d").to_string());
                e.end_date = Some(d.succ_opt().unwrap().format("%Y-%m-%d").to_string());
            }
        }
        e.end_ms = Some(e.start_ms.unwrap() + duration);
        e.recurrence = Some(serde_json::to_string(recurrence).unwrap());
        e
    }

    fn with_rules(master: &DbEvent, recurrence: &[String]) -> DbEvent {
        let mut e = master.clone();
        e.recurrence = Some(serde_json::to_string(recurrence).unwrap());
        e
    }

    /// Every occurrence of `e` from 2026 through 2027, as UTC times or dates.
    fn all(e: &DbEvent) -> Vec<String> {
        expand(
            e,
            &[],
            ms("2026-01-01T00:00:00Z"),
            ms("2028-01-01T00:00:00Z"),
            chrono_tz::UTC,
        )
        .iter()
        .map(|o| match (o.start_ms, &o.start_date) {
            (Some(t), _) => Utc
                .timestamp_millis_opt(t)
                .unwrap()
                .format("%Y-%m-%dT%H:%MZ")
                .to_string(),
            (None, Some(d)) => d.clone(),
            _ => unreachable!(),
        })
        .collect()
    }

    /// Splits `master` at `at` and checks the halves add up to the original exactly.
    fn split_and_check(master: &DbEvent, at: &OriginalStart) -> (Split, usize, usize) {
        let s = split(master, at)
            .unwrap()
            .expect("not the first occurrence");
        let old = all(&with_rules(master, &s.old));
        let new = all(&continued(master, at, &s.new));
        let mut union = old.clone();
        union.extend(new.iter().cloned());
        assert_eq!(union, all(master), "old {:?} + new {:?}", s.old, s.new);
        (s, old.len(), new.len())
    }

    fn weekly_monday(rule: &str) -> DbEvent {
        series(
            "2026-10-26T09:00:00-04:00",
            "2026-10-26T09:15:00-04:00",
            &[rule],
        )
    }

    #[test]
    fn split_count_series_keeps_every_occurrence_once() {
        let master = weekly_monday("RRULE:FREQ=WEEKLY;COUNT=10;BYDAY=MO");
        // The 4th Monday, after New York left daylight time: 09:00 EST.
        let at = OriginalStart::Ms(ms("2026-11-16T14:00:00Z"));
        let (s, old, new) = split_and_check(&master, &at);
        assert_eq!((old, new), (3, 7));
        assert_eq!(
            s.old,
            lines(&["RRULE:FREQ=WEEKLY;UNTIL=20261116T135959Z;BYDAY=MO"])
        );
        assert_eq!(s.new, lines(&["RRULE:FREQ=WEEKLY;COUNT=7;BYDAY=MO"]));
    }

    #[test]
    fn split_until_series() {
        let master = weekly_monday("RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261222T045959Z");
        let at = OriginalStart::Ms(ms("2026-11-09T14:00:00Z"));
        let (s, old, new) = split_and_check(&master, &at);
        assert_eq!((old, new), (2, 7));
        assert_eq!(
            s.old,
            lines(&["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261109T135959Z"])
        );
        assert_eq!(
            s.new,
            lines(&["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261222T045959Z"])
        );
    }

    #[test]
    fn split_open_ended_series() {
        let master = weekly_monday("RRULE:FREQ=WEEKLY;BYDAY=MO");
        let at = OriginalStart::Ms(ms("2026-11-02T14:00:00Z"));
        let (s, old, _) = split_and_check(&master, &at);
        assert_eq!(old, 1);
        assert_eq!(
            s.old,
            lines(&["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261102T135959Z"])
        );
        assert_eq!(s.new, lines(&["RRULE:FREQ=WEEKLY;BYDAY=MO"]));
    }

    #[test]
    fn split_all_day_series_uses_date_until() {
        let master = all_day_series(
            "2026-11-08",
            &[
                "RRULE:FREQ=DAILY;COUNT=10",
                "EXDATE;VALUE=DATE:20261109,20261114",
            ],
        );
        let at = OriginalStart::Date(day("2026-11-11"));
        let (s, old, new) = split_and_check(&master, &at);
        assert_eq!((old, new), (2, 6));
        assert_eq!(
            s.old,
            lines(&[
                "RRULE:FREQ=DAILY;UNTIL=20261110",
                "EXDATE;VALUE=DATE:20261109"
            ])
        );
        assert_eq!(
            s.new,
            lines(&["RRULE:FREQ=DAILY;COUNT=7", "EXDATE;VALUE=DATE:20261114"])
        );
    }

    #[test]
    fn split_keeps_exdates_on_their_side() {
        let master = series(
            "2026-10-26T09:00:00-04:00",
            "2026-10-26T09:15:00-04:00",
            &[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=12",
                "EXDATE;TZID=America/New_York:20261102T090000,20261123T090000",
                "EXDATE:20261207T140000Z",
                // 12:00 in New York is after the 09:00 split even though "120000" in UTC
                // would not be.
                "RDATE;TZID=America/New_York:20261116T120000",
            ],
        );
        let at = OriginalStart::Ms(ms("2026-11-16T14:00:00Z"));
        let (s, old, new) = split_and_check(&master, &at);
        assert_eq!((old, new), (2, 8));
        assert_eq!(
            s.old,
            lines(&[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261116T135959Z",
                "EXDATE;TZID=America/New_York:20261102T090000",
            ])
        );
        assert_eq!(
            s.new,
            lines(&[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=9",
                "EXDATE;TZID=America/New_York:20261123T090000",
                "EXDATE:20261207T140000Z",
                "RDATE;TZID=America/New_York:20261116T120000",
            ])
        );
    }

    #[test]
    fn count_ignores_exdates() {
        // RFC 5545: COUNT counts the rule's occurrences before EXDATE removes any.
        let master = series(
            "2026-10-26T09:00:00-04:00",
            "2026-10-26T09:15:00-04:00",
            &[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10",
                "EXDATE;TZID=America/New_York:20261102T090000",
            ],
        );
        let at = OriginalStart::Ms(ms("2026-11-16T14:00:00Z"));
        assert_eq!(rule_count_before(&master, &at), 3);
        let (s, old, new) = split_and_check(&master, &at);
        assert_eq!((old, new), (2, 7));
        assert_eq!(s.new[0], "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=7");
    }

    #[test]
    fn split_at_first_occurrence_is_none() {
        let master = weekly_monday("RRULE:FREQ=WEEKLY;COUNT=10;BYDAY=MO");
        let at = OriginalStart::Ms(ms("2026-10-26T13:00:00Z"));
        assert!(split(&master, &at).unwrap().is_none());
        assert!(truncate(&master, &at).unwrap().is_none());
        // The first one left after an EXDATE counts as first too.
        let master = series(
            "2026-10-26T09:00:00-04:00",
            "2026-10-26T09:15:00-04:00",
            &[
                "RRULE:FREQ=WEEKLY;BYDAY=MO",
                "EXDATE;TZID=America/New_York:20261026T090000",
            ],
        );
        let at = OriginalStart::Ms(ms("2026-11-02T14:00:00Z"));
        assert!(split(&master, &at).unwrap().is_none());
    }

    #[test]
    fn split_refuses_a_time_that_is_not_an_occurrence() {
        let master = weekly_monday("RRULE:FREQ=WEEKLY;COUNT=10;BYDAY=MO");
        for at in [
            OriginalStart::Ms(ms("2026-11-16T15:00:00Z")),
            OriginalStart::Ms(ms("2027-06-07T13:00:00Z")),
            OriginalStart::Date(day("2026-11-16")),
        ] {
            assert!(matches!(
                split(&master, &at),
                Err(CalendarError::Invalid(_))
            ));
        }
    }

    #[test]
    fn truncate_returns_the_old_half() {
        let master = weekly_monday("RRULE:FREQ=WEEKLY;COUNT=10;BYDAY=MO");
        let at = OriginalStart::Ms(ms("2026-11-16T14:00:00Z"));
        assert_eq!(
            truncate(&master, &at).unwrap(),
            Some(lines(&[
                "RRULE:FREQ=WEEKLY;UNTIL=20261116T135959Z;BYDAY=MO"
            ]))
        );
    }

    /// Weekly 09:00 New York series beginning Monday 2026-12-07 (no DST change near it).
    fn december(recurrence: &[&str]) -> DbEvent {
        series(
            "2026-12-07T09:00:00-05:00",
            "2026-12-07T09:15:00-05:00",
            recurrence,
        )
    }

    /// `shift` of `rules` on [`december`] by whole days.
    fn by_days(rules: &[&str], days: i64) -> Result<Vec<String>, CalendarError> {
        let master = december(rules);
        let at = OriginalStart::Ms(master.start_ms.unwrap() + days * 24 * 3_600_000);
        shift(&master, &at, None)
    }

    fn refused(got: Result<Vec<String>, CalendarError>) -> bool {
        matches!(got, Err(CalendarError::Invalid(m)) if m == CHANGE_DAY_IN_EDITOR)
    }

    /// `e` with its start moved to `new_start` and its recurrence shifted to match.
    fn moved(e: &DbEvent, new_start: &str) -> DbEvent {
        let duration = e.end_ms.unwrap() - e.start_ms.unwrap();
        let at = OriginalStart::Ms(ms(new_start));
        let mut m = with_rules(e, &shift(e, &at, None).unwrap());
        m.start_ms = Some(ms(new_start));
        m.end_ms = Some(ms(new_start) + duration);
        m
    }

    /// `e`'s occurrences, each moved by `delta` of wall-clock time in New York.
    fn each_moved(e: &DbEvent, delta: TimeDelta) -> Vec<String> {
        let ny: chrono_tz::Tz = NY.parse().unwrap();
        all(e)
            .iter()
            .map(|s| {
                let t = chrono::DateTime::parse_from_rfc3339(&s.replace('Z', ":00Z")).unwrap();
                let local = t.with_timezone(&ny).naive_local() + delta;
                ny.from_local_datetime(&local)
                    .unwrap()
                    .with_timezone(&Utc)
                    .format("%Y-%m-%dT%H:%MZ")
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn shift_moves_weekdays() {
        assert_eq!(
            by_days(&["RRULE:FREQ=WEEKLY;BYDAY=MO,WE"], 1).unwrap(),
            lines(&["RRULE:FREQ=WEEKLY;BYDAY=TU,TH"])
        );
        assert_eq!(
            by_days(&["RRULE:FREQ=WEEKLY;BYDAY=SU"], 1).unwrap(),
            lines(&["RRULE:FREQ=WEEKLY;BYDAY=MO"])
        );
        assert_eq!(
            by_days(&["RRULE:FREQ=WEEKLY;BYDAY=MO"], -8).unwrap(),
            lines(&["RRULE:FREQ=WEEKLY;BYDAY=SU"])
        );
    }

    #[test]
    fn shift_refuses_ordinal_weekdays() {
        assert!(refused(by_days(&["RRULE:FREQ=MONTHLY;BYDAY=2TU"], 1)));
        assert!(refused(by_days(&["RRULE:FREQ=MONTHLY;BYDAY=-1SU"], -1)));
        // A change of time alone leaves the days, ordinals included, as they are.
        let master = december(&["RRULE:FREQ=MONTHLY;BYDAY=1MO"]);
        let later = OriginalStart::Ms(ms("2026-12-07T11:00:00-05:00"));
        assert_eq!(
            shift(&master, &later, None).unwrap(),
            lines(&["RRULE:FREQ=MONTHLY;BYDAY=1MO"])
        );
    }

    #[test]
    fn shift_moves_month_days_within_1_to_28() {
        assert_eq!(
            by_days(&["RRULE:FREQ=MONTHLY;BYMONTHDAY=15"], 3).unwrap(),
            lines(&["RRULE:FREQ=MONTHLY;BYMONTHDAY=18"])
        );
        for (rule, days) in [
            ("RRULE:FREQ=MONTHLY;BYMONTHDAY=28", 1),
            ("RRULE:FREQ=MONTHLY;BYMONTHDAY=1", -1),
            ("RRULE:FREQ=MONTHLY;BYMONTHDAY=-1", -1),
            ("RRULE:FREQ=MONTHLY;BYMONTHDAY=31", -3),
        ] {
            assert!(refused(by_days(&[rule], days)), "{rule} {days}");
        }
        // A change of time alone keeps the day of the month.
        let master = december(&["RRULE:FREQ=MONTHLY;BYMONTHDAY=31"]);
        let later = OriginalStart::Ms(ms("2026-12-07T11:00:00-05:00"));
        assert!(shift(&master, &later, None).is_ok());
    }

    #[test]
    fn shift_refuses_monthly_start_day_past_28() {
        let master = series(
            "2026-11-27T09:00:00-05:00",
            "2026-11-27T09:15:00-05:00",
            &["RRULE:FREQ=MONTHLY;COUNT=6"],
        );
        let to = |s: &str| OriginalStart::Ms(ms(s));
        assert!(refused(shift(
            &master,
            &to("2026-11-29T09:00:00-05:00"),
            None
        )));
        assert!(shift(&master, &to("2026-11-28T09:00:00-05:00"), None).is_ok());
    }

    #[test]
    fn shift_refuses_yearly_start_day_onto_feb_29() {
        // Yearly on its start date: on February 29 it would only happen in leap years.
        let to = |s: &str| OriginalStart::Ms(ms(s));
        for rule in ["RRULE:FREQ=YEARLY;COUNT=4", "RRULE:FREQ=YEARLY;BYMONTH=2"] {
            let master = series(
                "2028-02-27T09:00:00-05:00",
                "2028-02-27T09:15:00-05:00",
                &[rule],
            );
            assert!(
                refused(shift(&master, &to("2028-02-29T09:00:00-05:00"), None)),
                "{rule}"
            );
            assert!(
                shift(&master, &to("2028-02-28T09:00:00-05:00"), None).is_ok(),
                "{rule}"
            );
            // Into March: a rule that names its month follows.
            assert_eq!(
                shift(&master, &to("2028-03-01T09:00:00-05:00"), None).unwrap(),
                [rule.replace("BYMONTH=2", "BYMONTH=3")]
            );
        }
        // Every day in February, from the 2nd on: not a rule one move can say.
        let daily = series(
            "2028-02-01T09:00:00-05:00",
            "2028-02-01T09:15:00-05:00",
            &["RRULE:FREQ=DAILY;BYMONTH=2"],
        );
        assert!(refused(shift(
            &daily,
            &to("2028-02-02T09:00:00-05:00"),
            None
        )));
        // Every quarter on the 30th: on the 31st it would skip April.
        let quarterly = series(
            "2028-01-30T09:00:00-05:00",
            "2028-01-30T09:15:00-05:00",
            &["RRULE:FREQ=YEARLY;BYMONTH=1,4,7,10"],
        );
        assert!(refused(shift(
            &quarterly,
            &to("2028-01-31T09:00:00-05:00"),
            None
        )));
        // A yearly series that already falls on February 29 can still change its time.
        let leap = series(
            "2028-02-29T09:00:00-05:00",
            "2028-02-29T09:15:00-05:00",
            &["RRULE:FREQ=YEARLY"],
        );
        assert!(shift(&leap, &to("2028-02-29T11:00:00-05:00"), None).is_ok());
    }

    #[test]
    fn shift_refuses_bysetpos() {
        assert!(refused(by_days(
            &["RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"],
            1
        )));
    }

    #[test]
    fn shift_refuses_fortnightly_days_crossing_the_week_start() {
        // Every other week on Sunday and Monday: a day later, the Sunday becomes a Monday in
        // the off week, which a two-week rule can't say.
        assert!(refused(by_days(
            &["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO"],
            1
        )));
        assert!(by_days(&["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE"], 1).is_ok());
        assert!(by_days(&["RRULE:FREQ=WEEKLY;BYDAY=SU,MO"], 1).is_ok());
    }

    #[test]
    fn shift_with_no_change_keeps_the_lines() {
        let rules = ["RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=-1"];
        assert_eq!(by_days(&rules, 0).unwrap(), lines(&rules));
    }

    #[test]
    fn shift_moves_exdates_and_until() {
        let master = series(
            "2026-11-09T09:00:00-05:00",
            "2026-11-09T09:15:00-05:00",
            &[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261222T045959Z",
                "EXDATE;TZID=America/New_York:20261116T090000,20261130T090000",
                "EXDATE:20261123T140000Z",
                "RDATE;VALUE=DATE:20261231",
            ],
        );
        let got = shift(
            &master,
            &OriginalStart::Ms(ms("2026-11-10T09:00:00-05:00")),
            None,
        )
        .unwrap();
        assert_eq!(
            got,
            lines(&[
                "RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261223T045959Z",
                "EXDATE;TZID=America/New_York:20261117T090000,20261201T090000",
                "EXDATE:20261124T140000Z",
                "RDATE;VALUE=DATE:20270101",
            ])
        );
    }

    #[test]
    fn shifted_series_keeps_its_exceptions() {
        let master = series(
            "2026-11-09T09:00:00-05:00",
            "2026-11-09T09:15:00-05:00",
            &[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6",
                "EXDATE;TZID=America/New_York:20261123T090000",
            ],
        );
        let got = all(&moved(&master, "2026-11-10T09:00:00-05:00"));
        assert_eq!(got, each_moved(&master, TimeDelta::days(1)));
        assert_eq!(got.len(), 5);
    }

    #[test]
    fn shift_time_only_moves_exdates() {
        let master = series(
            "2026-11-09T10:00:00-05:00",
            "2026-11-09T10:30:00-05:00",
            &[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6",
                "EXDATE;TZID=America/New_York:20261123T100000",
            ],
        );
        let later = moved(&master, "2026-11-09T11:00:00-05:00");
        assert_eq!(
            serde_json::from_str::<Vec<String>>(later.recurrence.as_deref().unwrap()).unwrap(),
            lines(&[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6",
                "EXDATE;TZID=America/New_York:20261123T110000",
            ])
        );
        let got = all(&later);
        assert_eq!(got, each_moved(&master, TimeDelta::hours(1)));
        assert!(!got.contains(&"2026-11-23T16:00Z".to_string()));
        assert_eq!(got.len(), 5);
    }

    #[test]
    fn shift_into_another_zone_reads_days_there() {
        // Mondays 09:00 New York to Mondays 09:00 Tokyo: in New York that's Sunday evening,
        // but the rule is read in Tokyo, so it stays on Mondays. UNTIL and the excluded
        // Monday follow the wall clock into the new zone.
        let master = series(
            "2026-11-09T09:00:00-05:00",
            "2026-11-09T09:15:00-05:00",
            &[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261222T045959Z",
                "EXDATE:20261116T140000Z",
                "EXDATE;TZID=America/New_York:20261130T090000",
            ],
        );
        let tokyo: chrono_tz::Tz = "Asia/Tokyo".parse().unwrap();
        let new_start = "2026-11-09T09:00:00+09:00";
        let at = OriginalStart::Ms(ms(new_start));
        let got = shift(&master, &at, Some(tokyo)).unwrap();
        assert_eq!(
            got,
            lines(&[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261221T145959Z",
                "EXDATE:20261116T000000Z",
                "EXDATE;TZID=America/New_York:20261129T190000",
            ])
        );
        let mut moved = with_rules(&master, &got);
        moved.time_zone = Some("Asia/Tokyo".into());
        moved.start_ms = Some(ms(new_start));
        moved.end_ms = Some(ms(new_start) + 15 * 60_000);
        assert_eq!(
            all(&moved),
            [
                "2026-11-09T00:00Z",
                "2026-11-23T00:00Z",
                "2026-12-07T00:00Z",
                "2026-12-14T00:00Z",
                "2026-12-21T00:00Z",
            ]
        );

        // A value without a zone is local to the series, so it's read in the old zone and
        // written in the new one.
        let floating = series(
            "2026-11-09T09:00:00-05:00",
            "2026-11-09T09:15:00-05:00",
            &["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20261116T090000"],
        );
        assert_eq!(
            shift(&floating, &at, Some(tokyo)).unwrap(),
            lines(&["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20261116T090000"])
        );
        // The same wall clock in another zone still rewrites values written in UTC.
        let utc = series(
            "2026-11-09T09:00:00-05:00",
            "2026-11-09T09:15:00-05:00",
            &["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20261116T140000Z"],
        );
        assert_eq!(
            shift(&utc, &at, Some(tokyo)).unwrap(),
            lines(&["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20261116T000000Z"])
        );
    }

    #[test]
    fn shift_across_dst_keeps_wall_clock() {
        // Daily at 10:00 New York; Saturday Oct 31 (EDT, 14:00Z) is excluded. A day later
        // it is Sunday Nov 1, after the clocks went back: 10:00 EST is 15:00Z.
        let master = series(
            "2026-10-28T10:00:00-04:00",
            "2026-10-28T10:30:00-04:00",
            &["RRULE:FREQ=DAILY;COUNT=7", "EXDATE:20261031T140000Z"],
        );
        let later = moved(&master, "2026-10-29T10:00:00-04:00");
        assert_eq!(
            serde_json::from_str::<Vec<String>>(later.recurrence.as_deref().unwrap()).unwrap(),
            lines(&["RRULE:FREQ=DAILY;COUNT=7", "EXDATE:20261101T150000Z"])
        );
        let got = all(&later);
        assert_eq!(got, each_moved(&master, TimeDelta::days(1)));
        assert_eq!(got.len(), 6);
    }

    #[test]
    fn shift_all_day_series_by_dates() {
        let master = all_day_series(
            "2026-11-09",
            &[
                "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261207",
                "EXDATE;VALUE=DATE:20261123",
            ],
        );
        let got = shift(&master, &OriginalStart::Date(day("2026-11-11")), None).unwrap();
        assert_eq!(
            got,
            lines(&[
                "RRULE:FREQ=WEEKLY;BYDAY=WE;UNTIL=20261209",
                "EXDATE;VALUE=DATE:20261125"
            ])
        );
        assert!(matches!(
            shift(
                &master,
                &OriginalStart::Ms(ms("2026-11-11T00:00:00Z")),
                None
            ),
            Err(CalendarError::Invalid(_))
        ));
    }

    #[test]
    fn a_local_value_in_the_skipped_hour_reads_an_hour_later() {
        let ny: chrono_tz::Tz = NY.parse().unwrap();
        assert_eq!(
            value_ms("20260308T023000", ny),
            Some(ms("2026-03-08T07:30:00Z"))
        );
    }
}
