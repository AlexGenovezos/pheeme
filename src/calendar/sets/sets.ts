// Calendar sets: saved groups of shown calendars and task lists across accounts ("Work",
// "Personal"), switched in one click. Pure rules here; `setsStore.ts` keeps them and applies them.
//
// A set remembers which calendars and lists it saw when it was saved (`known`) and which of those
// were shown (`shown`). Applying it shows and hides only those it knows: a calendar added since, or
// one of an account connected since, is left as it is, and ones that are gone (a removed account,
// an unsubscribed calendar) are skipped, so a set never fails over a stale account.
import type { CalendarAccount, TasksAccount } from "../../lib/tauri";
import type { CalendarVisibility } from "../calendarStore";
import type { ListVisibility } from "../../tasks/tasksStore";

export interface CalendarSet {
  id: string;
  name: string;
  /** Item keys (`calendarKey`, `listKey`) shown in this set. */
  shown: string[];
  /** Every item key the set was saved with, shown or not. */
  known: string[];
}

/** The calendars and task lists on hand: `tasks` is `null` while they haven't been read. */
export interface Sources {
  calendars: CalendarAccount[] | null;
  tasks: TasksAccount[] | null;
}

/** What applying a set changes. */
export interface SetChanges {
  calendars: CalendarVisibility[];
  lists: ListVisibility[];
}

export const SETS_KEY = "pheeme.calendar-sets";
/** Longer names would only be cut off in the sidebar. */
export const MAX_NAME_LENGTH = 40;
/** The first this many sets get the keys 1 to 9. */
export const KEYED_SETS = 9;

export const calendarKey = (accountId: string, calendarId: string) =>
  `calendar\n${accountId}\n${calendarId}`;
export const listKey = (accountId: string, listId: string) => `tasks\n${accountId}\n${listId}`;

interface Item {
  key: string;
  hidden: boolean;
}

/** Every calendar and task list on hand now, with whether it is hidden. */
function items({ calendars, tasks }: Sources): Item[] {
  const out: Item[] = [];
  for (const a of calendars ?? [])
    for (const c of a.calendars)
      out.push({ key: calendarKey(a.accountId, c.id), hidden: c.hidden });
  for (const a of tasks ?? [])
    if (a.access.status === "on")
      for (const l of a.lists) out.push({ key: listKey(a.accountId, l.id), hidden: l.hidden });
  return out;
}

/** What is shown now, as a set's `shown` and `known`. */
export function capture(sources: Sources): Pick<CalendarSet, "shown" | "known"> {
  const all = items(sources);
  return { shown: all.filter((i) => !i.hidden).map((i) => i.key), known: all.map((i) => i.key) };
}

/** What applying `set` would show or hide; nothing when it is what's shown already. */
export function changesFor(set: CalendarSet, { calendars, tasks }: Sources): SetChanges {
  const known = new Set(set.known);
  const shown = new Set(set.shown);
  const changes: SetChanges = { calendars: [], lists: [] };
  for (const a of calendars ?? [])
    for (const c of a.calendars) {
      const key = calendarKey(a.accountId, c.id);
      if (!known.has(key)) continue;
      const hidden = !shown.has(key);
      if (hidden !== c.hidden)
        changes.calendars.push({ accountId: a.accountId, calendarId: c.id, hidden });
    }
  for (const a of tasks ?? [])
    if (a.access.status === "on")
      for (const l of a.lists) {
        const key = listKey(a.accountId, l.id);
        if (!known.has(key)) continue;
        const hidden = !shown.has(key);
        if (hidden !== l.hidden)
          changes.lists.push({ accountId: a.accountId, listId: l.id, hidden });
      }
  return changes;
}

/** How many of the set's calendars and lists are still on hand (0: all of them are gone). */
export function liveCount(set: CalendarSet, sources: Sources): number {
  const known = new Set(set.known);
  return items(sources).filter((i) => known.has(i.key)).length;
}

/** Whether what's shown is `set`: it has something on hand and applying it would change nothing. */
export function isActive(set: CalendarSet, sources: Sources): boolean {
  if (sources.calendars === null || sources.tasks === null) return false;
  const changes = changesFor(set, sources);
  return (
    changes.calendars.length === 0 && changes.lists.length === 0 && liveCount(set, sources) > 0
  );
}

/** The first set that matches what's shown, if any. */
export function activeSet(sets: CalendarSet[], sources: Sources): CalendarSet | null {
  return sets.find((s) => isActive(s, sources)) ?? null;
}

/** Why `name` can't be used (empty, or another set's name ignoring case), else `null`. */
export function nameProblem(
  name: string,
  sets: CalendarSet[],
  exceptId: string | null = null,
): "empty" | "taken" | null {
  const trimmed = name.trim();
  if (!trimmed) return "empty";
  const lower = trimmed.toLocaleLowerCase();
  return sets.some((s) => s.id !== exceptId && s.name.toLocaleLowerCase() === lower)
    ? "taken"
    : null;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** The stored sets, dropping anything malformed and repeated ids. */
export function parseSets(raw: unknown): CalendarSet[] {
  if (!Array.isArray(raw)) return [];
  const out: CalendarSet[] = [];
  for (const entry of raw) {
    const s = entry as Partial<Record<keyof CalendarSet, unknown>> | null;
    if (!s || typeof s.id !== "string" || typeof s.name !== "string") continue;
    const name = s.name.trim().slice(0, MAX_NAME_LENGTH);
    if (!name || out.some((o) => o.id === s.id)) continue;
    const known = strings(s.known);
    const knownSet = new Set(known);
    out.push({ id: s.id, name, known, shown: strings(s.shown).filter((k) => knownSet.has(k)) });
  }
  return out;
}

/** The key a set is switched to with: 1 to 9 for the first nine. */
export const setShortcut = (index: number): string | undefined =>
  index < KEYED_SETS ? String(index + 1) : undefined;
