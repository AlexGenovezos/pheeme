// The Tasks panel at the right edge, in Mail and Calendar: every account's task lists, with tasks
// to add, edit (title, details, due date), tick off, delete, drag into order, indent into subtasks
// and move to another list, and lists to create, rename and delete. Completed tasks fold away
// under "Completed (N)". An account whose tasks can't be read says what it needs instead.
import { ListChecks } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { IconButton } from "../components/ui/IconButton";
import { focusFromKeyboard } from "../keyboard/focus";
import { useCommands, useKeybinding } from "../keyboard/useCommands";
import { whenIdle } from "../lib/idle";
import { createSubscriptionScope } from "../lib/subscriptions";
import { dragRegion } from "../shell/chrome";
import { useAccountStore } from "../store/accountStore";
import { PlanTodayHost } from "./PlanToday";
import { TOGGLE_TASKS_COMMAND, TOGGLE_TASKS_SHORTCUT, useTasksStore } from "./tasksStore";
import "./tasks.css";

// The panel's rows, editor and list controls load the first time it is opened; the rail and the data
// the calendar needs (lists, due tasks) don't wait for it.
const loadBody = () => import("./TasksPanelBody");
const TasksPanel = lazy(() => loadBody().then((m) => ({ default: m.TasksPanel })));

const store = useTasksStore.getState;

/**
 * Load task lists for the connected accounts (the calendar's sidebar and quick add read them whether or
 * not the panel is open), and follow tasks sync. The due tasks wait until the window has drawn.
 */
function useTasksData() {
  const accountIds = useAccountStore((s) => s.accounts.map((a) => a.id).join("\n"));
  const launching = useRef(true);
  useEffect(() => {
    const loading = store().loadAccounts();
    // Open from the last session: fetch the latest from Google once, after this one read of the lists.
    if (launching.current && store().panelOpen) void loading.then(() => store().syncAll());
    launching.current = false;
    return whenIdle(() => void store().loadDue(), 1_000, 100);
  }, [accountIds]);
  useEffect(() => {
    const scope = createSubscriptionScope();
    scope
      .add((signal) => store().subscribe(signal))
      .catch((err: unknown) => console.warn("tasks event listener failed", err));
    return scope.dispose;
  }, []);
}

/** The panel (when open) and the rail with its toggle, at the right edge of the window. */
export function TasksPanelHost() {
  useTasksData();
  // Fetched once the window is quiet, so the first open finds it.
  useEffect(() => whenIdle(() => void loadBody(), 5000, 100), []);
  const open = useTasksStore((s) => s.panelOpen);
  const shortcut = useKeybinding(TOGGLE_TASKS_COMMAND, TOGGLE_TASKS_SHORTCUT);
  // `tasks.focus` may have to open the panel first; the focus moves in once its tasks are drawn.
  const wantFocus = useRef(false);
  const [focusRequests, setFocusRequests] = useState(0);
  useCommands([
    {
      id: "tasks.focus",
      title: "Focus Tasks",
      group: "Navigation",
      keywords: ["tasks", "to-do", "todo", "panel", "google tasks"],
      global: true,
      run: () => {
        if (!store().panelOpen) {
          wantFocus.current = true;
          store().setPanelOpen(true);
        } else if (document.getElementById("tasks-panel")) focusPanel();
        else {
          // Open, but its code is still arriving: the effect below waits for it.
          wantFocus.current = true;
          setFocusRequests((n) => n + 1);
        }
      },
    },
  ]);
  useEffect(() => {
    if (!open) wantFocus.current = false;
    if (!open || !wantFocus.current) return;
    let frame = 0;
    let waiting = 0;
    const focusWhenReady = () => {
      const panel = document.getElementById("tasks-panel");
      if (!panel) {
        // The panel's code is still arriving: look again next frame (about two seconds at most).
        if (waiting++ < 120) frame = requestAnimationFrame(focusWhenReady);
        return;
      }
      if (panel.querySelector('.tasks-list[aria-hidden="true"], .task-row[aria-hidden="true"]'))
        return;
      wantFocus.current = false;
      unsubscribe();
      focusPanel();
    };
    const unsubscribe = useTasksStore.subscribe((state, previous) => {
      if (
        state.accounts === previous.accounts &&
        state.lists === previous.lists &&
        state.listErrors === previous.listErrors &&
        state.accountsError === previous.accountsError &&
        state.due === previous.due &&
        state.dueError === previous.dueError
      )
        return;
      // Subscribers run before React commits the rows.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(focusWhenReady);
    });
    focusWhenReady();
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
    };
  }, [open, focusRequests]);
  return (
    <>
      <PlanTodayHost />
      {open && (
        // The same width as the panel, so its code arriving moves nothing.
        <Suspense fallback={<aside className="tasks-panel" aria-label="Tasks" aria-busy="true" />}>
          <TasksPanel />
        </Suspense>
      )}
      <div className="tasks-rail" {...dragRegion}>
        <IconButton
          label={open ? "Hide tasks" : "Show tasks"}
          data-command={TOGGLE_TASKS_COMMAND}
          shortcut={shortcut}
          aria-pressed={open}
          aria-controls={open ? "tasks-panel" : undefined}
          icon={<ListChecks />}
          onClick={() => store().togglePanel()}
        />
      </div>
    </>
  );
}

function focusPanel() {
  const panel = document.getElementById("tasks-panel");
  if (!panel) return;
  focusFromKeyboard(
    panel.querySelector<HTMLElement>('[aria-label^="Edit task: "]') ??
      panel.querySelector<HTMLElement>(".tasks-add") ??
      panel,
  );
}
