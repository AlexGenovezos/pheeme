// A task's editor, in place of its row: also the field a new task is typed into.
import { X } from "lucide-react";
import { type FocusEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useCalendarStore, weekStartOf } from "../calendar/calendarStore";
import { Button } from "../components/ui/Button";
import { DateField } from "../components/ui/DateField";
import { IconButton } from "../components/ui/IconButton";
import { focusOnPress } from "../components/ui/Picker";
import { toast } from "../components/ui/Toast";
import type { Task, TaskEdit } from "../lib/tauri";
import { newTaskKey, type Placement, taskKey, taskTitle } from "./outline";
import { useTasksStore } from "./tasksStore";

const store = useTasksStore.getState;

/**
 * A task's title, details and due date, edited in place. Enter in the title or leaving the editor
 * saves (a new task's Enter opens another one under it); Escape saves and closes, as in Google
 * Tasks. An empty new task is dropped.
 */
export function TaskEditor({
  accountId,
  listId,
  task,
  placement,
  editKey,
}: {
  accountId: string;
  listId: string;
  task?: Task;
  placement?: Placement;
  /** The `editing` key that opened it, when not the task's own (Today). */
  editKey?: string;
}) {
  // As it was when the editor opened: only what was changed here is saved, so a change another device made
  // meanwhile (the list reloads under the editor) isn't undone.
  const [opened] = useState(task);
  const [fields, setFields] = useState({
    title: task?.title ?? "",
    notes: task?.notes ?? "",
    due: task?.due ?? "",
  });
  const { title, notes, due } = fields;
  // Read by `save`: leaving the editor from a typed date sets it in the same blur that saves.
  const latest = useRef(fields);
  const change = (to: Partial<typeof fields>) => {
    latest.current = { ...latest.current, ...to };
    setFields(latest.current);
    leaving.current = false;
  };
  const setDue = (due: string) => change({ due });
  const done = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const weekStart = useCalendarStore((s) => weekStartOf(s.accounts));

  /** New tasks entered here and not added yet, oldest first. */
  const waiting = useRef<TaskEdit[]>([]);
  const adding = useRef(false);
  /** The fields hold a refused task given back, which goes before the others again. */
  const givenBack = useRef(false);
  /** Close once they're added, unless something more is typed meanwhile. */
  const leaving = useRef(false);
  /** Where the next one goes. */
  const place = useRef<Placement>({ parent: null, previous: null });

  const save = async (another: boolean) => {
    if (!opened) return addNew(another);
    if (done.current) return;
    done.current = true;
    const { title, notes, due } = latest.current;
    const edit: TaskEdit = {};
    if (title !== opened.title) edit.title = title;
    if (notes !== (opened.notes ?? "")) edit.notes = notes;
    if (due !== (opened.due ?? "")) edit.due = due;
    const current = editKey ?? taskKey(opened);
    if (useTasksStore.getState().editing === current) store().setEditing(null);
    if (Object.keys(edit).length > 0) await store().editTask(opened, edit);
  };

  /** Moves what was typed to `waiting` and empties the fields; false when there was nothing. */
  const enqueue = (): boolean => {
    const { title, notes, due } = latest.current;
    if (!(title.trim() || notes.trim() || due)) return false;
    const edit: TaskEdit = { title: title.trim() };
    if (notes.trim()) edit.notes = notes;
    if (due) edit.due = due;
    if (givenBack.current) waiting.current.unshift(edit);
    else waiting.current.push(edit);
    givenBack.current = false;
    change({ title: "", notes: "", due: "" });
    return true;
  };

  /** Adds what was typed and empties the fields at once, so the next task can be typed while Google answers. */
  const addNew = async (another: boolean) => {
    const typed = enqueue();
    if (typed && another) titleRef.current?.focus();
    if (adding.current) {
      if (!another) leaving.current = true;
      return;
    }
    leaving.current = !another || !typed;
    place.current = placement ?? { parent: null, previous: null };
    await addWaiting();
  };

  const addWaiting = async () => {
    adding.current = true;
    /** Takes the editor to `key`, unless it was closed or opened elsewhere meanwhile. */
    const moveOn = (key: string | null) => {
      const shown =
        form.current && store().editing === newTaskKey(accountId, listId, place.current);
      if (shown) store().setEditing(key);
    };
    while (waiting.current.length > 0) {
      const created = await store().addTask(accountId, listId, waiting.current[0], place.current);
      if (!created) {
        // Not added (offline, or Google refused; the toast says why): keep the editor open and give back what
        // was typed, so Enter or leaving it again tries again. With more typed since, it goes with that.
        adding.current = false;
        if (!form.current) return offerAgain();
        const now = latest.current;
        if (now.title || now.notes || now.due) return;
        const back = waiting.current.shift()!;
        givenBack.current = true;
        change({ title: back.title ?? "", notes: back.notes ?? "", due: back.due ?? "" });
        return;
      }
      waiting.current.shift();
      const next = { parent: place.current.parent, previous: created.id };
      if (leaving.current && waiting.current.length === 0) break;
      moveOn(newTaskKey(accountId, listId, next));
      place.current = next;
    }
    adding.current = false;
    if (leaving.current) moveOn(null);
  };

  /** The editor is gone: a notice is the only place the tasks not added still are. */
  const offerAgain = () => {
    toast({
      title: "Not added yet",
      description: waiting.current.map((t) => t.title || "(No title)").join(", "),
      tone: "danger",
      action: { label: "Try again", run: () => void addWaiting() },
      duration: 0,
    });
  };

  // Closed with refused tasks in it (the panel closed, or another editor opened).
  useEffect(
    () => () => {
      if (adding.current) return; // `addWaiting` offers them if they're refused
      if (givenBack.current) enqueue();
      if (waiting.current.length > 0) offerAgain();
    },
    // Only on the way out: everything it reads is in refs.
    // oxlint-disable-next-line react/exhaustive-deps
    [],
  );

  const onBlur = (e: FocusEvent<HTMLFormElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) void save(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      void save(false);
    }
  };

  return (
    <form
      ref={form}
      className="task-editor"
      aria-label={task ? `Edit task: ${taskTitle(task)}` : "New task"}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      onSubmit={(e) => {
        e.preventDefault();
        void save(!task);
      }}
    >
      <span className="task-check task-check--placeholder" aria-hidden="true">
        <span className="task-check__ring" />
      </span>
      <div className="task-editor__fields">
        <input
          ref={titleRef}
          autoFocus
          className="task-editor__title"
          aria-label="Title"
          placeholder="Title"
          value={title}
          onChange={(e) => change({ title: e.currentTarget.value })}
        />
        <textarea
          className="task-editor__notes"
          aria-label="Details"
          placeholder="Details"
          rows={2}
          value={notes}
          onChange={(e) => change({ notes: e.currentTarget.value })}
        />
        <span className="task-editor__due">
          <DateField
            ref={dateRef}
            className="task-editor__date"
            aria-label="Due date"
            placeholder="Add a due date"
            value={due}
            weekStart={weekStart}
            onChange={setDue}
          />
          <IconButton
            size="sm"
            label="Remove due date"
            icon={<X />}
            disabled={!due}
            onMouseDown={focusOnPress}
            onClick={() => {
              setDue("");
              dateRef.current?.focus();
            }}
          />
        </span>
        {/* Enter submits from the title; the button is for pointer users. */}
        <span className="task-editor__actions">
          <Button type="submit" size="sm" variant="primary" onMouseDown={focusOnPress}>
            {task ? "Done" : "Add"}
          </Button>
        </span>
      </div>
    </form>
  );
}
