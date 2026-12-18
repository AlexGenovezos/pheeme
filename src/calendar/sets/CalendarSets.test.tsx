import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { undoLatest, useToastStore } from "../../components/ui/Toast";
import { registry } from "../../keyboard/registry";
import { useGlobalShortcuts } from "../../keyboard/useCommands";
import type { CalendarAccount, TasksAccount } from "../../lib/tauri";
import { useTasksStore } from "../../tasks/tasksStore";
import { useCalendarStore } from "../calendarStore";
import { CalendarSets } from "./CalendarSets";
import { calendarKey, SETS_KEY } from "./sets";
import { deleteSet, renameSet, updateSet, useSetsStore } from "./setsStore";
import { useSetCommands } from "./useSetCommands";

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const settle = async () => {
  for (let i = 0; i < 4; i++) await flush();
};

const cal = (id: string, hidden: boolean) => ({
  id,
  summary: id,
  backgroundColor: "#9fe1e7",
  foregroundColor: "#000000",
  accessRole: "owner",
  primary: false,
  hidden,
});

const calendars = (): CalendarAccount[] => [
  {
    accountId: "work",
    email: "me@work.example",
    access: { status: "on", message: null, enableUrl: null, syncedAt: null },
    timeZone: "UTC",
    weekStart: 1,
    calendars: [cal("standup", false)],
  },
  {
    accountId: "home",
    email: "me@home.example",
    access: { status: "on", message: null, enableUrl: null, syncedAt: null },
    timeZone: "UTC",
    weekStart: 1,
    calendars: [cal("family", true)],
  },
];

const taskAccounts = (): TasksAccount[] => [
  {
    accountId: "work",
    email: "me@work.example",
    access: { status: "on", message: null, enableUrl: null, syncedAt: null },
    lists: [{ id: "sprint", title: "Sprint", hidden: false }],
  } as TasksAccount,
];

let hides: Array<{ cmd: string; args: Record<string, unknown> }>;

beforeEach(() => {
  hides = [];
  localStorage.clear();
  useSetsStore.setState({ sets: [], naming: null });
  useToastStore.setState({ toasts: [] });
  useCalendarStore.setState({ accounts: calendars() });
  useTasksStore.setState({ accounts: taskAccounts() });
  mockIPC((cmd, args) => {
    if (cmd === "set_calendar_hidden" || cmd === "set_task_list_hidden") {
      hides.push({ cmd, args: args as Record<string, unknown> });
      return null;
    }
    if (cmd.startsWith("calendar_") || cmd.startsWith("tasks_") || cmd.startsWith("get_"))
      return [];
    return null;
  });
});

afterEach(() => clearMocks());

function Harness() {
  useGlobalShortcuts();
  useSetCommands();
  return <CalendarSets />;
}

const saveAs = async (name: string) => {
  fireEvent.click(screen.getByRole("button", { name: /as a set|from what's shown/ }));
  const field = screen.getByRole("textbox");
  fireEvent.change(field, { target: { value: name } });
  fireEvent.keyDown(field, { key: "Enter" });
  await settle();
};

const setButton = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });

test("saving what's shown makes a set that is marked as shown, and is kept", async () => {
  render(<Harness />);
  await saveAs("Work");
  expect(setButton("Work").getAttribute("aria-pressed")).toBe("true");
  const stored = JSON.parse(localStorage.getItem(SETS_KEY)!) as Array<{
    name: string;
    shown: string[];
  }>;
  expect(stored).toHaveLength(1);
  expect(stored[0].name).toBe("Work");
  expect(stored[0].shown).toContain(calendarKey("work", "standup"));
  expect(stored[0].shown).not.toContain(calendarKey("home", "family"));
});

test("clicking a set shows its calendars and lists and hides the others", async () => {
  render(<Harness />);
  await saveAs("Work");
  // Switch to everything personal by hand, and save that too.
  await act(() =>
    useCalendarStore.getState().setHiddenMany([
      { accountId: "work", calendarId: "standup", hidden: true },
      { accountId: "home", calendarId: "family", hidden: false },
    ]),
  );
  await act(() =>
    useTasksStore
      .getState()
      .setListsHidden([{ accountId: "work", listId: "sprint", hidden: true }]),
  );
  await saveAs("Personal");
  expect(setButton("Personal").getAttribute("aria-pressed")).toBe("true");
  expect(setButton("Work").getAttribute("aria-pressed")).toBe("false");
  hides = [];

  fireEvent.click(setButton("Work"));
  await settle();
  expect(hides).toEqual([
    {
      cmd: "set_calendar_hidden",
      args: { accountId: "work", calendarId: "standup", hidden: false },
    },
    { cmd: "set_calendar_hidden", args: { accountId: "home", calendarId: "family", hidden: true } },
    { cmd: "set_task_list_hidden", args: { accountId: "work", listId: "sprint", hidden: false } },
  ]);
  expect(setButton("Work").getAttribute("aria-pressed")).toBe("true");
  const work = useCalendarStore.getState().accounts![0].calendars[0];
  expect(work.hidden).toBe(false);

  // Its key switches back too: Personal is the second set.
  hides = [];
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true }));
  });
  await settle();
  expect(hides.map((h) => h.args.hidden)).toEqual([true, false, true]);
  expect(setButton("Personal").getAttribute("aria-pressed")).toBe("true");
});

test("the first sets are listed in the palette with the keys 1 to 9", async () => {
  render(<Harness />);
  await saveAs("Work");
  await saveAs("Personal");
  const cmds = registry.list().filter((c) => c.id.startsWith("calendar.set"));
  expect(cmds.map((c) => [c.id, c.title, c.shortcut])).toEqual([
    ["calendar.set.1", "Show set: Work", "1"],
    ["calendar.set.2", "Show set: Personal", "2"],
    ["calendar.sets.new", "Save shown calendars as a set…", undefined],
  ]);
});

test("Escape drops the name, and a taken name keeps the field open", async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Save what's shown as a set" }));
  const field = screen.getByRole("textbox");
  fireEvent.change(field, { target: { value: "Work" } });
  fireEvent.keyDown(field, { key: "Escape" });
  fireEvent.blur(field);
  await settle();
  expect(useSetsStore.getState().sets).toEqual([]);
  expect(screen.queryByRole("textbox")).toBeNull();

  await saveAs("Work");
  fireEvent.click(screen.getByRole("button", { name: "New set from what's shown" }));
  const again = screen.getByRole("textbox");
  fireEvent.change(again, { target: { value: "work" } });
  fireEvent.keyDown(again, { key: "Enter" });
  expect(screen.getByRole("textbox").getAttribute("aria-invalid")).toBe("true");
  expect(useSetsStore.getState().sets).toHaveLength(1);
});

test("the name field takes the row it will fill, so nothing below moves", async () => {
  render(<Harness />);
  await saveAs("Work");
  const rows = () => screen.getByRole("list", { name: "Calendar sets" }).children.length;
  expect(rows()).toBe(2);
  fireEvent.click(screen.getByRole("button", { name: "New set from what's shown" }));
  expect(rows()).toBe(2);
  act(() =>
    useSetsStore.setState({ naming: { kind: "rename", id: useSetsStore.getState().sets[0].id } }),
  );
  expect(rows()).toBe(2);
});

test("a set whose accounts are all gone says so and changes nothing", async () => {
  useCalendarStore.setState({ accounts: calendars().slice(0, 1) });
  render(<Harness />);
  await saveAs("Work");
  act(() => {
    useCalendarStore.setState({ accounts: calendars().slice(1) });
    useTasksStore.setState({ accounts: [] });
  });
  const button = setButton("Work");
  expect(button.getAttribute("aria-description")).toBe("None of its calendars are connected now");
  hides = [];
  fireEvent.click(button);
  await settle();
  expect(hides).toEqual([]);
});

test("rename, update to what's shown, and delete with Undo", async () => {
  render(<Harness />);
  await saveAs("Work");
  const id = useSetsStore.getState().sets[0].id;
  act(() => {
    expect(renameSet(id, "Office")).toBe(true);
  });
  expect(setButton("Office")).toBeTruthy();

  await act(() => useCalendarStore.getState().setHidden("home", "family", false));
  expect(setButton("Office").getAttribute("aria-pressed")).toBe("false");
  act(() => updateSet(id));
  expect(setButton("Office").getAttribute("aria-pressed")).toBe("true");

  act(() => deleteSet(id));
  expect(screen.queryByRole("button", { name: /^Office/ })).toBeNull();
  expect(JSON.parse(localStorage.getItem(SETS_KEY)!)).toEqual([]);
  act(() => {
    undoLatest();
  });
  expect(setButton("Office")).toBeTruthy();
  expect(JSON.parse(localStorage.getItem(SETS_KEY)!)).toHaveLength(1);
});

test("updating while task lists are loading leaves the saved set intact", async () => {
  render(<Harness />);
  await saveAs("Work");
  const before = useSetsStore.getState().sets[0];
  act(() => {
    useTasksStore.setState({ accounts: null });
    updateSet(before.id);
  });
  expect(useSetsStore.getState().sets[0]).toEqual(before);
  expect(useToastStore.getState().toasts[0]?.title).toMatch(/task lists/i);
});

test("a partial failure stays visible after refreshing the successful calendar changes", async () => {
  mockIPC((cmd, args) => {
    if (cmd === "set_calendar_hidden" && (args as { accountId: string }).accountId === "work")
      throw { code: "offline", message: "Couldn't save the change" };
    return [];
  });
  await useCalendarStore.getState().setHiddenMany([
    { accountId: "work", calendarId: "standup", hidden: true },
    { accountId: "home", calendarId: "family", hidden: false },
  ]);
  expect(useCalendarStore.getState().accounts?.map((a) => a.calendars[0].hidden)).toEqual([
    false,
    false,
  ]);
  expect(useToastStore.getState().toasts[0]?.description).toBe("Couldn't save the change");
});
