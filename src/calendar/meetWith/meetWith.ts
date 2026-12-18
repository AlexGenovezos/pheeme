// "Meet with": the people picked in the calendar sidebar, whose busy time (Google's free/busy, never
// their events) is drawn over the Day and Week grid, so a click on a free time makes an event with
// them as guests. The rules here are pure: who may be added, where each busy stretch sits in a day
// column, what the sidebar says about each person, and who is busy at a proposed time.
// Times are UTC ms, days `YYYY-MM-DD` in the calendar's time zone.
import { isValidAddress, recipientLabel } from "../../compose/recipients";
import type {
  AvailabilityResult,
  BusyInterval,
  EmailAddress,
  PersonAvailability,
} from "../../lib/tauri";
import { mergeBusy } from "../availability";
import { addDays, wallClock, zonedMs } from "../dates";

/** At most this many people at once: one lane each fits the grid's free edge. */
export const MAX_PEOPLE = 4;
/** Each person's colour, by the order they were added (the account palette, away from blue). */
const PERSON_COLORS = [5, 4, 7, 3] as const;
/** "Find a time" looks for this long a meeting. */
export const FIND_MINUTES = 30;

const DAY_MINUTES = 24 * 60;

export const personColor = (index: number): string =>
  `var(--color-account-${PERSON_COLORS[index % PERSON_COLORS.length]})`;

/**
 * `people` with `more` added, and what to say about any left out: addresses that aren't one,
 * the account itself (already "you"), people already there, and any past `MAX_PEOPLE`.
 */
export function addPeople(
  people: EmailAddress[],
  more: EmailAddress[],
  self: string | null,
): { people: EmailAddress[]; note: string | null } {
  const out = [...people];
  const notes: string[] = [];
  const has = (a: string) => out.some((p) => p.address.toLowerCase() === a.toLowerCase());
  for (const person of more) {
    const address = person.address.trim();
    if (!isValidAddress(address)) notes.push(`“${address}” isn't an email address.`);
    else if (self && address.toLowerCase() === self.toLowerCase())
      notes.push("Your own busy time is already on the calendar.");
    else if (has(address)) continue;
    else if (out.length >= MAX_PEOPLE) notes.push(`Up to ${MAX_PEOPLE} people at a time.`);
    else out.push({ name: person.name?.trim() || null, address });
  }
  return { people: out, note: notes[0] ?? null };
}

/** `[fromMs, toMs)` covering `days` (consecutive, in order) in `tz`. */
export const daysRange = (days: string[], tz: string) => ({
  fromMs: zonedMs(days[0], 0, tz),
  toMs: zonedMs(addDays(days[days.length - 1], 1), 0, tz),
});

/** What Google said about `address`, if the result has them. */
export const personIn = (
  result: AvailabilityResult | null,
  address: string,
): PersonAvailability | null =>
  result?.guests.find((g) => g.email.toLowerCase() === address.toLowerCase()) ?? null;

/** A busy stretch inside one day column, in minutes past its midnight. */
export interface DaySpan {
  start: number;
  end: number;
}

/** The part of `b` on `date` in `tz` as minutes (the wall clock, as events are placed); null if none. */
export function spanOnDay(b: BusyInterval, date: string, tz: string): DaySpan | null {
  const dayStart = zonedMs(date, 0, tz);
  const dayEnd = zonedMs(addDays(date, 1), 0, tz);
  if (b.endMs <= dayStart || b.startMs >= dayEnd || b.endMs <= b.startMs) return null;
  const start = b.startMs <= dayStart ? 0 : wallClock(b.startMs, tz).minutes;
  const end = b.endMs >= dayEnd ? DAY_MINUTES : wallClock(b.endMs, tz).minutes;
  return end > start ? { start, end } : null;
}

/** One person's busy time on a day, for their lane. */
export interface Lane {
  address: string;
  color: string;
  spans: DaySpan[];
}

/**
 * The overlay for one day column: everyone's known busy time merged (`busy`, the shaded bands),
 * and each person's own (`lanes`, in the order added, with their colour). People whose
 * availability isn't known have a lane with nothing in it: no shading claims they're free.
 */
export function dayOverlay(
  people: EmailAddress[],
  result: AvailabilityResult | null,
  date: string,
  tz: string,
): { busy: DaySpan[]; lanes: Lane[] } {
  const known = people.map((p) => {
    const person = personIn(result, p.address);
    return person?.status === "known" ? person.busy : [];
  });
  const on = (list: BusyInterval[]) =>
    list.map((b) => spanOnDay(b, date, tz)).filter((s): s is DaySpan => s !== null);
  return {
    busy: on(mergeBusy(known)),
    lanes: people.map((p, i) => ({
      address: p.address,
      color: personColor(i),
      spans: on(known[i]),
    })),
  };
}

/** The sidebar's word on a person over the days shown: null while unknown (loading or failed). */
export function personSummary(
  person: PersonAvailability | null,
  fromMs: number,
  toMs: number,
): string | null {
  if (!person) return null;
  if (person.status === "unknown") return "Not shared";
  const count = person.busy.filter((b) => b.startMs < toMs && b.endMs > fromMs).length;
  return count === 0 ? "Free" : `${count} busy`;
}

/**
 * What the quick-create popover says about `[startMs, endMs)` with these guests: who of them is
 * busy then, whose availability isn't known, or that everyone is free. Null without an answer
 * that covers the time (still loading, or another week).
 */
export function clashNote(
  people: EmailAddress[],
  answer: { result: AvailabilityResult; fromMs: number; toMs: number } | null,
  startMs: number,
  endMs: number,
): string | null {
  if (!answer || people.length === 0) return null;
  if (startMs < answer.fromMs || endMs > answer.toMs) return null;
  const { result } = answer;
  const busy: string[] = [];
  const unknown: string[] = [];
  for (const p of people) {
    const person = personIn(result, p.address);
    if (person?.status !== "known") unknown.push(recipientLabel(p));
    else if (person.busy.some((b) => b.startMs < endMs && b.endMs > startMs))
      busy.push(recipientLabel(p));
  }
  if (busy.length > 0) return `${listOf(busy)} ${busy.length === 1 ? "is" : "are"} busy then.`;
  if (unknown.length > 0) return `${listOf(unknown)}: availability not shared.`;
  return people.length === 1 ? "They're free then." : "Everyone's free then.";
}

/** "Ana", "Ana and Ben", "Ana, Ben and Cy". */
function listOf(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
