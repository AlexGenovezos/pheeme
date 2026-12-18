import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AvailabilityResult, BusyInterval } from "../../lib/tauri";
import { createCalendarHandlers } from "../../preview/calendar";
import { byName } from "../../preview/handlers";
import { useAccountStore } from "../../store/accountStore";
import { startDraft } from "../actions";
import { useCalendarStore } from "../calendarStore";
import { zonedMs } from "../dates";
import { useEditStore } from "../editStore";
import { QuickCreate } from "../QuickCreate";
import { MeetWith } from "./MeetWithSection";
import { MeetWithOverlay } from "./MeetWithOverlay";
import { useMeetWithStore } from "./meetWithStore";
import { useMeetWithSync } from "./useMeetWith";

const TZ = "America/New_York";
const ACCOUNTS = [
  { id: "acc-work", email: "me@example.com" },
  { id: "acc-home", email: "me@home.example" },
];
const at = (date: string, h: number, m = 0) => zonedMs(date, h * 60 + m, TZ);
// Monday 2026-11-16, 8:00 in New York.
const NOW = at("2026-11-16", 8);

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const settle = async () => {
  for (let i = 0; i < 5; i++) await flush();
};

let asked: Array<Record<string, unknown>>;
let answer: (args: Record<string, unknown>) => AvailabilityResult | Promise<AvailabilityResult>;

/** Sam is busy 9–10 every weekday; priya's calendar isn't shared. */
function samAndPriya(args: Record<string, unknown>): AvailabilityResult {
  const from = Number(args.fromMs);
  const to = Number(args.toMs);
  const busy: BusyInterval[] = [];
  for (let d = 16; d <= 30; d++) {
    const day = `2026-11-${d}`;
    const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    busy.push({ startMs: at(day, 9), endMs: at(day, 10) });
  }
  return {
    you: { email: "me@example.com", status: "known", busy: [] },
    guests: (args.emails as string[]).map((email) =>
      email.startsWith("priya")
        ? { email, status: "unknown" as const, reason: "notFound" }
        : {
            email,
            status: "known" as const,
            busy: busy.filter((b) => b.startMs < to && b.endMs > from),
          },
    ),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  asked = [];
  answer = samAndPriya;
  useAccountStore.setState({ accounts: ACCOUNTS as never });
  useCalendarStore.setState({ mode: "calendar", view: "week", anchor: "2026-11-16", open: null });
  useMeetWithStore.setState({ people: [], accountId: null, reload: 0, load: null, note: null });
  useEditStore.setState({ draft: null, editor: null });
  const handlers = byName(createCalendarHandlers(ACCOUNTS, null, NOW, TZ));
  mockIPC(
    (cmd, args) => {
      if (cmd === "calendar_availability") {
        asked.push(args as Record<string, unknown>);
        return answer(args as Record<string, unknown>);
      }
      if (cmd === "suggest_contacts")
        return [{ name: "Sam Ortiz", address: "sam@example.com" }].filter((s) =>
          s.name.toLowerCase().includes(String((args as { query: string }).query).toLowerCase()),
        );
      return handlers[cmd]?.((args ?? {}) as Record<string, unknown>);
    },
    { shouldMockEvents: true },
  );
});
afterEach(() => {
  clearMocks();
  vi.useRealTimers();
});

function Screen() {
  useMeetWithSync();
  return (
    <>
      <MeetWith />
      <div data-testid="monday" style={{ position: "relative" }}>
        <MeetWithOverlay date="2026-11-16" tz={TZ} />
      </div>
    </>
  );
}

async function renderScreen() {
  await act(() => useCalendarStore.getState().loadAccounts());
  const view = render(<Screen />);
  await settle();
  return view;
}

async function addPerson(text: string) {
  const field = screen.getByRole("combobox", { name: "Add people" });
  fireEvent.focus(field);
  fireEvent.change(field, { target: { value: text } });
  await settle();
  fireEvent.keyDown(field, { key: "Enter" });
  await settle();
}

const people = () => within(screen.getByRole("list", { name: "People to meet with" }));

describe("Meet with", () => {
  test("draws every control from the first frame, disabled until someone is picked", async () => {
    await renderScreen();
    expect(screen.getByRole("heading", { name: "Meet with" })).toBeInTheDocument();
    expect(people().getByText(/Pick up to 4 people/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Find a time" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Their busy times show on your calendar.");
    // Two accounts with calendars: the one asked about can be chosen.
    expect(
      screen.getByRole("combobox", { name: "Account to check availability with" }),
    ).toHaveTextContent("me@example.com");
    expect(asked).toEqual([]);
  });

  test("a contact picked from suggestions has the week's busy time read and drawn", async () => {
    const { getByTestId } = await renderScreen();
    await addPerson("sam");

    expect(people().getByText("Sam Ortiz")).toBeInTheDocument();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      accountId: "acc-work",
      emails: ["sam@example.com"],
      fromMs: at("2026-11-15", 0),
      toMs: at("2026-11-22", 0),
    });
    // Mon–Fri, 9–10 each.
    expect(people().getByText("5 busy")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Click a free time to invite them.");

    const monday = getByTestId("monday");
    const lane = monday.querySelector<HTMLElement>(
      '.meet-overlay__lane[data-person="sam@example.com"]',
    )!;
    expect(lane.style.getPropertyValue("--meet-start")).toBe("9");
    expect(lane.style.getPropertyValue("--meet-hours")).toBe("1");
    expect(monday.querySelectorAll(".meet-overlay__busy")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Remove Sam Ortiz" }));
    await settle();
    expect(monday.querySelector(".meet-overlay")).toBeNull();
  });

  test("someone whose calendar isn't shared is said so, and shades nothing", async () => {
    const { getByTestId } = await renderScreen();
    await addPerson("priya@other.org");
    expect(people().getByText("priya@other.org")).toBeInTheDocument();
    expect(people().getByText("Not shared")).toBeInTheDocument();
    expect(
      getByTestId("monday").querySelectorAll(".meet-overlay__busy, .meet-overlay__lane"),
    ).toHaveLength(0);
  });

  test("turns away your own address and anything that isn't one, with a note", async () => {
    await renderScreen();
    await addPerson("me@example.com");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Your own busy time is already on the calendar.",
    );
    expect(asked).toEqual([]);
  });

  test("asks for the free/busy permission when it's missing, and holds Find a time back", async () => {
    answer = () => {
      throw {
        code: "missing_scope",
        message: "Allow Pheeme to see guests' availability on Google Calendar.",
      };
    };
    await renderScreen();
    await addPerson("sam@example.com");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Allow Pheeme to see other people's availability.",
    );
    expect(within(screen.getByRole("status")).getByRole("button", { name: "Allow" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Find a time" })).toBeDisabled();
    expect(people().getByText("sam@example.com")).toBeInTheDocument();
  });

  test("a time picked on the grid becomes an event with them as guests, on the account asked", async () => {
    await renderScreen();
    fireEvent.click(screen.getByRole("combobox", { name: "Account to check availability with" }));
    fireEvent.click(screen.getByRole("option", { name: "me@home.example" }));
    await addPerson("sam");
    expect(asked[asked.length - 1]).toMatchObject({ accountId: "acc-home" });

    act(
      () =>
        void startDraft({ allDay: false, start: at("2026-11-17", 11), end: at("2026-11-17", 12) }),
    );
    const form = useEditStore.getState().draft!.form;
    expect(form.guests).toEqual([
      { name: "Sam Ortiz", address: "sam@example.com", optional: false },
    ]);
    expect(form.accountId).toBe("acc-home");
    expect(form.calendarId).toBe("me@home.example");
  });

  test("the new event's popover says who it's with and whether they're free then", async () => {
    await renderScreen();
    await addPerson("sam");
    render(<QuickCreate />);
    act(
      () =>
        void startDraft({ allDay: false, start: at("2026-11-17", 9), end: at("2026-11-17", 10) }),
    );
    await settle();
    const popover = screen.getByRole("dialog", { name: "New event" });
    expect(popover).toHaveTextContent("With Sam Ortiz");
    expect(within(popover).getByRole("status")).toHaveTextContent("Sam Ortiz is busy then.");

    act(
      () =>
        void startDraft({ allDay: false, start: at("2026-11-17", 11), end: at("2026-11-17", 12) }),
    );
    await settle();
    expect(within(popover).getByRole("status")).toHaveTextContent("They're free then.");
  });

  test("Find a time opens a new event at the first half hour everyone is free", async () => {
    await renderScreen();
    await addPerson("sam");
    fireEvent.click(screen.getByRole("button", { name: "Find a time" }));
    await settle();

    // Sam is busy 9–10, so Monday's working day opens at 10.
    const form = useEditStore.getState().draft!.form;
    expect([form.startDate, form.startMinutes, form.endMinutes]).toEqual(["2026-11-16", 600, 630]);
    expect(form.guests.map((g) => g.address)).toEqual(["sam@example.com"]);
    expect(screen.getByRole("status")).toHaveTextContent("Free Mon, Nov 16 at 10:00");
  });

  test("Find a time labels an unverified slot as a suggestion", async () => {
    answer = (args) => ({
      ...samAndPriya(args),
      you: { email: "me@example.com", status: "unknown", reason: "notFound" },
    });
    await renderScreen();
    await addPerson("sam");
    fireEvent.click(screen.getByRole("button", { name: "Find a time" }));
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent("Your availability is unknown");
  });

  test("a read-only meeting account cannot silently put guests on a different account", async () => {
    await renderScreen();
    act(() => {
      useCalendarStore.setState(({ accounts }) => ({
        accounts: accounts!.map((a) => (a.accountId === "acc-home" ? { ...a, calendars: [] } : a)),
      }));
      useMeetWithStore.setState({
        accountId: "acc-home",
        people: [{ name: "Sam", address: "sam@example.com" }],
      });
    });
    expect(startDraft({ allDay: false, start: NOW, end: NOW + 3600000 })).toBe(false);
    expect(useEditStore.getState().draft).toBeNull();
  });

  test("a new week never looks free while its availability is loading", async () => {
    await renderScreen();
    await addPerson("sam");
    answer = () => new Promise(() => {});
    act(() => useCalendarStore.setState({ anchor: "2026-11-23" }));
    await settle();
    expect(people().queryByText("Free")).toBeNull();
  });

  test.each(["account", "draft", "unmount"])(
    "Find a time ignores a late answer after a change of %s",
    async (change) => {
      const view = await renderScreen();
      await addPerson("sam");
      let finish!: () => void;
      answer = (args) =>
        new Promise((resolve) => {
          finish = () => resolve(samAndPriya(args));
        });
      fireEvent.click(screen.getByRole("button", { name: "Find a time" }));
      await settle();
      const completeSearch = finish;
      if (change === "account") {
        act(() => useMeetWithStore.setState({ accountId: "acc-home" }));
      } else if (change === "draft") {
        act(
          () =>
            void startDraft({
              allDay: false,
              start: at("2026-11-17", 13),
              end: at("2026-11-17", 14),
            }),
        );
      } else view.unmount();
      const before = useEditStore.getState().draft;
      await act(async () => completeSearch());
      await settle();
      expect(useEditStore.getState().draft).toBe(before);
      expect(useMeetWithStore.getState().note).toBeNull();
    },
  );

  test("nobody picked: a time on the grid makes an event without guests", async () => {
    await renderScreen();
    act(
      () =>
        void startDraft({ allDay: false, start: at("2026-11-17", 11), end: at("2026-11-17", 12) }),
    );
    expect(useEditStore.getState().draft!.form.guests).toEqual([]);
  });
});
