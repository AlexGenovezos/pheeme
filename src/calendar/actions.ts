// What creating, editing, moving, deleting and copying an event does: the website's questions
// (which events of a series, whether to email the guests), the write straight to Google, then
// the grid read again. A refused write snaps back and says why; `conflict` (changed elsewhere)
// reloads first.
import { toast, UNDO_LABEL } from "../components/ui/Toast";
import {
  type CalendarAccount,
  type CalendarEvent,
  type CalendarInfo,
  calendarSyncNow,
  copyCalendarEvent,
  createCalendarEvent,
  deleteCalendarEvent,
  deleteTask,
  type EditScope,
  type EventDetail,
  type EventEdit,
  type EventRef,
  type EventTime,
  getCalendarEventDetail,
  moveCalendarEvent,
  type SendUpdates,
  type TemplateFields,
  toCommandError,
  updateCalendarEvent,
} from "../lib/tauri";
import { readJson, writeJson } from "../lib/storage";
import { displayZone, screenDays, useCalendarStore } from "./calendarStore";
import { useTasksStore } from "../tasks/tasksStore";
import { dateOf, formatDay, wallClock, zonedMs } from "./dates";
import { ask, type EditorSpec, type Moving, setMoving, useEditStore } from "./editStore";
import { timeWrite, type WriteTimer } from "./writeTiming";
import { meetAccountId, meetingGuests, useMeetWithStore } from "./meetWith/meetWithStore";
import { eventKey, eventTitle } from "./EventBlock";
import { templateTimes, withTemplate } from "./templates";
import {
  type EventForm,
  formEdit,
  formFromDetail,
  formProblem,
  formTimes,
  type Guest,
  guestsOf,
  hasOtherGuests,
  isEmptyEdit,
  newForm,
  repeatOnlyFollowed,
} from "./eventForm";

const calendars = () => useCalendarStore.getState();
const edits = () => useEditStore.getState();

export interface WritableCalendar {
  account: CalendarAccount;
  calendar: CalendarInfo;
}

/** Calendars new events can go on: owner or writer, of accounts whose calendar access is on. */
export function writableCalendars(accounts: CalendarAccount[] | null): WritableCalendar[] {
  return (accounts ?? [])
    .filter((a) => a.access.status === "on")
    .flatMap((account) =>
      account.calendars
        .filter((c) => c.accessRole === "owner" || c.accessRole === "writer")
        .sort((a, b) => Number(b.primary) - Number(a.primary))
        .map((calendar) => ({ account, calendar })),
    );
}

const LAST_CALENDAR_KEY = "pheeme.calendar.lastCalendar";

function rememberCalendar(accountId: string, calendarId: string) {
  writeJson(LAST_CALENDAR_KEY, [accountId, calendarId]);
}

/** Where a new event goes: the calendar used last, else the first account's own calendar. */
export function defaultCalendar(): WritableCalendar | undefined {
  const list = writableCalendars(calendars().accounts);
  const stored = readJson(LAST_CALENDAR_KEY);
  const [accountId, calendarId] = Array.isArray(stored) ? stored : [];
  const last = list.find((w) => w.account.accountId === accountId && w.calendar.id === calendarId);
  return last ?? list[0];
}

/** Say why a write failed. Changed elsewhere: read the account's calendars again first. */
/** Ends a timed write that Google refused. */
export function writeFailed(timer: WriteTimer, e: unknown) {
  timer.done(toCommandError(e).code === "conflict" ? "conflict" : "failed");
}

/** After Google confirmed a timed write: read the grid again and end the timer when it shows the change. */
export async function redraw(timer: WriteTimer) {
  timer.wrote();
  await calendars().loadEvents();
  timer.done(calendars().loadError === null ? "shown" : "not_redrawn");
}

function reportError(e: unknown, what: string, accountId?: string) {
  const err = toCommandError(e);
  if (err.code === "conflict") {
    toast({
      title: "This event was changed somewhere else",
      description: "Pheeme loaded the latest version. Check it and try again.",
      tone: "danger",
    });
    if (accountId) void calendarSyncNow(accountId).catch(() => {});
    void calendars().loadEvents();
    return;
  }
  toast({ title: what, description: err.message, tone: "danger" });
}

// ── New events ───────────────────────────────────────────────────────────────

/**
 * Counts the drafts and quick adds opened: a save that ends closes only the one it came from, and
 * doesn't change where a newer one starts.
 */
let opened = 0;

/**
 * Where a new event from the grid goes: with people picked in Meet with, the account their
 * availability is asked of (its own calendar first), else the default.
 */
function draftCalendar(meeting: boolean): WritableCalendar | undefined {
  const fallback = defaultCalendar();
  if (!meeting) return fallback;
  const { accountId } = useMeetWithStore.getState();
  const id = meetAccountId(calendars().accounts, accountId, fallback?.account.accountId);
  // Never move an invitation onto a different account if this one is read-only.
  return writableCalendars(calendars().accounts).find((w) => w.account.accountId === id);
}

/**
 * Start a new event at these times (from the grid); false if there's no calendar to put it on.
 * With people picked in Meet with, they are its guests.
 */
export function startDraft(
  times: { allDay: boolean; start?: number; end?: number; startDate?: string; endDate?: string },
  phase: "dragging" | "ready" = "ready",
): boolean {
  const guests = meetingGuests();
  const target = draftCalendar(guests.length > 0);
  if (!target) return false;
  calendars().openEvent(null);
  const zone = displayZone(calendars().accounts);
  const form = {
    ...newForm({
      ...times,
      zone,
      accountId: target.account.accountId,
      calendarId: target.calendar.id,
    }),
    guests,
  };
  opened++;
  useEditStore.setState({ draft: { form, phase } });
  return true;
}

/** A new event's time when nothing says: the next half hour today if it's on screen, else 9 AM on the day shown. */
export function defaultTimes(): { start: number; end: number } {
  const { tz, days } = screenDays(calendars());
  const now = wallClock(Date.now(), tz);
  const day = days.includes(now.date) ? now.date : calendars().anchor;
  const minutes =
    day === now.date ? Math.min(Math.ceil((now.minutes + 1) / 30) * 30, 23 * 60) : 9 * 60;
  const start = zonedMs(day, minutes, tz);
  return { start, end: start + 60 * 60_000 };
}

function noCalendarToast() {
  toast({
    title: "No calendar to add events to",
    description: "Allow calendar access for an account first.",
  });
}

/** Create (`c`, the Create button): quick add, where a sentence becomes the event. */
export function openQuickAdd() {
  const tasks = useTasksStore.getState();
  if (tasks.accounts === null) void tasks.loadAccounts();
  if (!defaultCalendar()) return noCalendarToast();
  calendars().openEvent(null);
  opened++;
  useEditStore.setState({ draft: null, quickAdd: true });
}

export const closeQuickAdd = () => useEditStore.setState({ quickAdd: false });

export const updateDraft = (form: EventForm) =>
  useEditStore.setState((s) => (s.draft ? { draft: { ...s.draft, form } } : {}));

export const cancelDraft = () => useEditStore.setState({ draft: null });

/** Save the quick-create popover's event. */
export async function saveDraft(): Promise<boolean> {
  const draft = edits().draft;
  if (!draft) return false;
  const problem = formProblem(draft.form);
  if (problem) {
    toast({ title: problem, tone: "danger" });
    return false;
  }
  return (await saveNew(draft.form, ifStillOpen(cancelDraft))) !== null;
}

/** `close` for the draft or quick add open now: does nothing once another has been opened. */
function ifStillOpen(close: () => void): () => void {
  const mine = opened;
  return () => {
    if (opened === mine) close();
  };
}

interface Created {
  ref: EventRef;
  sendUpdates: SendUpdates;
}

async function saveNew(form: EventForm, done: () => void): Promise<Created | null> {
  const mine = opened;
  const options = await askWriteOptions({
    send: { kind: "invite", guests: form.guests, accountId: form.accountId },
  });
  if (!options) return null;
  const { sendUpdates } = options;
  const timer = timeWrite("create");
  let ref: EventRef;
  try {
    ref = await createCalendarEvent(
      form.accountId,
      form.calendarId,
      formEdit(form, null),
      sendUpdates,
    );
  } catch (e) {
    writeFailed(timer, e);
    reportError(e, "Couldn't create the event");
    return null;
  }
  if (opened === mine) rememberCalendar(form.accountId, form.calendarId);
  await redraw(timer);
  done();
  return { ref, sendUpdates };
}

/** Quick add's event: saved, shown on its day, and undoable from the toast. */
export async function saveQuickAdd(form: EventForm): Promise<boolean> {
  const problem = formProblem(form);
  if (problem) {
    toast({ title: problem, tone: "danger" });
    return false;
  }
  const mine = opened;
  const created = await saveNew(form, ifStillOpen(closeQuickAdd));
  if (!created) return false;
  const { tz, days } = screenDays(calendars());
  const day = form.allDay ? form.startDate : dateOf(formTimes(form).start!.ms!, tz);
  if (opened === mine && !days.includes(day)) await calendars().goTo(day);
  const title = form.summary.trim() || "(No title)";
  toast({
    title: `Added “${title}”`,
    description: formatDay(day, { weekday: "short", month: "short", day: "numeric" }),
    action: { label: UNDO_LABEL, run: () => void undoCreate(created, title) },
  });
  return true;
}

/** Undo quick add: delete what it made (a whole series), emailing the guests if it invited them. */
async function undoCreate({ ref, sendUpdates }: Created, title: string) {
  const timer = timeWrite("undo_create", "all");
  try {
    await deleteCalendarEvent(ref.accountId, ref.calendarId, ref.id, "all", sendUpdates);
  } catch (e) {
    writeFailed(timer, e);
    reportError(e, `Couldn't remove “${title}”`, ref.accountId);
    return;
  }
  await redraw(timer);
  toast({ title: `Removed “${title}”` });
}

/** Quick add's task ("todo …"): added to the list, undoable from the toast. */
export async function saveQuickTask(
  accountId: string,
  listId: string,
  edit: { title: string; due: string | null },
): Promise<boolean> {
  const close = ifStillOpen(closeQuickAdd);
  const tasks = useTasksStore.getState();
  const ref = await tasks.addTask(accountId, listId, edit);
  if (!ref) return false;
  close();
  const title = edit.title || "(No title)";
  toast({
    title: `Added task “${title}”`,
    description: edit.due
      ? `Due ${formatDay(edit.due, { weekday: "short", month: "short", day: "numeric" })}`
      : undefined,
    action: {
      label: UNDO_LABEL,
      run: () =>
        void (async () => {
          try {
            await deleteTask(ref.accountId, ref.listId, ref.id);
          } catch (e) {
            toast({
              title: `Couldn't remove “${title}”`,
              description: toCommandError(e).message,
              tone: "danger",
            });
          }
          const store = useTasksStore.getState();
          await store.loadList(ref.accountId, ref.listId);
          const range = store.datedFor?.split(":");
          if (range) await store.loadDated(range[0], range[1]);
        })(),
    },
  });
  return true;
}

/** Quick add's "More options": its event in the full editor. */
export function openFormInEditor(form: EventForm) {
  useEditStore.setState({
    quickAdd: false,
    editor: { form, initial: null, event: null, detail: null },
  });
}

/** "More options": the quick-create's event in the full editor. */
export function openDraftInEditor() {
  const draft = edits().draft;
  if (!draft) return;
  useEditStore.setState({
    draft: null,
    editor: { form: draft.form, initial: null, event: null, detail: null },
  });
}

// ── The editor ───────────────────────────────────────────────────────────────

async function loadDetail(event: CalendarEvent): Promise<EventDetail | null> {
  try {
    return await getCalendarEventDetail(event.accountId, event.calendarId, event.id);
  } catch (e) {
    reportError(e, "Couldn't open the event");
    return null;
  }
}

/** Edit (`e`): the event in the full editor, if this account may change it. */
export async function editEvent(event: CalendarEvent) {
  const detail = await loadDetail(event);
  if (!detail) return;
  if (!detail.canEdit) {
    toast({ title: "Only the organizer can change this event." });
    return;
  }
  const form = formFromDetail(detail, displayZone(calendars().accounts));
  calendars().openEvent(null);
  useEditStore.setState({ editor: { form, initial: form, event, detail } });
}

/** Duplicate: a copy of the event in the editor, saved as a new event on a calendar you can write to. */
export async function duplicateEvent(event: CalendarEvent) {
  const detail = await loadDetail(event);
  if (!detail) return;
  const form = formFromDetail(detail, displayZone(calendars().accounts));
  const writable = writableCalendars(calendars().accounts);
  const same = writable.find(
    (w) => w.account.accountId === event.accountId && w.calendar.id === event.calendarId,
  );
  const target = same ?? defaultCalendar();
  if (!target) return;
  calendars().openEvent(null);
  useEditStore.setState({
    editor: {
      // A new event from this one (a series from this occurrence on); no Meet link of its own yet.
      form: {
        ...form,
        accountId: target.account.accountId,
        calendarId: target.calendar.id,
        meet: false,
        extraLines: [],
      },
      initial: null,
      event: null,
      detail: null,
    },
  });
}

export const closeEditor = () => useEditStore.setState({ editor: null });

// ── Templates ────────────────────────────────────────────────────────────────

/** Save as template: the event's details in the save dialog. Reading is all it needs. */
export async function saveEventAsTemplate(event: CalendarEvent) {
  const detail = await loadDetail(event);
  if (!detail) return;
  const form = formFromDetail(detail, displayZone(calendars().accounts));
  calendars().openEvent(null);
  useEditStore.setState({ templateFrom: form });
}

export const closeSaveTemplate = () => useEditStore.setState({ templateFrom: null });

/** Whether new events can go on this calendar now. */
export function canWriteTo(accountId: string, calendarId: string): boolean {
  return writableCalendars(calendars().accounts).some(
    (w) => w.account.accountId === accountId && w.calendar.id === calendarId,
  );
}

/** A new event from a template in the full editor, at the time a new event gets (`defaultTimes`). */
export function newEventFromTemplate(t: TemplateFields) {
  const target = defaultCalendar();
  if (!target) return noCalendarToast();
  const zone = displayZone(calendars().accounts);
  const times = templateTimes(
    t,
    null,
    { lengthSaid: false, length: null },
    defaultTimes().start,
    zone,
  );
  const base = newForm({
    ...(times.allDay
      ? { allDay: true, startDate: times.date, endDate: times.lastDate }
      : { allDay: false, start: times.start, end: times.end }),
    zone,
    accountId: target.account.accountId,
    calendarId: target.calendar.id,
  });
  calendars().openEvent(null);
  useEditStore.setState({
    draft: null,
    quickAdd: false,
    editor: { form: withTemplate(base, t, canWriteTo), initial: null, event: null, detail: null },
  });
}

const SCOPE_OPTIONS = [
  { value: "this", label: "This event" },
  { value: "following", label: "This and following events" },
  { value: "all", label: "All events" },
];

/** The website's question for a repeating event; null if the user backed out. */
export async function askScope(
  action: "edit" | "delete",
  allowThis = true,
): Promise<EditScope | null> {
  const answer = await ask({
    title: action === "delete" ? "Delete repeating event" : "Edit repeating event",
    kind: "choice",
    options: SCOPE_OPTIONS.filter((o) => allowThis || o.value !== "this"),
  });
  return answer as EditScope | null;
}

/** Whether Google should email the guests; null if the user backed out. */
export async function askSendUpdates(
  kind: "invite" | "update" | "cancel",
): Promise<SendUpdates | null> {
  const answer = await ask({
    title:
      kind === "invite"
        ? "Send invitation emails to guests?"
        : kind === "cancel"
          ? "Send cancellation emails to guests?"
          : "Send update emails to guests?",
    message:
      kind === "invite"
        ? "Guests get an email with the invitation."
        : kind === "cancel"
          ? "Guests get an email saying the event was cancelled."
          : "Guests get an email about the change.",
    kind: "buttons",
    options: [
      { value: "back", label: "Back" },
      { value: "none", label: "Don't send" },
      { value: "all", label: "Send" },
    ],
  });
  return answer === "all" || answer === "none" ? answer : null;
}

interface WriteQuestions {
  /** Which events of a repeating series; left out for an event that doesn't repeat. */
  scope?: { action: "edit" | "delete"; allowThis?: boolean };
  /** Whether to email the guests, asked only when one of `guests` isn't the account itself. */
  send?: { kind: "invite" | "update" | "cancel"; guests: Guest[]; accountId: string };
}

/**
 * The questions before a write: which events of a series, then whether to email the guests. Answers
 * for what wasn't asked are "this" and "none"; null if the user backed out of either.
 */
async function askWriteOptions(
  questions: WriteQuestions,
): Promise<{ scope: EditScope; sendUpdates: SendUpdates } | null> {
  let scope: EditScope = "this";
  if (questions.scope) {
    const answer = await askScope(questions.scope.action, questions.scope.allowThis);
    if (!answer) return null;
    scope = answer;
  }
  let sendUpdates: SendUpdates = "none";
  const send = questions.send;
  if (send) {
    const self = calendars().accounts?.find((a) => a.accountId === send.accountId)?.email;
    if (hasOtherGuests(send.guests, self)) {
      const answer = await askSendUpdates(send.kind);
      if (!answer) return null;
      sendUpdates = answer;
    }
  }
  return { scope, sendUpdates };
}

/** How saving the editor ended: closed after saving, the user backed out of a question, or a message to show in it. */
export type SaveResult =
  | { kind: "saved" }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string };

/** Save the editor. A failure carries the message to show in it. */
export async function saveEditor(spec: EditorSpec, form: EventForm): Promise<SaveResult> {
  const problem = formProblem(form);
  if (problem) return { kind: "failed", message: problem };
  // Closed while it saved, and maybe opened again for another event: that one stays.
  const close = () => {
    if (edits().editor === spec) closeEditor();
  };
  if (!spec.event || !spec.initial) {
    // A failure was said in a toast; the editor stays open with the form.
    return (await saveNew(form, close)) ? { kind: "saved" } : { kind: "cancelled" };
  }
  const event = spec.event;
  const edit = formEdit(form, spec.initial);
  const moved = form.calendarId !== spec.initial.calendarId;
  if (isEmptyEdit(edit) && !moved) {
    close();
    return { kind: "saved" };
  }
  const options = await askWriteOptions({
    // Repeat can only change for the whole series or from here on, unless it only followed the day.
    scope:
      event.recurring && !isEmptyEdit(edit)
        ? { action: "edit", allowThis: !edit.recurrence || repeatOnlyFollowed(form, spec.initial) }
        : undefined,
    send: {
      kind: "update",
      guests: [...spec.initial.guests, ...form.guests],
      accountId: event.accountId,
    },
  });
  if (!options) return { kind: "cancelled" };
  const { scope, sendUpdates } = options;
  if (event.recurring && scope === "this") delete edit.recurrence;
  const timer = timeWrite(isEmptyEdit(edit) ? "move" : "update", event.recurring ? scope : null);
  let id = event.id;
  let updated = false;
  try {
    if (!isEmptyEdit(edit)) {
      const saved = await updateCalendarEvent(
        event.accountId,
        event.calendarId,
        event.id,
        scope,
        edit,
        sendUpdates,
      );
      id = saved.id;
      updated = true;
    }
    if (moved)
      await moveCalendarEvent(event.accountId, event.calendarId, id, form.calendarId, sendUpdates);
  } catch (e) {
    writeFailed(timer, e);
    const err = toCommandError(e);
    if (err.code === "conflict") {
      reportError(e, "", event.accountId);
      close();
      return { kind: "saved" };
    }
    if (!updated) return { kind: "failed", message: err.message };
    const notMoved =
      "Your changes were saved, but the event couldn't be moved to the other calendar";
    if (edit.recurrence?.length) {
      // It's a series now, which the editor has to open again to change.
      reportError(e, notMoved);
      close();
      void calendars().loadEvents();
      return { kind: "saved" };
    }
    // Only the move is left: trying again doesn't send the saved changes (and their emails) twice.
    const now = { ...form, calendarId: spec.initial.calendarId };
    if (edits().editor === spec)
      useEditStore.setState({
        editor: { ...spec, form: now, initial: now, event: { ...event, id } },
      });
    void calendars().loadEvents();
    return {
      kind: "failed",
      message: `${notMoved}. ${err.message}`,
    };
  }
  close();
  await redraw(timer);
  return { kind: "saved" };
}

// ── Moving, deleting and copying from the grid and the popover ──────────────

/** Where each event whose move is being saved was dropped, by event key: one per drop, newest last. */
const savingMoves = new Map<string, Moving[]>();

/** A drag that came to nothing (`only`: that drag): the event is back where it was picked up. */
export const undoDrag = (key: string, only?: Moving) =>
  setMoving(key, savingMoves.get(key)?.slice(-1)[0] ?? null, only);

/** Drop an event at a new time (drag to move or resize). */
export async function moveEvent(event: CalendarEvent, start: EventTime, end: EventTime) {
  const key = eventKey(event);
  // Its own entry: another event dragged meanwhile has its own, and doesn't undo this one.
  const mine = { start, end };
  setMoving(key, mine);
  savingMoves.set(key, [...(savingMoves.get(key) ?? []), mine]);
  const settle = () => {
    const left = savingMoves.get(key)!.filter((m) => m !== mine);
    if (left.length) savingMoves.set(key, left);
    else savingMoves.delete(key);
    undoDrag(key, mine);
  };
  // Which events of a series is asked before the detail loads, so the question follows the drop at once.
  const asked = await askWriteOptions({
    scope: event.recurring ? { action: "edit" } : undefined,
  });
  if (!asked) return settle();
  const detail = await loadDetail(event);
  if (!detail) return settle();
  const options = await askWriteOptions({
    send: { kind: "update", guests: guestsOf(detail), accountId: event.accountId },
  });
  if (!options) return settle();
  const { scope } = asked;
  const { sendUpdates } = options;
  const edit: EventEdit = event.allDay
    ? { start: { date: start.date }, end: { date: end.date } }
    : {
        start: { ms: start.ms, timeZone: event.start.timeZone },
        end: { ms: end.ms, timeZone: event.end.timeZone ?? event.start.timeZone },
      };
  const timer = timeWrite("move", event.recurring ? scope : null);
  try {
    await updateCalendarEvent(
      event.accountId,
      event.calendarId,
      event.id,
      scope,
      edit,
      sendUpdates,
    );
    await redraw(timer);
  } catch (e) {
    writeFailed(timer, e);
    reportError(e, "Couldn't move the event", event.accountId);
  }
  settle();
}

/** Delete (Delete/Backspace, the popover's bin): asks for a series and about guests first. */
export async function deleteEvent(event: CalendarEvent) {
  const detail = await loadDetail(event);
  if (!detail) return;
  if (!detail.canDelete) {
    toast({ title: "You can't delete events from this calendar." });
    return;
  }
  const organizer = detail.organizer?.isSelf ?? true;
  const options = await askWriteOptions({
    scope: event.recurring ? { action: "delete" } : undefined,
    // Only the organizer cancels the event for the guests.
    send: organizer
      ? { kind: "cancel", guests: guestsOf(detail), accountId: event.accountId }
      : undefined,
  });
  if (!options) return;
  const { scope, sendUpdates } = options;
  const key = eventKey(event);
  calendars().openEvent(null);
  useEditStore.setState((s) => ({ removed: [...s.removed, key] }));
  const timer = timeWrite("delete", event.recurring ? scope : null);
  try {
    await deleteCalendarEvent(event.accountId, event.calendarId, event.id, scope, sendUpdates);
    await redraw(timer);
    toast({ title: `Deleted “${eventTitle(event)}”` });
  } catch (e) {
    writeFailed(timer, e);
    reportError(e, "Couldn't delete the event", event.accountId);
  }
  useEditStore.setState((s) => ({ removed: s.removed.filter((k) => k !== key) }));
}

/** Copy to another calendar (any account's). */
export async function copyEvent(event: CalendarEvent, to: WritableCalendar) {
  const timer = timeWrite("copy");
  try {
    await copyCalendarEvent(
      event.accountId,
      event.calendarId,
      event.id,
      to.account.accountId,
      to.calendar.id,
    );
  } catch (e) {
    writeFailed(timer, e);
    reportError(e, "Couldn't copy the event");
    return;
  }
  await redraw(timer);
  const name = to.calendar.primary ? to.account.email : to.calendar.summary;
  toast({ title: `Copied to ${name}` });
}

/** The open event, for the `e` and Delete shortcuts. */
export const openEventNow = () => calendars().open?.event ?? null;

/** Jump to an event's day and open it (search results). */
export async function revealEvent(event: CalendarEvent) {
  const tz = displayZone(calendars().accounts);
  const day = event.start.date ?? dateOf(event.start.ms ?? Date.now(), tz);
  await calendars().goTo(day);
  const key = eventKey(event);
  const shown = calendars().events?.find((e) => eventKey(e) === key) ?? event;
  // After the grid has drawn the day, so the popover sits beside the event.
  requestAnimationFrame(() => {
    const anchor =
      [...document.querySelectorAll<HTMLElement>("[data-event-key]")].find(
        (el) => el.dataset.eventKey === key,
      ) ?? null;
    calendars().openEvent({ event: shown, anchor });
  });
}
