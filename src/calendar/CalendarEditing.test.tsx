import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useToastStore } from "../components/ui/Toast";
import { registry } from "../keyboard/registry";
import { createCalendarHandlers } from "../preview/calendar";
import { respondToCalendarEvent } from "../lib/tauri";
import { createTasksHandlers } from "../preview/tasks";
import { createTemplateHandlers } from "../preview/templates";
import { useAccountStore } from "../store/accountStore";
import { CalendarScreen } from "./CalendarScreen";
import { useCalendarStore } from "./calendarStore";
import { systemZone, zonedMs } from "./dates";
import { useEditStore } from "./editStore";
import {
  cancelDraft,
  closeQuickAdd,
  defaultCalendar,
  moveEvent,
  openQuickAdd,
  saveDraft,
  saveEditor,
  saveQuickAdd,
  saveQuickTask,
  startDraft,
} from "./actions";
import { newForm, repeatPresets } from "./eventForm";
import { useTemplatesStore } from "./templatesStore";
import { byName } from "../preview/handlers";

const ACCOUNTS = [
  { id: "acc-personal", email: "avery@example.com" },
  { id: "acc-work", email: "avery@example.org" },
];
// Wednesday 2026-11-11, noon local time.
const NOW = new Date(2026, 10, 11, 12).getTime();
const tz = systemZone();

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const settle = async () => {
  for (let i = 0; i < 4; i++) await flush();
};
/** Runs `change` with timers faked, then lets the 150 ms typing pause pass without waiting for it. */
async function typePaused(change: () => unknown) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now() });
  try {
    change();
    await act(() => vi.advanceTimersByTimeAsync(200));
    // jsdom 31.2 schedules rendering (requestAnimationFrame) with the global setTimeout: let a
    // frame requested under the fake clock run before it goes, or jsdom never schedules another.
    await act(() => vi.runAllTimersAsync());
  } finally {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  }
}
const key = (k: string) =>
  act(() => void registry.handleKeyDown(new KeyboardEvent("keydown", { key: k })));

let calls: Array<{ cmd: string; args: Record<string, unknown> }>;
const sent = (cmd: string) => calls.filter((c) => c.cmd === cmd).map((c) => c.args);

function backend(
  fail?: Record<string, unknown>,
  slow?: (cmd: string, args: Record<string, unknown>) => Promise<void> | undefined,
) {
  const handlers = byName({
    ...createCalendarHandlers(ACCOUNTS, null, NOW),
    ...createTasksHandlers(ACCOUNTS, null, NOW),
    ...createTemplateHandlers(ACCOUNTS, "none"),
    suggest_contacts: (a: { query: string }) =>
      "grace hopper".startsWith(a.query.toLowerCase())
        ? [{ name: "Grace Hopper", address: "grace@example.net" }]
        : [],
  });
  mockIPC(
    (cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args: a });
      if (fail?.[cmd]) throw fail[cmd];
      const wait = slow?.(cmd, a);
      return wait ? wait.then(() => handlers[cmd]?.(a)) : handlers[cmd]?.(a);
    },
    { shouldMockEvents: true },
  );
}

async function open() {
  render(<CalendarScreen />);
  await settle();
}

/** The open dialog with this name (the event popover, quick create, editor or a prompt). */
const dialog = (name: string | RegExp) => screen.getByRole("dialog", { name });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  calls = [];
  useAccountStore.setState({ accounts: ACCOUNTS as never });
  useCalendarStore.setState({
    mode: "calendar",
    view: "week",
    anchor: "2026-11-11",
    accounts: null,
    events: null,
    eventsFor: null,
    loadError: null,
    open: null,
    goToOpen: false,
  });
  useEditStore.setState({
    draft: null,
    editor: null,
    prompt: null,
    moving: {},
    removed: [],
    search: null,
    quickAdd: false,
    templateFrom: null,
  });
  useTemplatesStore.setState({ templates: null });
  useToastStore.setState({ toasts: [] });
});
afterEach(() => {
  Reflect.deleteProperty(document, "elementsFromPoint");
  clearMocks();
  vi.useRealTimers();
});

describe("creating events", () => {
  test("a click on the grid places an hour; the quick-create popover saves it", async () => {
    backend();
    await open();

    const monday = screen.getByRole("gridcell", { name: "Monday, November 9" });
    // jsdom has no layout, so the press lands at the top of the day.
    fireEvent.pointerDown(monday, { button: 0, clientX: 10, clientY: 0 });
    fireEvent.pointerUp(window);
    await flush();

    const quick = dialog("New event");
    expect(screen.getByRole("button", { name: /^\(No title\), 12:00 AM – 1:00 AM/ })).toHaveClass(
      "cal-event--draft",
    );
    fireEvent.change(within(quick).getByRole("textbox", { name: "Title" }), {
      target: { value: "Dentist" },
    });
    fireEvent.submit(quick);
    await settle();

    expect(sent("create_calendar_event")).toEqual([
      {
        accountId: "acc-personal",
        calendarId: "avery@example.com",
        sendUpdates: "none",
        edit: expect.objectContaining({
          summary: "Dentist",
          start: { ms: zonedMs("2026-11-09", 0, tz), timeZone: tz },
          end: { ms: zonedMs("2026-11-09", 60, tz), timeZone: tz },
        }),
      },
    ]);
    expect(screen.queryByRole("dialog", { name: "New event" })).toBeNull();
    expect(
      screen.getByRole("button", { name: /^Dentist, 12:00 AM – 1:00 AM/ }),
    ).toBeInTheDocument();
  });

  test("a press on a dated task doesn't place an event; an empty day in the band does", async () => {
    backend();
    await open();

    const task = screen
      .getByRole("button", { name: /^Task: Pick up dry cleaning/ })
      .closest<HTMLElement>(".task-chip")!;
    fireEvent.pointerDown(task, { button: 0 });
    fireEvent.pointerUp(window);
    await flush();
    expect(screen.queryByRole("dialog", { name: "New event" })).toBeNull();

    const sunday = document.querySelector<HTMLElement>(
      '[data-cal-drop="day"][data-date="2026-11-08"]',
    )!;
    fireEvent.pointerDown(sunday, { button: 0 });
    fireEvent.pointerUp(window);
    await flush();
    expect(within(dialog("New event")).getByRole("checkbox", { name: "All day" })).toBeChecked();
    expect(screen.getByRole("button", { name: /^\(No title\), all day/ })).toHaveClass(
      "cal-event--draft",
    );
  });

  test("`c` opens quick add; More options keeps the title, and guests get asked about", async () => {
    backend();
    await open();

    key("c");
    await flush();
    const quick = dialog("Quick add");
    fireEvent.change(within(quick).getByRole("textbox", { name: "Event, in words" }), {
      target: { value: "Offsite" },
    });
    fireEvent.click(within(quick).getByRole("button", { name: "More options" }));
    await flush();

    const editor = dialog("New event");
    expect(within(editor).getByRole("textbox", { name: "Title" })).toHaveValue("Offsite");
    const guests = within(editor).getByRole("combobox", { name: "Guests" });
    fireEvent.change(guests, { target: { value: "dana@example.com" } });
    fireEvent.keyDown(guests, { key: "Enter" });
    fireEvent.submit(editor.querySelector("form")!);
    await flush();

    fireEvent.click(
      within(dialog("Send invitation emails to guests?")).getByRole("button", { name: "Send" }),
    );
    await settle();
    expect(sent("create_calendar_event")[0]).toMatchObject({
      sendUpdates: "all",
      edit: { summary: "Offsite", attendees: [{ email: "dana@example.com", optional: false }] },
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("quick add", () => {
  const type = (text: string) =>
    fireEvent.change(
      within(dialog("Quick add")).getByRole("textbox", { name: "Event, in words" }),
      { target: { value: text } },
    );

  test("a sentence becomes the event; a picked contact is invited; Undo deletes it", async () => {
    backend();
    await open();
    fireEvent.click(screen.getByRole("button", { name: /^Create/ }));
    await flush();

    await typePaused(() => type("Lunch with Grace tomorrow at 1 at Joe's /team"));
    await settle();
    const quick = dialog("Quick add");
    expect(quick.querySelector(".cal-qa__mark--time")).toHaveTextContent("tomorrow at 1");
    expect(quick.querySelector(".cal-qa__mark--place")).toHaveTextContent("at Joe's");
    expect(quick.querySelector(".cal-qa__mark--guest")).toHaveTextContent("Grace");
    expect(quick.querySelector(".cal-qa__mark--calendar")).toHaveTextContent("/team");
    expect(within(quick).getByText("Lunch with Grace")).toBeInTheDocument();

    const who = within(quick).getByRole("combobox", { name: "Who Grace is" });
    expect(who).toHaveTextContent("Don't invite");
    fireEvent.click(who);
    fireEvent.click(screen.getByRole("option", { name: /grace@example\.net/ }));
    expect(who).toHaveTextContent(/grace@example\.net/);
    fireEvent.submit(quick.querySelector("form")!);
    await flush();
    fireEvent.click(
      within(dialog("Send invitation emails to guests?")).getByRole("button", { name: "Send" }),
    );
    await settle();

    expect(sent("create_calendar_event")).toEqual([
      {
        accountId: "acc-personal",
        calendarId: "team",
        sendUpdates: "all",
        edit: expect.objectContaining({
          summary: "Lunch with Grace",
          location: "Joe's",
          start: { ms: zonedMs("2026-11-12", 13 * 60, tz), timeZone: tz },
          end: { ms: zonedMs("2026-11-12", 14 * 60, tz), timeZone: tz },
          attendees: [{ email: "grace@example.net", optional: false }],
        }),
      },
    ]);
    expect(screen.queryByRole("dialog", { name: "Quick add" })).toBeNull();

    const toast = useToastStore.getState().toasts.slice(-1)[0];
    expect(toast.title).toBe("Added “Lunch with Grace”");
    await act(async () => toast.action!.run());
    await settle();
    expect(sent("delete_calendar_event")).toEqual([
      expect.objectContaining({ calendarId: "team", scope: "all", sendUpdates: "all" }),
    ]);
  });

  test("a name nobody picks invites no one, and a repeat is sent as a rule", async () => {
    backend();
    await open();
    key("c");
    await flush();
    type("Standup with Grace every other Tue at 10");
    fireEvent.submit(dialog("Quick add").querySelector("form")!);
    await settle();
    const [created] = sent("create_calendar_event");
    expect(created).toMatchObject({
      sendUpdates: "none",
      edit: {
        summary: "Standup with Grace",
        recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU"],
      },
    });
    expect((created.edit as Record<string, unknown>).attendees).toBeUndefined();
  });

  test("todo adds a Google Task with its due date", async () => {
    backend();
    await open();
    key("c");
    await flush();
    type("todo buy milk friday");
    const quick = dialog("Quick add");
    expect(within(quick).getByText("Buy milk")).toBeInTheDocument();
    fireEvent.submit(quick.querySelector("form")!);
    await settle();
    expect(sent("create_task")).toEqual([
      expect.objectContaining({
        accountId: "acc-personal",
        listId: "my-tasks",
        edit: { title: "Buy milk", due: "2026-11-13" },
      }),
    ]);
    expect(useToastStore.getState().toasts.slice(-1)[0]?.title).toBe("Added task “Buy milk”");
  });
});

describe("changing events", () => {
  test("`e` edits the open event; a save sends only what changed and asks about guests", async () => {
    backend();
    await open();

    fireEvent.click(screen.getByRole("button", { name: /^Team planning,/ }));
    await flush();
    key("e");
    await settle();

    const editor = dialog("Edit event");
    fireEvent.change(within(editor).getByRole("textbox", { name: "Title" }), {
      target: { value: "Team planning (Q1)" },
    });
    fireEvent.submit(editor.querySelector("form")!);
    await flush();
    fireEvent.click(
      within(dialog("Send update emails to guests?")).getByRole("button", { name: "Don't send" }),
    );
    await settle();

    expect(sent("update_calendar_event")).toEqual([
      {
        accountId: "acc-personal",
        calendarId: "team",
        eventId: "planning",
        scope: "this",
        edit: { summary: "Team planning (Q1)" },
        sendUpdates: "none",
      },
    ]);
    expect(screen.getByRole("button", { name: /^Team planning \(Q1\),/ })).toBeInTheDocument();
  });

  test("an event whose call is another provider's shows it as it is, not as Google Meet", async () => {
    backend();
    await open();

    fireEvent.click(screen.getByRole("button", { name: /^Team planning,/ }));
    await flush();
    key("e");
    await settle();

    const meet = within(dialog("Edit event")).getByRole("group", { name: "Google Meet" });
    expect(meet).toHaveTextContent("Microsoft Teams: teams.microsoft.com/");
    expect(meet).not.toHaveTextContent("A Google Meet link is added when you save");
    expect(within(meet).queryByRole("button", { name: "Remove" })).toBeNull();
    // The Teams link is in the description, not a conference: Meet can still be added.
    expect(
      within(meet).getByRole("button", { name: "Add Google Meet video conferencing" }),
    ).toBeInTheDocument();
  });

  test("an answer given on the website replaces the one just given in the popover", async () => {
    backend();
    await open();
    fireEvent.click(screen.getByRole("button", { name: /^Design review,/ }));
    await settle();
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await settle();
    expect(screen.getByRole("radio", { name: "Yes" })).toHaveAttribute("aria-checked", "true");
    await act(() =>
      respondToCalendarEvent("acc-work", "avery@example.org", "design-review", "this", "declined"),
    );
    await settle();
    expect(screen.getByRole("radio", { name: "No" })).toHaveAttribute("aria-checked", "true");
  });

  test("dragging an event to another day moves it there", async () => {
    backend();
    await open();

    const friday = screen.getByRole("gridcell", { name: "Friday, November 13" });
    const thursday = screen.getByRole("gridcell", { name: "Thursday, November 12" });
    let over = thursday;
    document.elementsFromPoint = () => [over];
    const lunch = screen.getByRole("button", { name: /^Lunch with Dana,/ });
    fireEvent.pointerDown(lunch, { button: 0, clientX: 10, clientY: 0 });
    over = friday;
    fireEvent.pointerMove(window, { clientX: 200, clientY: 0 });
    fireEvent.pointerUp(window);
    fireEvent.click(lunch);
    await settle();

    // The click that ends a drag doesn't open the event.
    expect(screen.queryByRole("dialog", { name: "Lunch with Dana" })).toBeNull();
    expect(sent("update_calendar_event")[0]).toMatchObject({
      eventId: "lunch",
      scope: "this",
      edit: {
        start: { ms: zonedMs("2026-11-13", 12 * 60, tz) },
        end: { ms: zonedMs("2026-11-13", 13 * 60, tz) },
      },
    });
    expect(within(friday).getByRole("button", { name: /^Lunch with Dana,/ })).toBeInTheDocument();
  });

  test("dragging a second event while the first is still saving leaves the first where it was dropped", async () => {
    let release = () => {};
    const saving = new Promise<void>((resolve) => (release = resolve));
    backend(undefined, (cmd, a) =>
      cmd === "update_calendar_event" && a.eventId === "lunch" ? saving : undefined,
    );
    await open();

    const friday = screen.getByRole("gridcell", { name: "Friday, November 13" });
    const thursday = screen.getByRole("gridcell", { name: "Thursday, November 12" });
    let over = thursday;
    document.elementsFromPoint = () => [over];
    const drag = (name: RegExp) => {
      over = thursday;
      fireEvent.pointerDown(screen.getByRole("button", { name }), {
        button: 0,
        clientX: 10,
        clientY: 0,
      });
      over = friday;
      fireEvent.pointerMove(window, { clientX: 200, clientY: 0 });
    };
    drag(/^Lunch with Dana,/);
    fireEvent.pointerUp(window);
    await settle();
    expect(sent("update_calendar_event")).toHaveLength(1);
    expect(within(friday).getByRole("button", { name: /^Lunch with Dana,/ })).toBeInTheDocument();

    // Lunch's save is still going: dragging 1:1 Alex doesn't put Lunch back.
    drag(/^1:1 Alex,/);
    expect(within(friday).getByRole("button", { name: /^1:1 Alex,/ })).toBeInTheDocument();
    expect(within(friday).getByRole("button", { name: /^Lunch with Dana,/ })).toBeInTheDocument();
    fireEvent.pointerUp(window);
    await settle();
    expect(within(friday).getByRole("button", { name: /^Lunch with Dana,/ })).toBeInTheDocument();

    release();
    await settle();
    expect(within(friday).getByRole("button", { name: /^Lunch with Dana,/ })).toBeInTheDocument();
    expect(within(friday).getByRole("button", { name: /^1:1 Alex,/ })).toBeInTheDocument();
    expect(useEditStore.getState().moving).toEqual({});
  });

  test("clicking an event while its move is saving, or cancelling a second drag, leaves it where it was dropped", async () => {
    let release = () => {};
    const saving = new Promise<void>((resolve) => (release = resolve));
    backend(undefined, (cmd) => (cmd === "update_calendar_event" ? saving : undefined));
    await open();

    const friday = screen.getByRole("gridcell", { name: "Friday, November 13" });
    const thursday = screen.getByRole("gridcell", { name: "Thursday, November 12" });
    let over = thursday;
    document.elementsFromPoint = () => [over];
    const lunch = () => screen.getByRole("button", { name: /^Lunch with Dana,/ });
    const onFriday = () =>
      expect(within(friday).getByRole("button", { name: /^Lunch with Dana,/ })).toBeInTheDocument();
    fireEvent.pointerDown(lunch(), { button: 0, clientX: 10, clientY: 0 });
    over = friday;
    fireEvent.pointerMove(window, { clientX: 200, clientY: 0 });
    fireEvent.pointerUp(window);
    await settle();
    onFriday();

    fireEvent.pointerDown(lunch(), { button: 0, clientX: 200, clientY: 0 });
    fireEvent.pointerUp(window);
    onFriday();
    fireEvent.pointerDown(lunch(), { button: 0, clientX: 200, clientY: 0 });
    over = thursday;
    fireEvent.pointerMove(window, { clientX: 10, clientY: 0 });
    fireEvent.keyDown(window, { key: "Escape" });
    onFriday();

    release();
    await settle();
    onFriday();
    expect(sent("update_calendar_event")).toHaveLength(1);
    expect(useEditStore.getState().moving).toEqual({});
  });

  test("a drag ends when the window loses focus, so a later release doesn't drop it", async () => {
    backend();
    await open();

    const friday = screen.getByRole("gridcell", { name: "Friday, November 13" });
    let over = screen.getByRole("gridcell", { name: "Thursday, November 12" });
    document.elementsFromPoint = () => [over];
    fireEvent.pointerDown(screen.getByRole("button", { name: /^Lunch with Dana,/ }), {
      button: 0,
    });
    over = friday;
    fireEvent.pointerMove(window, { clientX: 200, clientY: 0 });
    fireEvent.blur(window);
    fireEvent.pointerUp(window);
    await settle();

    expect(within(friday).queryByRole("button", { name: /^Lunch with Dana,/ })).toBeNull();
    expect(sent("update_calendar_event")).toEqual([]);
  });

  test("a save that ends after its form was closed leaves the one opened since alone", async () => {
    const releases: (() => void)[] = [];
    backend(undefined, (cmd) =>
      /^(create|update)_calendar_event$|^create_task$/.test(cmd)
        ? new Promise<void>((resolve) => releases.push(resolve))
        : undefined,
    );
    await open();
    const { accounts } = useCalendarStore.getState();
    const form = (summary: string) => ({
      ...newForm({
        accountId: accounts![0].accountId,
        calendarId: "avery@example.com",
        zone: tz,
        allDay: false,
        start: zonedMs("2026-11-12", 600, tz),
        end: zonedMs("2026-11-12", 660, tz),
      }),
      summary,
    });
    const times = {
      allDay: false,
      start: zonedMs("2026-11-12", 600, tz),
      end: zonedMs("2026-11-12", 660, tz),
    };
    const release = async () => {
      releases.shift()!();
      await settle();
    };

    await act(async () => void startDraft(times));
    await act(async () => void saveDraft());
    await act(async () => {
      cancelDraft();
      startDraft(times);
    });
    await release();
    expect(useEditStore.getState().draft).not.toBeNull();
    await act(async () => cancelDraft());

    for (const save of [
      // On a day and calendar the newer quick add doesn't start from.
      () =>
        saveQuickAdd({
          ...form("One"),
          calendarId: "team",
          startDate: "2026-12-15",
          endDate: "2026-12-15",
        }),
      () => saveQuickTask("acc-personal", "my-tasks", { title: "Milk", due: null }),
    ]) {
      await act(async () => openQuickAdd());
      await act(async () => void save());
      await act(async () => {
        closeQuickAdd();
        openQuickAdd();
      });
      await release();
      expect(useEditStore.getState().quickAdd).toBe(true);
      expect(useCalendarStore.getState().anchor).toBe("2026-11-11");
      expect(defaultCalendar()?.calendar.id).toBe("avery@example.com");
    }
    await act(async () => closeQuickAdd());

    const event = useCalendarStore.getState().events!.find((e) => e.id === "lunch")!;
    const initial = form("Lunch");
    for (const spec of [
      { form: initial, initial: null, event: null, detail: null },
      { form: initial, initial, event, detail: null },
    ]) {
      const other = { form: form("Two"), initial: null, event: null, detail: null };
      await act(async () => useEditStore.setState({ editor: spec }));
      await act(async () => void saveEditor(spec, form("Changed")));
      await act(async () => useEditStore.setState({ editor: other }));
      await release();
      expect(useEditStore.getState().editor).toBe(other);
    }
  });

  test("when the move to another calendar fails after the changes were saved, a retry only moves it", async () => {
    const fail: Record<string, unknown> = {
      move_calendar_event: { code: "network", message: "You're offline." },
    };
    backend(fail);
    await open();
    fireEvent.click(screen.getByRole("button", { name: /^Lunch with Dana,/ }));
    await flush();
    key("e");
    await settle();
    const editor = dialog("Edit event");
    fireEvent.change(within(editor).getByRole("textbox", { name: "Title" }), {
      target: { value: "Lunch at noon" },
    });
    fireEvent.click(within(editor).getByRole("combobox", { name: "Calendar" }));
    fireEvent.click(screen.getByRole("option", { name: /team/i }));
    fireEvent.submit(editor.querySelector("form")!);
    await settle();

    expect(within(editor).getByRole("alert")).toHaveTextContent(
      "Your changes were saved, but the event couldn't be moved to the other calendar. You're offline.",
    );
    expect(within(editor).getByRole("textbox", { name: "Title" })).toHaveValue("Lunch at noon");
    expect(screen.getByRole("button", { name: /^Lunch at noon,/ })).toBeInTheDocument();

    delete fail.move_calendar_event;
    fireEvent.submit(editor.querySelector("form")!);
    await settle();
    expect(sent("update_calendar_event")).toHaveLength(1);
    expect(sent("move_calendar_event")).toHaveLength(2);
    expect(screen.queryByRole("dialog", { name: "Edit event" })).toBeNull();
  });

  test("a repeat saved without the move to another calendar closes the editor and says so", async () => {
    backend({ move_calendar_event: { code: "network", message: "You're offline." } });
    await open();
    const event = useCalendarStore.getState().events!.find((e) => e.id === "lunch")!;
    const initial = newForm({
      accountId: event.accountId,
      calendarId: event.calendarId,
      zone: tz,
      allDay: false,
      start: event.start.ms!,
      end: event.end.ms!,
    });
    const spec = { form: initial, initial, event, detail: null };
    const { rule } = repeatPresets(initial.startDate).find((p) => p.id === "weekly")!;
    const weekly = { kind: "rule" as const, rule };
    await act(async () => useEditStore.setState({ editor: spec }));
    const repeat = { ...initial, calendarId: "team", repeat: weekly };
    await act(() => saveEditor(spec, repeat));
    expect(sent("update_calendar_event")).toHaveLength(1);
    // Left open, its next change would ask about one event of the series without knowing which.
    expect(useEditStore.getState().editor).toBeNull();
    expect(useToastStore.getState().toasts.slice(-1)[0]?.title).toBe(
      "Your changes were saved, but the event couldn't be moved to the other calendar",
    );
  });

  test("backing out of a second move leaves the event where the first one is saving it", async () => {
    let release = () => {};
    const saving = new Promise<void>((resolve) => (release = resolve));
    backend(undefined, (cmd) => (cmd === "update_calendar_event" ? saving : undefined));
    await open();
    const event = useCalendarStore.getState().events!.find((e) => e.recurring && !e.allDay)!;
    const by = (hours: number) =>
      [event.start, event.end].map((t) => ({ ...t, ms: t.ms! + hours * 3_600_000 }));
    const drop = async (hours: number, answer: string | null) => {
      const [start, end] = by(hours);
      await act(async () => void moveEvent(event, start, end));
      await act(async () => useEditStore.getState().prompt!.resolve(answer));
      await settle();
    };
    await drop(1, "this");
    await drop(3, null);
    const [start, end] = by(1);
    expect(Object.values(useEditStore.getState().moving)).toEqual([{ start, end }]);
    release();
    await settle();
    expect(useEditStore.getState().moving).toEqual({});
  });

  test("a new event Google refuses keeps the editor open rather than saying it saved", async () => {
    backend({ create_calendar_event: { code: "network", message: "offline" } });
    const form = newForm({
      accountId: "acc-personal",
      calendarId: "avery@example.com",
      zone: tz,
      allDay: false,
      start: zonedMs("2026-11-12", 10 * 60, tz),
      end: zonedMs("2026-11-12", 11 * 60, tz),
    });
    const result = await saveEditor({ form, initial: null, event: null, detail: null }, form);
    expect(result).toEqual({ kind: "cancelled" });
    expect(sent("create_calendar_event")).toHaveLength(1);
  });

  test("a change made elsewhere first says so and reads the calendar again", async () => {
    backend({ update_calendar_event: { code: "conflict", message: "412" } });
    await open();

    const friday = screen.getByRole("gridcell", { name: "Friday, November 13" });
    let over = screen.getByRole("gridcell", { name: "Thursday, November 12" });
    document.elementsFromPoint = () => [over];
    fireEvent.pointerDown(screen.getByRole("button", { name: /^Lunch with Dana,/ }), {
      button: 0,
    });
    over = friday;
    fireEvent.pointerMove(window, { clientX: 200, clientY: 0 });
    fireEvent.pointerUp(window);
    await settle();

    expect(useToastStore.getState().toasts.map((t) => t.title)).toEqual([
      "This event was changed somewhere else",
    ]);
    expect(sent("calendar_sync_now")).toEqual([{ accountId: "acc-personal" }]);
    // Snapped back.
    expect(within(friday).queryByRole("button", { name: /^Lunch with Dana,/ })).toBeNull();
  });

  test("one occurrence can move to another day alone", async () => {
    backend();
    await open();
    await act(() => useCalendarStore.getState().goTo("2026-11-16"));
    await settle();

    fireEvent.click(screen.getByRole("button", { name: /^Standup,/ }));
    await flush();
    key("e");
    await settle();
    const editor = dialog("Edit event");
    const date = within(editor).getByLabelText("Date");
    fireEvent.change(date, { target: { value: "2026-11-18" } });
    fireEvent.blur(date);
    fireEvent.submit(editor.querySelector("form")!);
    await flush();
    const prompt = dialog("Edit repeating event");
    fireEvent.click(within(prompt).getByRole("radio", { name: "This event" }));
    fireEvent.click(within(prompt).getByRole("button", { name: "OK" }));
    await settle();

    const [{ scope, edit }] = sent("update_calendar_event") as never as [
      { scope: string; edit: object },
    ];
    expect([scope, Object.keys(edit)]).toEqual(["this", ["start", "end"]]);
  });

  test("an event can start repeating", async () => {
    backend();
    await open();
    fireEvent.click(screen.getByRole("button", { name: /^Lunch with Dana,/ }));
    await flush();
    key("e");
    await settle();
    const editor = dialog("Edit event");
    fireEvent.click(within(editor).getByRole("combobox", { name: "Repeat" }));
    fireEvent.click(screen.getByRole("option", { name: "Daily" }));
    fireEvent.submit(editor.querySelector("form")!);
    await settle();
    expect(sent("update_calendar_event")).toMatchObject([
      { edit: { recurrence: ["RRULE:FREQ=DAILY"] } },
    ]);
  });

  test("deleting a repeating event asks which events", async () => {
    backend();
    await open();

    fireEvent.click(screen.getByRole("button", { name: /^Standup \(moved\),/ }));
    await flush();
    fireEvent.click(
      within(dialog("Standup (moved)")).getByRole("button", { name: "Delete event" }),
    );
    await flush();
    const prompt = dialog("Delete repeating event");
    fireEvent.click(within(prompt).getByRole("radio", { name: "This and following events" }));
    fireEvent.click(within(prompt).getByRole("button", { name: "OK" }));
    await settle();

    expect(sent("delete_calendar_event")).toEqual([
      {
        accountId: "acc-personal",
        calendarId: "avery@example.com",
        eventId: "standup_20261109",
        scope: "following",
        sendUpdates: "none",
      },
    ]);
    expect(screen.queryByRole("button", { name: /^Standup/ })).toBeNull();
  });

  test("events on read-only calendars and others' invites can't be changed", async () => {
    backend();
    await open();

    const holiday = screen.getByRole("button", { name: /^Veterans Day,/ });
    expect(holiday).not.toHaveClass("cal-event--editable");
    fireEvent.click(holiday);
    await flush();
    const pop = dialog("Veterans Day");
    expect(within(pop).queryByRole("button", { name: "Edit event" })).toBeNull();
    expect(within(pop).queryByRole("button", { name: "Delete event" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^Design review,/ }));
    await flush();
    const invite = dialog("Design review");
    expect(within(invite).queryByRole("button", { name: "Edit event" })).toBeNull();
    // A guest can still take it off their own calendar.
    expect(within(invite).getByRole("button", { name: "Delete event" })).toBeInTheDocument();
  });

  test("copy to another account's calendar", async () => {
    backend();
    await open();

    fireEvent.click(screen.getByRole("button", { name: /^Lunch with Dana,/ }));
    await flush();
    fireEvent.click(within(dialog("Lunch with Dana")).getByRole("button", { name: "Options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy to avery@example.org" }));
    await settle();

    expect(sent("copy_calendar_event")).toEqual([
      {
        accountId: "acc-personal",
        calendarId: "avery@example.com",
        eventId: "lunch",
        toAccountId: "acc-work",
        toCalendarId: "avery@example.org",
      },
    ]);
    expect(screen.getAllByRole("button", { name: /^Lunch with Dana,/ })).toHaveLength(2);
  });
});

describe("templates", () => {
  /** Lunch with Dana's Options menu › Save as template…, named `name`. */
  async function saveLunchAs(name: string) {
    fireEvent.click(screen.getByRole("button", { name: /^Lunch with Dana,/ }));
    await flush();
    fireEvent.click(within(dialog("Lunch with Dana")).getByRole("button", { name: "Options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Save as template…" }));
    await settle();
    const save = dialog("Save as template");
    const field = within(save).getByRole("textbox", { name: "Template name" });
    expect(field).toHaveValue("Lunch with Dana");
    fireEvent.change(field, { target: { value: name } });
    fireEvent.submit(save.querySelector("form")!);
    await settle();
  }

  test("save an event as a template; a taken name asks to replace it", async () => {
    backend();
    await open();
    await saveLunchAs("Lunch");

    expect(sent("save_event_template")).toEqual([
      {
        name: "Lunch",
        replace: false,
        fields: expect.objectContaining({
          summary: "Lunch with Dana",
          allDay: false,
          length: 60,
          accountId: "acc-personal",
          calendarId: "avery@example.com",
          location: "Tartine, 600 Guerrero St, San Francisco, CA 94110",
        }),
      },
    ]);
    expect(screen.queryByRole("dialog", { name: "Save as template" })).toBeNull();
    expect(useToastStore.getState().toasts.slice(-1)[0]?.title).toBe("Saved template “Lunch”");

    await saveLunchAs("lunch");
    const save = dialog("Save as template");
    expect(within(save).getByRole("alert")).toHaveTextContent(
      "There's already a template called “Lunch”.",
    );
    fireEvent.click(within(save).getByRole("button", { name: "Replace" }));
    await settle();
    expect(sent("save_event_template").slice(-1)[0]).toMatchObject({
      name: "lunch",
      replace: true,
    });
    expect(useTemplatesStore.getState().templates?.map((t) => t.name)).toEqual(["lunch"]);
  });

  test("quick add starts from a template typed or picked, with the sentence's time", async () => {
    backend();
    await open();
    await saveLunchAs("Lunch");

    key("c");
    await flush();
    const quick = dialog("Quick add");
    fireEvent.click(within(quick).getByRole("button", { name: "Lunch" }));
    const field = within(quick).getByRole("textbox", { name: "Event, in words" });
    expect(field).toHaveValue("Lunch ");
    fireEvent.change(field, { target: { value: "Lunch friday at 12:30 to go /team" } });
    expect(quick.querySelector(".cal-qa__mark--template")).toHaveTextContent("Lunch");
    expect(within(quick).getByRole("button", { name: "Lunch" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(quick).getByText("Lunch with Dana to go")).toBeInTheDocument();

    fireEvent.submit(quick.querySelector("form")!);
    await settle();
    expect(sent("create_calendar_event")).toEqual([
      expect.objectContaining({
        accountId: "acc-personal",
        calendarId: "team",
        edit: expect.objectContaining({
          summary: "Lunch with Dana to go",
          location: "Tartine, 600 Guerrero St, San Francisco, CA 94110",
          start: { ms: zonedMs("2026-11-13", 12 * 60 + 30, tz), timeZone: tz },
          end: { ms: zonedMs("2026-11-13", 13 * 60 + 30, tz), timeZone: tz },
        }),
      }),
    ]);
  });
});

describe("search", () => {
  test("`/` searches cached events; picking one opens it on its day", async () => {
    backend();
    await open();

    key("/");
    await flush();
    const input = screen.getByRole("combobox", { name: "Search events" });
    await typePaused(() => fireEvent.change(input, { target: { value: "lunch tartine" } }));
    await flush();

    const results = screen.getByRole("listbox", { name: "Matching events" });
    expect(within(results).getAllByRole("option")).toHaveLength(1);
    expect(sent("search_calendar_events")[0]).toMatchObject({
      query: "lunch tartine",
      timeZone: tz,
    });

    fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
    expect(screen.queryByRole("search")).toBeNull();
    expect(dialog("Lunch with Dana")).toBeInTheDocument();
  });

  test("results follow the calendars shown, and an event still going isn't past", async () => {
    backend();
    await open();
    key("/");
    await flush();
    const input = screen.getByRole("combobox", { name: "Search events" });
    await typePaused(() => fireEvent.change(input, { target: { value: "s" } }));
    const row = (name: string) =>
      within(screen.getByRole("listbox")).queryByText(name)?.closest("li") ?? null;
    expect(row("Design Summit")).not.toHaveClass("cal-search__row--past");
    expect(row("Team planning")).toBeInTheDocument();
    fireEvent.pointerMove(row("Design Summit")!);

    await typePaused(() => fireEvent.click(screen.getByRole("checkbox", { name: "Team" })));
    await typePaused(() => {});
    expect(row("Team planning")).toBeNull();
    expect(row("Design Summit")).toHaveAttribute("aria-selected", "true");
  });

  test("the results stay where they're scrolled to when the calendar is read again", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      backend();
      await open();
      key("/");
      await flush();
      const input = screen.getByRole("combobox", { name: "Search events" });
      await typePaused(() => fireEvent.change(input, { target: { value: "s" } }));
      expect(scroll).toHaveBeenCalledTimes(1);
      await typePaused(() => void useCalendarStore.getState().loadEvents());
      await typePaused(() => {});
      expect(sent("search_calendar_events")).toHaveLength(2);
      expect(scroll).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(scroll).toHaveBeenCalledTimes(2);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  test("searching closes the open event; asking again keeps what's typed and goes back to it", async () => {
    backend();
    await open();
    fireEvent.click(screen.getByRole("button", { name: /^Lunch with Dana,/ }));
    await flush();
    key("/");
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();

    const input = screen.getByRole("combobox", { name: "Search events" });
    await typePaused(() => fireEvent.change(input, { target: { value: "lunch" } }));
    input.blur();
    fireEvent.click(screen.getByRole("button", { name: "Search events" }));
    expect(input).toHaveValue("lunch");
    expect(input).toHaveFocus();
  });

  test("picking a view or a day leaves the results for the grid", async () => {
    backend();
    await open();
    for (const [role, name] of [
      ["radio", "Month"],
      ["button", "Today"],
    ]) {
      key("/");
      await flush();
      expect(screen.getByRole("search")).toBeInTheDocument();
      fireEvent.click(screen.getByRole(role, { name }));
      await settle();
      expect(screen.queryByRole("search"), name).toBeNull();
    }
  });

  test("a late answer to an older search doesn't replace the newer one", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    backend(undefined, (cmd, args) =>
      cmd === "search_calendar_events" && args.query === "lunch" ? held : undefined,
    );
    await open();

    key("/");
    await flush();
    const input = screen.getByRole("combobox", { name: "Search events" });
    await typePaused(() => fireEvent.change(input, { target: { value: "lunch" } }));
    await typePaused(() => fireEvent.change(input, { target: { value: "planning" } }));
    await flush();
    release();
    await settle();

    const results = screen.getByRole("listbox", { name: "Matching events" });
    expect(
      within(results)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([expect.stringContaining("Team planning")]);
  });
});
