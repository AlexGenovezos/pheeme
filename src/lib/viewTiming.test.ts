import { beforeEach, expect, test } from "vitest";
import type { ViewShown } from "./tauri";
import { createViewTimer, VIEW_TIMEOUT_MS, type ViewTimer } from "./viewTiming";

/** A clock, a frame queue and a view the test drives by hand. */
let clock = 0;
let frames: Array<() => void> = [];
let tasks: Array<() => void> = [];
let timers: Array<{ at: number; run: () => void }> = [];
let reported: ViewShown[] = [];
let visible = true;
/** The view on the page: absent until its code arrives, then loading until its data is drawn. */
let page: "absent" | "loading" | "drawn" = "absent";
const root = {} as Element;

const timer = (): ViewTimer =>
  createViewTimer(
    {
      view: "calendar",
      detail: () => "week",
      root: () => (page === "absent" ? null : root),
      loading: () => page === "loading",
      items: () => 7,
    },
    {
      now: () => clock,
      frame: (fn) => void frames.push(fn),
      task: (fn) => void tasks.push(fn),
      after: (ms, run) => {
        const t = { at: clock + ms, run };
        timers.push(t);
        return () => (timers = timers.filter((x) => x !== t));
      },
      visible: () => visible,
      report: (t) => void reported.push(t),
    },
  );

/** Let `ms` pass, then draw one frame and run the tasks queued until it painted. */
const frame = (ms = 16) => {
  clock += ms;
  const due = frames;
  frames = [];
  for (const fn of due) fn();
  const queued = tasks;
  tasks = [];
  for (const fn of queued) fn();
};

const wait = (ms: number) => {
  clock += ms;
  for (const t of timers.filter((t) => t.at <= clock)) t.run();
};

beforeEach(() => {
  clock = 0;
  frames = [];
  tasks = [];
  timers = [];
  reported = [];
  visible = true;
  page = "absent";
});

test("times the first paint, the code arriving and the frame painted with the data", () => {
  const t = timer();
  t.opened();
  frame(20); // the fallback frame: no view yet
  frame(30);
  page = "loading";
  frame(100);
  expect(reported).toEqual([]);
  page = "drawn";
  frame(200);
  expect(reported).toEqual([
    {
      view: "calendar",
      detail: "week",
      outcome: "shown",
      firstPaintMs: 20,
      codeMs: 150,
      dataMs: 350,
      items: 7,
      totalMs: 350,
    },
  ]);
  expect(timers).toEqual([]);
});

test("a view whose data is in memory is painted with it in its first frame", () => {
  page = "drawn";
  const t = timer();
  t.opened();
  frame(40);
  expect(reported).toMatchObject([
    { outcome: "shown", firstPaintMs: 40, codeMs: 40, dataMs: 40, totalMs: 40 },
  ]);
});

test("switching away first reports what was reached as left, once", () => {
  const t = timer();
  t.opened();
  frame(20);
  page = "loading";
  frame(30);
  t.closed();
  t.closed();
  frame();
  frame();
  expect(reported).toEqual([
    {
      view: "calendar",
      detail: "week",
      outcome: "left",
      firstPaintMs: 20,
      codeMs: 50,
      dataMs: null,
      items: null,
      totalMs: 50,
    },
  ]);
});

test("opening again ends the last opening and times the new one", () => {
  const t = timer();
  t.opened();
  frame(20);
  t.opened();
  page = "drawn";
  frame(10);
  expect(reported.map((r) => r.outcome)).toEqual(["left", "shown"]);
  expect(reported[1]).toMatchObject({ firstPaintMs: 10, dataMs: 10, totalMs: 10 });
});

test("gives up after the timeout, as hidden when the window went out of sight", () => {
  const t = timer();
  t.opened();
  page = "loading";
  frame();
  wait(VIEW_TIMEOUT_MS);
  expect(reported).toMatchObject([{ outcome: "timed_out", dataMs: null }]);
  frame();
  expect(reported).toHaveLength(1);

  t.opened();
  visible = false;
  wait(VIEW_TIMEOUT_MS);
  expect(reported[1]).toMatchObject({ outcome: "hidden" });
});

test("a hidden window's openings aren't timed", () => {
  visible = false;
  const t = timer();
  t.opened();
  page = "drawn";
  frame();
  frame();
  frame();
  t.closed();
  expect(reported).toEqual([]);
  expect(timers).toEqual([]);
});
