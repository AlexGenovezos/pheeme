import { expect, test } from "vitest";
import type { CalendarAccount, TasksAccount } from "../../lib/tauri";
import {
  activeSet,
  type CalendarSet,
  calendarKey,
  capture,
  changesFor,
  isActive,
  listKey,
  liveCount,
  nameProblem,
  parseSets,
  setShortcut,
  type Sources,
} from "./sets";

const cal = (id: string, hidden: boolean) => ({
  id,
  summary: id,
  backgroundColor: null,
  foregroundColor: null,
  accessRole: "owner",
  primary: false,
  hidden,
});

const account = (accountId: string, calendars: ReturnType<typeof cal>[]): CalendarAccount => ({
  accountId,
  email: `${accountId}@example.com`,
  access: { status: "on", message: null, enableUrl: null, syncedAt: null },
  timeZone: "UTC",
  weekStart: 1,
  calendars,
});

const tasks = (accountId: string, lists: { id: string; hidden: boolean }[], on = true) =>
  ({
    accountId,
    email: `${accountId}@example.com`,
    access: { status: on ? "on" : "missing_scope" },
    lists: lists.map((l) => ({ ...l, title: l.id })),
  }) as TasksAccount;

const sources: Sources = {
  calendars: [
    account("work", [cal("standup", false), cal("oncall", false)]),
    account("home", [cal("family", true)]),
  ],
  tasks: [
    tasks("work", [{ id: "sprint", hidden: false }]),
    tasks("home", [{ id: "chores", hidden: true }]),
  ],
};

test("capture keeps what's shown and everything it saw", () => {
  const { shown, known } = capture(sources);
  expect(shown).toEqual([
    calendarKey("work", "standup"),
    calendarKey("work", "oncall"),
    listKey("work", "sprint"),
  ]);
  expect(known).toHaveLength(5);
  expect(known).toContain(calendarKey("home", "family"));
  expect(known).toContain(listKey("home", "chores"));
});

test("capture leaves out task lists that can't be read, and tasks not read yet", () => {
  const off = { ...sources, tasks: [tasks("work", [{ id: "sprint", hidden: false }], false)] };
  expect(capture(off).known.some((k) => k.startsWith("tasks"))).toBe(false);
  expect(capture({ ...sources, tasks: null }).known).toHaveLength(3);
});

const personal: CalendarSet = {
  id: "p",
  name: "Personal",
  shown: [calendarKey("home", "family"), listKey("home", "chores")],
  known: capture(sources).known,
};

test("applying a set shows its calendars and lists and hides the others it knows", () => {
  expect(changesFor(personal, sources)).toEqual({
    calendars: [
      { accountId: "work", calendarId: "standup", hidden: true },
      { accountId: "work", calendarId: "oncall", hidden: true },
      { accountId: "home", calendarId: "family", hidden: false },
    ],
    lists: [
      { accountId: "work", listId: "sprint", hidden: true },
      { accountId: "home", listId: "chores", hidden: false },
    ],
  });
});

test("a calendar added since the set was saved is left as it is", () => {
  const later: Sources = {
    ...sources,
    calendars: [...sources.calendars!, account("new", [cal("club", false)])],
  };
  const changes = changesFor(personal, later);
  expect(changes.calendars.some((c) => c.accountId === "new")).toBe(false);
});

test("a removed account's calendars are skipped, and a set with none left is stale", () => {
  const workGone: Sources = { calendars: [sources.calendars![1]], tasks: [sources.tasks![1]] };
  expect(changesFor(personal, workGone)).toEqual({
    calendars: [{ accountId: "home", calendarId: "family", hidden: false }],
    lists: [{ accountId: "home", listId: "chores", hidden: false }],
  });
  const onlyWork: CalendarSet = {
    id: "w",
    name: "Work",
    shown: [calendarKey("work", "standup")],
    known: [calendarKey("work", "standup")],
  };
  expect(liveCount(onlyWork, workGone)).toBe(0);
  expect(isActive(onlyWork, workGone)).toBe(false);
  expect(changesFor(onlyWork, workGone)).toEqual({ calendars: [], lists: [] });
});

test("the active set is the one that matches what's shown", () => {
  const work: CalendarSet = { id: "w", name: "Work", ...capture(sources) };
  expect(isActive(work, sources)).toBe(true);
  expect(isActive(personal, sources)).toBe(false);
  expect(activeSet([personal, work], sources)?.id).toBe("w");
  expect(activeSet([work], { calendars: null, tasks: null })).toBeNull();
});

test("names must be non-empty and unique ignoring case", () => {
  expect(nameProblem("  ", [personal])).toBe("empty");
  expect(nameProblem("personal ", [personal])).toBe("taken");
  expect(nameProblem("Personal", [personal], "p")).toBeNull();
  expect(nameProblem("Work", [personal])).toBeNull();
});

test("stored sets are checked: malformed ones and repeated ids dropped, shown kept within known", () => {
  expect(parseSets(undefined)).toEqual([]);
  expect(parseSets({})).toEqual([]);
  expect(
    parseSets([
      { id: "a", name: " Work ", shown: ["x", "y", 3], known: ["x"] },
      { id: "a", name: "Again", shown: [], known: [] },
      { id: "b", name: "", shown: [], known: [] },
      { name: "No id" },
      null,
    ]),
  ).toEqual([{ id: "a", name: "Work", shown: ["x"], known: ["x"] }]);
});

test("the first nine sets get the keys 1 to 9", () => {
  expect(setShortcut(0)).toBe("1");
  expect(setShortcut(8)).toBe("9");
  expect(setShortcut(9)).toBeUndefined();
});
