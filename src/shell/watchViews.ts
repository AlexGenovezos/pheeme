import { useCalendarStore } from "../calendar/calendarStore";
import { logViewShown } from "../lib/tauri";
import { createViewTimer, type ViewSpec, type ViewTimerDeps } from "../lib/viewTiming";
import { useTasksStore } from "../tasks/tasksStore";

/**
 * The main calendar: Day and Week's grid, or Month's, both marked `data-loading` until their events and tasks are
 * read; or, in their place, a search left open (skeleton rows until its results are read) or (no calendar on) the
 * first-open screen.
 */
const calendar: ViewSpec = {
  view: "calendar",
  detail: () => useCalendarStore.getState().view,
  root: () => document.querySelector(".cal-grid, .cal-month, .cal-search, .cal-first"),
  loading: (root) =>
    root.hasAttribute("data-loading") ||
    root.querySelector('.cal-search__results[aria-hidden="true"]') !== null,
  items: (root) => root.querySelectorAll('.cal-event, [role="option"]').length,
};

/** The Tasks panel; its skeleton lists and rows are `aria-hidden` until their tasks are read. */
const tasks: ViewSpec = {
  view: "tasks",
  detail: () => null,
  root: () => document.getElementById("tasks-panel"),
  loading: (root) =>
    root.querySelector('.tasks-list[aria-hidden="true"], .task-row[aria-hidden="true"]') !== null,
  items: (root) => root.querySelectorAll('.task-row:not([aria-hidden="true"])').length,
};

const deps: ViewTimerDeps = {
  now: () => performance.now(),
  frame: (fn) => void requestAnimationFrame(fn),
  task: (fn) => void setTimeout(fn, 0),
  after: (ms, fn) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
  visible: () => document.visibilityState === "visible",
  report: (timing) => void logViewShown(timing).catch(() => {}),
};

let watching = false;

/** Time each switch to Calendar mode and each opening of the Tasks panel, for the diagnostics log. Idempotent. */
export function watchViews() {
  if (watching) return;
  watching = true;
  const calendarTimer = createViewTimer(calendar, deps);
  useCalendarStore.subscribe((s, prev) => {
    if (s.mode === prev.mode) return;
    if (s.mode === "calendar") calendarTimer.opened();
    else calendarTimer.closed();
  });
  const tasksTimer = createViewTimer(tasks, deps);
  useTasksStore.subscribe((s, prev) => {
    if (s.panelOpen === prev.panelOpen) return;
    if (s.panelOpen) tasksTimer.opened();
    else tasksTimer.closed();
  });
}
