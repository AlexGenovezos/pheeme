// Day and Week: day headers, the all-day band, then 24 hours with a time gutter,
// staggered overlapping events, the current-time line on today, and (with weather on) the
// forecast's rain, sun or snow behind the events in the hours it's due, and the busy time of the
// people picked in Meet with.
import { type CSSProperties, useLayoutEffect, useMemo, useRef } from "react";
import type { CalendarEvent } from "../lib/tauri";
import { cx } from "../lib/utils";
import { useCalendarStore } from "./calendarStore";
import { formatDay, formatHour, wallClock, zonedMs } from "./dates";
import { createInColumn, createOnDays } from "./drag";
import { BarEvent, eventKey, TimedEventBlock, timeSpan, useCalendarLookup } from "./EventBlock";
import { layoutBand, layoutDay, MIN_EVENT_MINUTES } from "./layout";
import { MeetWithOverlay } from "./meetWith/MeetWithOverlay";
import { useWidth } from "../lib/useWidth";
import { staticPixelToken } from "../lib/staticPixelToken";
import { TaskChip, useDatedTasks } from "../tasks/DatedTasks";
import { layoutTasks } from "../tasks/gridLayout";
import { taskKey } from "../tasks/outline";
import { withoutBooked } from "../tasks/plan";
import { useNow, useToday } from "./useNow";
import { DayWeather, weatherFit } from "../weather/DayWeather";
import { type HourRun, useHourRuns } from "../weather/hourly";
import { HourWeather } from "../weather/HourWeather";
import { useWeatherMotion } from "../weather/motion";
import { columnLabel, type OtherZone, useZoneSettings } from "./zoneSettings";
import { formatGutterTime, gutterTimes, zoneShortName } from "./zones";

/** Height of one hour, in px. */
export const HOUR_PX = 48;
/** Height of one row in the all-day band, in px. */
export const BAND_ROW_PX = 26;
/** Blocks this short (minutes) show title and time on one line. */
const COMPACT_MINUTES = 45;
/** Narrower than this, an event uses tighter padding and separates its wrapped details. */
const NARROW_EVENT_PX = 64;
/** A short event puts its time beside its title; narrower than this, the time gives way. */
const COMPACT_TIME_MIN_PX = 140;
/** Four hours leave room for a headline, divider and separate when/where groups. */
const STACKED_MINUTES = 240;
/** A later card starting this far down leaves room for a title and time across the whole card. */
const TEXT_CLEAR_MINUTES = 60;
/** The narrowest a day can be for two events side by side to still read. */
export const MIN_DAY_PX = NARROW_EVENT_PX;

/** The hour labels' columns: one (--calendar-gutter-width) per zone shown. */
export function gutterWidth(columns = 1): number {
  return staticPixelToken("--calendar-gutter-width") * columns;
}

/** The other time zones the gutter shows beside `tz`: the user's, less `tz` itself. */
export function useGutterZones(tz: string): OtherZone[] {
  const zones = useZoneSettings((s) => s.zones);
  return useMemo(() => zones.filter((z) => z.zone !== tz), [zones, tz]);
}

const HOURS = Array.from({ length: 24 }, (_, h) => h);

/** A day's forecast in its header: high and low from this width, the high alone from the next, else the icon. */
const WEATHER_FULL_PX = 140;
const WEATHER_HIGH_PX = 110;

function DayHeader({
  date,
  today,
  single,
  width,
  runs,
  onEnter,
}: {
  date: string;
  today: boolean;
  single: boolean;
  /** The day's width in px (Infinity before it's measured). */
  width: number;
  /** The day's weather in its hours, for the forecast's words. */
  runs: HourRun[] | undefined;
  /** The pointer moved into the header. */
  onEnter: () => void;
}) {
  return (
    <div
      className={cx("cal-grid__day-head", today && "cal-grid__day-head--today")}
      role="columnheader"
      onPointerEnter={onEnter}
    >
      <span className="cal-grid__weekday">{formatDay(date, { weekday: "short" })}</span>
      <button
        type="button"
        className="cal-grid__date"
        aria-label={formatDay(date, { weekday: "long", month: "long", day: "numeric" })}
        aria-current={today ? "date" : undefined}
        disabled={single}
        onClick={() => useCalendarStore.getState().goTo(date, "day")}
      >
        {Number(date.slice(8))}
      </button>
      <DayWeather
        date={date}
        fit={weatherFit(width, WEATHER_FULL_PX, WEATHER_HIGH_PX)}
        runs={runs}
      />
    </div>
  );
}

function NowIndicator({ tz }: { tz: string }) {
  const { minutes } = wallClock(useNow(), tz);
  return (
    <div className="cal-grid__now" style={{ top: (minutes / 60) * HOUR_PX }} aria-hidden="true" />
  );
}

export function TimeGrid({
  days,
  tz,
  events,
}: {
  days: string[];
  tz: string;
  /** `null` while the first read is under way. */
  events: CalendarEvent[] | null;
}) {
  const lookup = useCalendarLookup();
  const today = useToday(tz);
  const scrollRef = useRef<HTMLDivElement>(null);
  const list = useMemo(() => events ?? [], [events]);

  const band = useMemo(() => layoutBand(list, days, tz), [list, days, tz]);
  const tasks = useDatedTasks(days);
  // A task booked on a day shows as its block there, not as a chip too.
  const taskBand = useMemo(
    () => layoutTasks(withoutBooked(tasks ?? [], list, tz), days, band),
    [tasks, list, tz, days, band],
  );
  const bandRows = [...band, ...taskBand].reduce((n, s) => Math.max(n, s.row + 1), 0);
  const columns = useMemo(() => days.map((d) => layoutDay(list, d, tz)), [list, days, tz]);
  const runs = useHourRuns(tz, today);
  const motion = useWeatherMotion(days);
  // Each day's width, for events too narrow for more than a few letters of their title.
  const bodyRef = useRef<HTMLDivElement>(null);
  const bodyWidth = useWidth(bodyRef);
  const others = useGutterZones(tz);
  const dayWidth =
    bodyWidth > 0 ? (bodyWidth - gutterWidth(1 + others.length)) / days.length : Infinity;
  // The other zones' hour labels, for today when it's on screen (DST can differ across a week).
  const gutterDay = days.includes(today) ? today : days[0];
  const gutterNoon = zonedMs(gutterDay, 12 * 60, tz);
  const otherHours = useMemo(
    () => others.map((z) => gutterTimes(gutterDay, tz, z.zone).map(formatGutterTime)),
    [others, gutterDay, tz],
  );

  // Open scrolled to the working day (an hour before now, when today is on screen), or to a pinned invitation.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const now = wallClock(Date.now(), tz);
    const showsToday = days.includes(now.date);
    const reveal = useCalendarStore.getState().reveal;
    const minutes =
      reveal !== null
        ? Math.max(0, reveal - 60)
        : showsToday
          ? Math.max(0, now.minutes - 60)
          : 8 * 60;
    el.scrollTop = (minutes / 60) * HOUR_PX;
    // Only when the view opens; moving between weeks keeps the scroll position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const style = {
    "--cal-days": days.length,
    "--cal-hour-h": `${HOUR_PX}px`,
    "--cal-band-row-h": `${BAND_ROW_PX}px`,
    "--cal-band-rows": Math.max(1, bandRows),
  } as CSSProperties;

  return (
    <div
      className="cal-grid"
      style={style}
      role="grid"
      aria-label="Calendar"
      // Held invisible for the first (local) read, so the all-day band doesn't grow under the user.
      data-loading={events === null || tasks === null || undefined}
    >
      <div className="cal-grid__head" role="row">
        {others.length === 0 ? (
          <div className="cal-grid__gutter cal-grid__zone" title={tz}>
            {zoneShortName(tz, gutterNoon)}
          </div>
        ) : (
          // The other zones to the left of the calendar's own, which stays beside the days.
          <div className="cal-grid__gutter cal-grid__zone cal-grid__zone--multi">
            {others.map((z) => (
              <span key={z.zone} className="cal-grid__zone-label" title={z.zone}>
                {columnLabel(z, gutterNoon)}
              </span>
            ))}
            <span className="cal-grid__zone-label" title={tz}>
              {zoneShortName(tz, gutterNoon)}
            </span>
          </div>
        )}
        {days.map((d) => (
          <DayHeader
            key={d}
            date={d}
            today={d === today}
            single={days.length === 1}
            width={dayWidth}
            runs={runs[d]}
            onEnter={() => motion.enter(d)}
          />
        ))}
      </div>
      <div className="cal-grid__band" role="row" aria-label="All-day events">
        <div className="cal-grid__gutter" />
        <div className="cal-grid__band-cells">
          {days.map((d, i) => (
            <div
              key={d}
              className="cal-grid__band-cell"
              style={{ gridColumn: i + 1 }}
              data-cal-drop="day"
              data-date={d}
              onPointerDown={(e) => createOnDays(e, d)}
            />
          ))}
          {band.map((s) => (
            <BarEvent
              key={eventKey(s.event)}
              event={s.event}
              calendar={lookup(s.event)}
              when={s.event.allDay ? "all day" : timeSpan(s.event, tz)}
              continuesBefore={s.continuesBefore}
              continuesAfter={s.continuesAfter}
              style={{ gridColumn: `${s.start + 1} / span ${s.span}`, gridRow: s.row + 1 }}
            />
          ))}
          {taskBand.map((s) => (
            <TaskChip
              key={taskKey(s.task)}
              task={s.task}
              style={{ gridColumn: s.start + 1, gridRow: s.row + 1 }}
            />
          ))}
        </div>
      </div>
      <div className="cal-grid__scroll" ref={scrollRef}>
        <div className="cal-grid__body" ref={bodyRef}>
          <div className="cal-grid__gutter cal-grid__hours" aria-hidden="true">
            {HOURS.map((h) => (
              <span key={h} className="cal-grid__hour" style={{ top: h * HOUR_PX }}>
                {h === 0 ? "" : formatHour(h)}
              </span>
            ))}
            {otherHours.map((labels, i) =>
              labels.map((label, h) =>
                h === 0 ? null : (
                  <span
                    key={`${others[i].zone}-${h}`}
                    className="cal-grid__hour cal-grid__hour--other"
                    style={
                      {
                        top: h * HOUR_PX,
                        "--cal-zone-col": others.length - i,
                      } as CSSProperties
                    }
                  >
                    {label}
                  </span>
                ),
              ),
            )}
          </div>
          {days.map((d, i) => (
            <div
              key={d}
              className={cx("cal-grid__column", d === today && "cal-grid__column--today")}
              role="gridcell"
              aria-label={formatDay(d, { weekday: "long", month: "long", day: "numeric" })}
              data-cal-drop="time"
              data-date={d}
              style={
                {
                  "--cal-day-layers": columns[i].reduce((n, b) => Math.max(n, b.columns), 0),
                } as CSSProperties
              }
              onPointerDown={(e) => createInColumn(e, d, tz)}
              onPointerEnter={() => motion.enter(d)}
            >
              <HourWeather runs={runs[d]} date={d} playing={motion.playing.has(d)} />
              <MeetWithOverlay date={d} tz={tz} />
              {columns[i].map((b) => {
                const shown = Math.max(b.end - b.start, MIN_EVENT_MINUTES);
                const eventWidth = dayWidth * b.contentWidth;
                // The block widens its text to the whole card when it fits above a later card
                // overlapping it, so a slim uncovered strip alone doesn't make it narrow.
                const textWidth =
                  b.clearMinutes >= TEXT_CLEAR_MINUTES ? dayWidth * b.width : eventWidth;
                return (
                  <TimedEventBlock
                    key={eventKey(b.event)}
                    event={b.event}
                    calendar={lookup(b.event)}
                    tz={tz}
                    compact={shown < COMPACT_MINUTES}
                    clearHeight={(b.clearMinutes / 60) * HOUR_PX}
                    stacked={shown >= STACKED_MINUTES && eventWidth < COMPACT_TIME_MIN_PX}
                    narrow={
                      textWidth < (shown < COMPACT_MINUTES ? COMPACT_TIME_MIN_PX : NARROW_EVENT_PX)
                    }
                    style={
                      {
                        top: (b.start / 60) * HOUR_PX,
                        height: (shown / 60) * HOUR_PX,
                        left: `${b.left * 100}%`,
                        // Keep a sliver free at the day's right edge for clicking the grid behind.
                        width: `calc(${b.width * 100}% - ${
                          b.column + b.span === b.columns ? "var(--space-2)" : "var(--space-0-5)"
                        })`,
                        "--cal-event-layer": b.column + 1,
                        "--cal-event-content-width":
                          b.contentWidth < b.width
                            ? `calc(${(b.contentWidth / b.width) * 100}% - var(--space-0-5))`
                            : "100%",
                      } as CSSProperties
                    }
                  />
                );
              })}
              {d === today && <NowIndicator tz={tz} />}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
