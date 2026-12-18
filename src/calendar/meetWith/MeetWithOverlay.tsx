// The Meet with people's busy time in one Day/Week column: shading behind the events where anyone
// is busy, and a thin lane per person in their colour along the column's free right edge. It takes
// no clicks, so a press on a free time still starts an event (with them as guests).
import { type CSSProperties, useMemo } from "react";
import { dayOverlay, type DaySpan } from "./meetWith";
import { shownAnswer, useMeetWithStore } from "./meetWithStore";
import "./meetWith.css";

const at = (s: DaySpan, extra: Record<string, string | number> = {}) =>
  ({
    "--meet-start": s.start / 60,
    "--meet-hours": (s.end - s.start) / 60,
    ...extra,
  }) as CSSProperties;

export function MeetWithOverlay({ date, tz }: { date: string; tz: string }) {
  const people = useMeetWithStore((s) => s.people);
  const result = useMeetWithStore((s) => shownAnswer(s.load)?.result ?? null);
  const overlay = useMemo(() => dayOverlay(people, result, date, tz), [people, result, date, tz]);
  if (people.length === 0) return null;
  return (
    <div className="meet-overlay" aria-hidden="true" data-date={date}>
      {overlay.busy.map((s) => (
        <span key={`busy-${s.start}`} className="meet-overlay__busy" style={at(s)} />
      ))}
      {overlay.lanes.map((lane, i) =>
        lane.spans.map((s) => (
          <span
            key={`${lane.address}-${s.start}`}
            className="meet-overlay__lane"
            data-person={lane.address}
            style={at(s, { "--meet-lane": i, "--meet-color": lane.color })}
          />
        )),
      )}
    </div>
  );
}
