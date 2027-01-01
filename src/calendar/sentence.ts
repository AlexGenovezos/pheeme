// Quick add, the parts with no React in them: a sentence like "Lunch with Sam Friday at noon at
// Joe's /work" read into an event (or, after "todo", a task). Rules and chrono-node only, no AI:
// the date and time, a repeat ("every other Tue", "daily until Dec 1"), a length ("for 30 min"),
// the place ("at …"), the people ("with …", looked up in contacts by the caller) and a calendar
// or task list ("/work"). The title is what's left, people's names included.
import * as chrono from "chrono-node";
import { addDays, wallClock, weekday, zonedMs } from "./dates";
import { type RepeatRule, WEEKDAYS } from "./eventForm";
import type { FoundTime } from "./fromEmail";
import { offsetMinutes } from "./zones";

export type SpanKind = "task" | "template" | "time" | "repeat" | "place" | "guest" | "calendar";
/** A part of the sentence that was read as something: `[start, end)` in the text. */
export interface Span {
  kind: SpanKind;
  start: number;
  end: number;
}

/** A name or address after "with". */
export interface Person {
  text: string;
  /** Set when an email address was typed. */
  address: string | null;
  /**
   * The name with the uncapitalised word after it ("mike murray"), when that word may be a
   * surname. The caller looks it up and passes `fullNames` to take it when contacts know it.
   */
  full: string | null;
}

/** Somewhere the sentence can go with `/name`: a calendar, or a task list for tasks. */
export interface Target {
  key: string;
  name: string;
}

export interface QuickAdd {
  kind: "event" | "task";
  title: string;
  spans: Span[];
  /** When, if the sentence says; null leaves it to the caller. A task uses only the date. */
  when: FoundTime | null;
  repeat: RepeatRule | null;
  place: string;
  people: Person[];
  /** The `Target` key `/name` picked. */
  target: string | null;
  /** The length "for 30 min" asked for (ms), also when the time is left to the caller. */
  length: number | null;
  /** Whether the sentence gave the event's length: "for 30 min", or an end ("2-3pm"). */
  lengthSaid: boolean;
  /** The `Target` key of the template whose name starts the sentence ("gym tomorrow at 7"). */
  template: string | null;
}

const HOUR = 60 * 60_000;
const pad = (n: number) => String(n).padStart(2, "0");

/** "task" and "reminder" need a separator or "to": events are called "Task force" and "Reminder call". */
const TASK_RE =
  /^\s*(?:(?:todo|to-do|to do|remind me to)\b[\s:–—-]*|(?:task|reminder)(?:\s*:\s*|\s*[–—-]+\s+|\s+to\s+))/i;
const TARGET_RE = /(?:^|\s)(\/([^\s/]+))\s*$/;

const WEEKDAY =
  "(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)s?";
const DAY_LIST = `${WEEKDAY}(?:\\s*(?:,|&|\\+|\\band\\b)\\s*${WEEKDAY})*`;
const EVERY_RE = new RegExp(
  `\\b(?:every|each)\\s+(?:(other|second|third|\\d+)\\s+)?(weekdays?|days?|weeks?|months?|years?|${DAY_LIST})\\b`,
  "i",
);
const SIMPLE_RE =
  /\b(daily|weekly|monthly|yearly|annually|fortnightly|biweekly|bi-weekly|weekdays)\b/i;
const DURATION_RE =
  /\bfor\s+(an?|one|half an?|\d+(?:\.\d+)?)\s*(?:(?:hours?|hrs?|h)(?:(\s+and\s+a\s+half)|\s*(?:and\s+)?(\d+)\s*(?:minutes?|mins?|m))?|(minutes?|mins?|m))\b/i;
const UNTIL_RE = /(?:^|[\s,])((?:until|till|til|through|thru|ending)\s+)/gi;
const TIMES_RE = /(?:^|\s)((?:for\s+)?(\d+)\s+times)\b/i;

/** Words after "with" that aren't someone to look up. */
const NOT_PEOPLE = new Set([
  "a",
  "an",
  "the",
  "me",
  "my",
  "our",
  "us",
  "you",
  "your",
  "them",
  "him",
  "her",
  "everyone",
  "everybody",
  "all",
  "at",
  "about",
  "on",
  "to",
  "re",
  "for",
]);

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The weekday code (`MO`…`SU`) of a weekday word. */
function weekdayCode(word: string): string {
  const w = word.toLowerCase();
  return WEEKDAYS.find((c) => w.startsWith(c.toLowerCase())) ?? "MO";
}

/** The target `/token` names: an exact name first, else the first that starts with it. */
export function matchTarget(token: string, targets: Target[]): Target | null {
  const t = normalize(token);
  if (!t) return null;
  return (
    targets.find((x) => normalize(x.name) === t) ??
    targets.find((x) => normalize(x.name).startsWith(t)) ??
    null
  );
}

interface RepeatFound {
  spans: Span[];
  freq: RepeatRule["freq"];
  interval: number;
  byDay: string[];
  until: string | null;
  count: number | null;
}

/** "every other Tue", "daily", "weekdays", with "until …" or "5 times" right after. */
function findRepeat(
  text: string,
  masked: string,
  ref: chrono.ParsingReference,
): RepeatFound | null {
  const every = EVERY_RE.exec(masked);
  const simple = SIMPLE_RE.exec(masked);
  const m = every && (!simple || every.index <= simple.index) ? every : simple;
  if (!m) return null;
  let freq: RepeatRule["freq"] = "WEEKLY";
  let interval = 1;
  let byDay: string[] = [];
  if (m === every) {
    const n = (m[1] ?? "").toLowerCase();
    interval = n === "other" || n === "second" ? 2 : n === "third" ? 3 : Number(n) || 1;
    const unit = m[2].toLowerCase();
    if (/^weekdays?$/.test(unit)) byDay = ["MO", "TU", "WE", "TH", "FR"];
    else if (/^days?$/.test(unit)) freq = "DAILY";
    else if (/^weeks?$/.test(unit)) freq = "WEEKLY";
    else if (/^months?$/.test(unit)) freq = "MONTHLY";
    else if (/^years?$/.test(unit)) freq = "YEARLY";
    else byDay = [...new Set(unit.match(new RegExp(WEEKDAY, "gi"))!.map(weekdayCode))];
  } else {
    const word = m[1].toLowerCase();
    if (word === "daily") freq = "DAILY";
    else if (word === "monthly") freq = "MONTHLY";
    else if (word === "yearly" || word === "annually") freq = "YEARLY";
    else if (word === "weekdays") byDay = ["MO", "TU", "WE", "TH", "FR"];
    else if (word !== "weekly") interval = 2;
  }
  const end = m.index + m[0].length;
  let until: string | null = null;
  let count: number | null = null;
  const spans: Span[] = [];
  // The limit can come anywhere: "daily until Dec 1", "every Tue at 10 until Dec 1", "5 times".
  const others = masked.slice(0, m.index) + " ".repeat(m[0].length) + masked.slice(end);
  const times = TIMES_RE.exec(others);
  for (const u of others.matchAll(UNTIL_RE)) {
    // Only the day: "until Dec 1 at 7am" ends on Dec 1, and each one is at 7.
    const from = u.index + u[0].length;
    const after = text.slice(from);
    const stop = /\s+(?:at|from|@|until|till|through)\s/i.exec(after);
    const found = chrono.parse(stop ? after.slice(0, stop.index) : after, ref, {
      forwardDate: true,
    })[0];
    // A time alone ("from 2pm until 5pm") is when each one ends, not the last day.
    if (found && found.index === 0 && (hasDay(found.start) || !found.start.isCertain("hour"))) {
      const c = found.start;
      until = `${c.get("year")}-${pad(c.get("month") ?? 1)}-${pad(c.get("day") ?? 1)}`;
      const start = from - u[1].length;
      spans.push({ kind: "repeat", start, end: from + found.text.length });
      break;
    }
  }
  if (!until && times) {
    count = Number(times[2]);
    const start = times.index + times[0].indexOf(times[1]);
    spans.push({ kind: "repeat", start, end: start + times[1].length });
  }
  spans.push({ kind: "repeat", start: m.index, end });
  return { spans, freq, interval, byDay, until, count };
}

/** Blank out `spans` (keeping every index where it was), so later rules don't read them again. */
function mask(text: string, spans: Span[]): string {
  let out = text;
  for (const s of spans)
    out = out.slice(0, s.start) + " ".repeat(s.end - s.start) + out.slice(s.end);
  return out;
}

/** The length "for 30 min", "for 1 hour 30 min" or "for an hour and a half" asks for, in ms. */
function durationMs(m: RegExpExecArray): number {
  const n = m[1].toLowerCase();
  const amount = /^half/.test(n) ? 0.5 : /^(an?|one)$/.test(n) ? 1 : Number(n);
  if (m[4]) return amount * 60_000;
  return (amount + (m[2] ? 0.5 : 0)) * HOUR + Number(m[3] ?? 0) * 60_000;
}

/** Whether `text` has the hour as "06:30", a 24-hour clock's morning. */
const on24Hours = (c: chrono.ParsedComponents, text: string) =>
  new RegExp(`(?:^|[^\\d:])0${c.get("hour")}:`).test(text);

/** A 24-hour clock's evening to morning: "18:00-06:00". */
const OVERNIGHT_RE =
  /(?:1[3-9]|2[0-3]):\d\d\s*(?:to|until|till|[-–~])\s*0\d:\d\d(?!\s*[ap]\.?m?\b)/i;

/** The hour chrono read, with "at 2" read as 2 PM: 1–7 without AM/PM is afternoon, as people mean it. */
function hourOf(c: chrono.ParsedComponents, text: string): number {
  const hour = c.get("hour") ?? 0;
  const afternoon = !c.isCertain("meridiem") && hour >= 1 && hour <= 7 && !on24Hours(c, text);
  return afternoon ? hour + 12 : hour;
}

const hasDay = (c: chrono.ParsedComponents) =>
  c.isCertain("day") || c.isCertain("weekday") || c.isCertain("month");
const dateOfComponents = (c: chrono.ParsedComponents) =>
  `${c.get("year")}-${pad(c.get("month") ?? 1)}-${pad(c.get("day") ?? 1)}`;

/** Whether `text`'s range names `date` as its end's own day ("Nov 12 10:00 to Nov 13 2:00"). */
const namesEndDay = (text: string, date: string, ref: chrono.ParsingReference) =>
  [...text.matchAll(/\b(?:to|until|till|through)\b|[-–~]/gi)].some((m) => {
    const end = chrono.parse(text.slice(m.index + m[0].length), ref, { forwardDate: true })[0];
    return end && hasDay(end.start) && dateOfComponents(end.start) === date;
  });

/** The instant of a day and time chrono read, in `tz` unless the text named a zone ("3pm EST"). */
function instant(c: chrono.ParsedComponents, date: string, minutes: number, tz: string): number {
  if (c.isCertain("timezoneOffset")) {
    const offset = c.get("timezoneOffset") ?? 0;
    const [y, m, d] = date.split("-").map(Number);
    return Date.UTC(y, m - 1, d) + (minutes - offset) * 60_000;
  }
  return zonedMs(date, minutes, tz);
}

/**
 * Read `text` as of `now` in `tz`. `targets` are what `/name` can pick: calendars, or task lists
 * when `taskTargets` is given and the sentence starts with "todo".
 */
export function parseQuickAdd(
  text: string,
  opts: {
    now: number;
    tz: string;
    targets: Target[];
    taskTargets?: Target[];
    /** Whether a person's `full` name is someone; when it is, that's the person. */
    fullNames?: (full: string) => boolean;
    /** Event templates, by name: one whose name starts the sentence fills in the event. */
    templates?: Target[];
  },
): QuickAdd {
  const { now, tz } = opts;
  const spans: Span[] = [];
  const ref: chrono.ParsingReference = { instant: new Date(now), timezone: offsetMinutes(now, tz) };

  const task = TASK_RE.exec(text);
  const kind = task && task[0].trim() ? "task" : "event";
  if (kind === "task") spans.push({ kind: "task", start: 0, end: task![0].length });

  let template: string | null = null;
  const named = kind === "event" ? matchTemplate(text, opts.templates ?? []) : null;
  if (named) {
    template = named.key;
    spans.push({ kind: "template", start: named.start, end: named.end });
  }

  let target: string | null = null;
  const t = TARGET_RE.exec(text);
  if (t) {
    const found = matchTarget(t[2], kind === "task" ? (opts.taskTargets ?? []) : opts.targets);
    if (found) {
      target = found.key;
      const start = t.index + t[0].indexOf(t[1]);
      spans.push({ kind: "calendar", start, end: start + t[1].length });
    }
  }

  const repeat = kind === "event" ? findRepeat(text, mask(text, spans), ref) : null;
  if (repeat) spans.push(...repeat.spans);

  let length: number | null = null;
  let lengthSaid = false;
  const d = kind === "event" ? DURATION_RE.exec(mask(text, spans)) : null;
  if (d) {
    length = durationMs(d);
    lengthSaid = true;
    spans.push({ kind: "time", start: d.index, end: d.index + d[0].length });
  }

  // The date and time: the first thing chrono reads, with a time or day said apart from it
  // ("Friday lunch at noon") filled in from the next.
  const results = chrono
    .parse(mask(text, spans), ref, { forwardDate: true })
    .filter((r) => !/^(now|right now|currently)$/i.test(r.text.trim()));
  const first = results[0];
  const timed = first?.start.isCertain("hour")
    ? first
    : results.find((r) => r.start.isCertain("hour") && !hasDay(r.start));
  const dated = first && hasDay(first.start) ? first : results.find((r) => hasDay(r.start));
  for (const r of new Set([timed, dated]))
    if (r) spans.push({ kind: "time", start: r.index, end: r.index + r.text.length });

  const today = wallClock(now, tz).date;
  const repeatDays = repeat?.byDay ?? [];
  let when: FoundTime | null = null;
  if (timed) {
    const c = timed.start;
    let minutes = hourOf(c, timed.text) * 60 + (c.get("minute") ?? 0);
    // "9 to 5pm": chrono gives the start the end's PM too, but 9 PM is after 5.
    const lent = !c.isCertain("meridiem") && (c.get("hour") ?? 0) > 12 && timed.end;
    if (lent && lent.isCertain("meridiem")) {
      const last = (lent.get("hour") ?? 0) * 60 + (lent.get("minute") ?? 0);
      if (minutes >= last) minutes -= 12 * 60;
    }
    let date: string;
    if (dated) date = dateOfComponents(dated.start);
    else {
      // A time alone: the next time it comes round (on a repeat's day, if it names days).
      date = today;
      for (let i = 0; i < 14; i++) {
        const day = addDays(today, i);
        const fits = !repeatDays.length || repeatDays.includes(WEEKDAYS[weekday(day)]);
        if (fits && instant(c, day, minutes, tz) > now) {
          date = day;
          break;
        }
      }
    }
    const start = instant(c, date, minutes, tz);
    let end = start + (length ?? HOUR);
    if (length === null && timed.end?.isCertain("hour")) {
      const e = timed.end;
      let endMinutes = (e.get("hour") ?? 0) * 60 + (e.get("minute") ?? 0);
      // "18:00-06:00": chrono gives the end the start's PM too.
      if (endMinutes >= 13 * 60 && OVERNIGHT_RE.test(timed.text)) endMinutes -= 12 * 60;
      // With a day named, chrono puts "9 to 5" past midnight, on the day after: not a day to keep.
      const said = e.isCertain("day") ? dateOfComponents(e) : date;
      const ownDay =
        said !== date && (said !== addDays(date, 1) || namesEndDay(timed.text, said, ref));
      const endDate = ownDay ? said : date;
      let at = instant(e, endDate, endMinutes, tz);
      // "2-3" or "9 to 5" with no AM/PM: the end follows the start into the afternoon. Chrono is
      // sure a bare 12 is noon; after "10pm to" it's midnight.
      const halfDay = e.isCertain("meridiem")
        ? /(?:to|until|till|[-–~])\s*12(?!\s*(?:[ap:\d.]|noon))/i.test(timed.text)
        : !on24Hours(e, timed.text);
      if (at <= start && halfDay) at = Math.max(at, instant(e, endDate, endMinutes + 12 * 60, tz));
      // "11pm to 1": past midnight, the next day.
      if (at <= start && !ownDay) at = instant(e, addDays(endDate, 1), endMinutes, tz);
      if (at > start) {
        end = at;
        lengthSaid = true;
      }
    }
    when = { allDay: false, start, end };
  } else if (dated) {
    const date = dateOfComponents(dated.start);
    const last = dated.end && hasDay(dated.end) ? dateOfComponents(dated.end) : date;
    when = { allDay: true, date, lastDate: last >= date ? last : date };
  } else if (repeatDays.length) {
    // "every Tue": all day on the next one.
    for (let i = 0; i < 7; i++) {
      const day = addDays(today, i);
      if (repeatDays.includes(WEEKDAYS[weekday(day)])) {
        when = { allDay: true, date: day, lastDate: day };
        break;
      }
    }
  }

  let rule: RepeatRule | null = null;
  if (repeat) {
    const startDate = when ? (when.allDay ? when.date : wallClock(when.start, tz).date) : today;
    rule = {
      freq: repeat.freq,
      interval: repeat.interval,
      byDay:
        repeat.freq === "WEEKLY"
          ? repeatDays.length
            ? repeatDays
            : when
              ? [WEEKDAYS[weekday(startDate)]]
              : [] // No day yet: the caller's start day (QuickAdd fills it in).
          : [],
      ends: repeat.until
        ? { kind: "on", date: repeat.until }
        : repeat.count
          ? { kind: "after", count: repeat.count }
          : { kind: "never" },
    };
  }

  // What's left, piece by piece: the place after "at" and the people after "with".
  let place = "";
  const people: Person[] = [];
  if (kind === "event") {
    for (const seg of segments(text, spans)) {
      if (!place) {
        const found = findPlace(seg.text);
        if (found) {
          place = found.place;
          spans.push({ kind: "place", start: seg.start + found.start, end: seg.start + found.end });
        }
      }
      for (const p of findPeople(seg.text, opts.fullNames)) {
        if (people.some((x) => x.text.toLowerCase() === p.text.toLowerCase())) continue;
        people.push({ text: p.text, address: p.address, full: p.full });
        spans.push({ kind: "guest", start: seg.start + p.start, end: seg.start + p.end });
      }
    }
  }

  spans.sort((a, b) => a.start - b.start);
  return {
    kind,
    title: titleOf(text, spans),
    spans,
    when,
    repeat: rule,
    place,
    people,
    target,
    length,
    lengthSaid,
    template,
  };
}

/**
 * The template whose name starts the sentence, ignoring capitals: whole words only ("gym" starts
 * "Gym tomorrow" but not "Gymnastics"), the longest name when several fit.
 */
export function matchTemplate(
  text: string,
  templates: Target[],
): { key: string; start: number; end: number } | null {
  const start = text.length - text.trimStart().length;
  const rest = text.slice(start).toLowerCase();
  let best: { key: string; start: number; end: number } | null = null;
  for (const t of templates) {
    const name = t.name.trim().toLowerCase();
    if (!name || !rest.startsWith(name)) continue;
    const after = rest.charAt(name.length);
    if (after && !/[\s,.;:!?]/.test(after)) continue;
    if (!best || name.length > best.end - best.start)
      best = { key: t.key, start, end: start + name.length };
  }
  return best;
}

/** The runs of text no rule has read yet (people's names aside). */
function segments(text: string, spans: Span[]): { start: number; text: string }[] {
  const taken = spans.filter((s) => s.kind !== "guest").sort((a, b) => a.start - b.start);
  const out: { start: number; text: string }[] = [];
  let at = 0;
  for (const s of taken) {
    if (s.start > at) out.push({ start: at, text: text.slice(at, s.start) });
    at = Math.max(at, s.end);
  }
  if (at < text.length) out.push({ start: at, text: text.slice(at) });
  return out;
}

/** "at Joe's" (or "@ Joe's"), up to "with" or the end of the run. */
function findPlace(seg: string): { place: string; start: number; end: number } | null {
  const m = /(?:^|\s)((?:at|@)\s+)(?=\S)/i.exec(seg);
  if (!m) return null;
  const start = m.index + m[0].indexOf(m[1]);
  const from = start + m[1].length;
  const stop = /\s+with\s+/i.exec(seg.slice(from));
  let end = stop ? from + stop.index : seg.length;
  while (end > from && /[\s,.;:!?]/.test(seg[end - 1])) end--;
  if (end <= from) return null;
  return { place: seg.slice(from, end), start, end };
}

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>.]+/;
const NAME_RE = /^[\p{L}][\p{L}\p{M}'’-]*/u;
const SURNAME_RE = /^\s+(\p{Lu}[\p{L}\p{M}'’-]*)/u;
const NEXT_WORD_RE = /^\s+([\p{L}][\p{L}\p{M}'’-]*)/u;
const JOIN_RE = /^\s*(?:,|&|\+|\band\b)\s*/i;

/**
 * The people after "with": names or addresses. A capitalised word after a first name is its
 * surname; an uncapitalised one ("mike murray") only when `fullNames` knows the two together.
 */
function findPeople(
  seg: string,
  fullNames?: (full: string) => boolean,
): (Person & { start: number; end: number })[] {
  const out: (Person & { start: number; end: number })[] = [];
  const re = /\bwith\s+/gi;
  for (let m = re.exec(seg); m; m = re.exec(seg)) {
    let at = m.index + m[0].length;
    for (;;) {
      const rest = seg.slice(at);
      const email = EMAIL_RE.exec(rest);
      let len = 0;
      let address: string | null = null;
      let full: string | null = null;
      if (email) {
        len = email[0].length;
        address = email[0];
      } else {
        const name = NAME_RE.exec(rest);
        if (!name || NOT_PEOPLE.has(name[0].toLowerCase())) break;
        len = name[0].length;
        const surname = SURNAME_RE.exec(rest.slice(len));
        const next = NEXT_WORD_RE.exec(rest.slice(len));
        if (surname && !NOT_PEOPLE.has(surname[1].toLowerCase())) len += surname[0].length;
        else if (next && !NOT_PEOPLE.has(next[1].toLowerCase()) && !/^and$/i.test(next[1])) {
          full = rest.slice(0, len + next[0].length);
          if (fullNames?.(full)) len = full.length;
        }
      }
      out.push({ text: rest.slice(0, len), address, full, start: at, end: at + len });
      at += len;
      let join = JOIN_RE.exec(seg.slice(at));
      // "mike murray and grace" when "mike murray" isn't known: grace is still someone.
      if (!join && full && len < full.length) {
        join = JOIN_RE.exec(seg.slice(at + full.length - len));
        if (join) at += full.length - len;
      }
      if (!join) break;
      at += join[0].length;
    }
  }
  return out;
}

/** Words left hanging when what follows them was read: "lunch at [noon]", "dentist on [Friday]". */
const DANGLING = /(?:^|\s)(?:on|at|from|by|starting|this|next|every|until|for|in|@)?[\s,;:–—-]*$/i;

/** The sentence without what was read (people's names stay), tidied and capitalised. */
function titleOf(text: string, spans: Span[]): string {
  const kept: string[] = [];
  let at = 0;
  for (const s of spans) {
    if (s.kind === "guest" || s.start < at) continue;
    kept.push(text.slice(at, s.start).replace(DANGLING, ""));
    at = s.end;
  }
  kept.push(text.slice(at));
  const out = kept
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, "");
  return out.charAt(0).toUpperCase() + out.slice(1);
}
