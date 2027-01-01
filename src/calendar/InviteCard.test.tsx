import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CalendarEvent, MessageDetail, ThreadDetail } from "../lib/tauri";
import { __resetSendAsForTests } from "../compose/sendAs";
import { createCalendarHandlers } from "../preview/calendar";
import { useAccountStore } from "../store/accountStore";
import { useThreadStore } from "../store/threadStore";
import { useUiStore } from "../store/uiStore";
import { useCalendarStore } from "./calendarStore";
import { useEditStore } from "./editStore";
import { InviteCard } from "./InviteCard";
import { backToMail, createEventFromEmail, openInCalendar } from "./mailActions";
import { PinnedEmail } from "./PinnedEmail";
import { byName } from "../preview/handlers";

const ACCOUNTS = [
  { id: "acc-personal", email: "avery@example.com" },
  { id: "acc-work", email: "avery@example.org" },
];
// Wednesday 2026-11-11, noon local time: the fixture's Design review is Thursday at 2 PM.
const NOW = new Date(2026, 10, 11, 12).getTime();
const PINNED = { accountId: "acc-work", threadId: "w-13", messageId: "w-13-m1" };

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

let calls: Array<{ cmd: string; args: Record<string, unknown> }>;

function backend(
  access: string | null,
  answers: Record<string, (args: Record<string, unknown>) => unknown> = {},
) {
  const handlers = createCalendarHandlers(ACCOUNTS, access, NOW);
  const lookup = byName(handlers);
  mockIPC(
    (cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      calls.push({ cmd, args: a });
      return (answers[cmd] ?? lookup[cmd])?.(a);
    },
    { shouldMockEvents: true },
  );
  return handlers;
}

const sent = (cmd: string) => calls.filter((c) => c.cmd === cmd);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  calls = [];
  useAccountStore.setState({ accounts: ACCOUNTS as never });
  useCalendarStore.setState({
    mode: "mail",
    view: "week",
    anchor: "2026-11-11",
    accounts: null,
    events: null,
    eventsFor: null,
    loadError: null,
    open: null,
    goToOpen: false,
    pinned: null,
    reveal: null,
  });
  useEditStore.setState({ editor: null, draft: null });
});
afterEach(() => {
  clearMocks();
  vi.useRealTimers();
});

describe("InviteCard", () => {
  test("shows the invitation, the clash, and answers on the calendar's copy", async () => {
    backend(null);
    render(<InviteCard pinned={PINNED} />);
    // Holds its rows while loading.
    expect(screen.getByRole("region", { name: "Invitation" })).toBeInTheDocument();
    await flush();
    await flush();
    await flush();

    expect(screen.getByRole("heading", { name: "Design review" })).toBeInTheDocument();
    expect(screen.getByText("Invitation from Morgan Lee")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Join with Google Meet" }));
    await flush();
    expect(sent("open_meeting_link").map((c) => c.args.url)).toEqual([
      "https://meet.google.com/abc-defg-hij",
    ]);
    expect(screen.getByText(/Morgan Lee \(organizer\) · 4 guests/)).toBeInTheDocument();
    expect(screen.getByText(/^Overlaps 1:1 Alex \(2:30\sPM\)$/)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Yes" })).toHaveAttribute("aria-checked", "false");

    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await flush();
    await flush();
    expect(sent("respond_to_calendar_event").map((c) => c.args)).toEqual([
      {
        accountId: "acc-work",
        calendarId: "avery@example.org",
        eventId: "design-review",
        scope: "all",
        response: "accepted",
        comment: null,
      },
    ]);
    expect(screen.getByRole("radio", { name: "Yes" })).toHaveAttribute("aria-checked", "true");
  });

  test("a change made elsewhere replaces the answer just given, and re-reads the day", async () => {
    const handlers = backend(null);
    render(<InviteCard pinned={PINNED} />);
    await flush();
    await flush();
    await flush();
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await flush();
    await flush();
    expect(screen.getByRole("radio", { name: "Yes" })).toHaveAttribute("aria-checked", "true");
    const dayReads = sent("calendar_events").length;

    // Declined on the website; the next sync reports it.
    await act(async () => {
      handlers.respond_to_calendar_event({
        accountId: "acc-work",
        calendarId: "avery@example.org",
        eventId: "design-review",
        scope: "all",
        response: "declined",
        comment: null,
      });
    });
    await flush();
    await flush();
    await flush();
    expect(screen.getByRole("radio", { name: "No" })).toHaveAttribute("aria-checked", "true");
    expect(sent("calendar_events").length).toBeGreaterThan(dayReads);

    // The clashing 1:1 is deleted (a local write: no new sync time); the day is read again.
    expect(screen.getByText(/^Overlaps 1:1 Alex/)).toBeInTheDocument();
    await act(async () => {
      handlers.delete_calendar_event({
        accountId: "acc-work",
        calendarId: "avery@example.org",
        eventId: "one-on-one",
        scope: "this",
        sendUpdates: "none",
      });
    });
    await flush();
    await flush();
    expect(screen.getByText("Nothing else at this time.")).toBeInTheDocument();
  });

  test("a day that can't be read says so instead of claiming it is empty", async () => {
    const handlers = backend(null);
    const original = handlers.calendar_events;
    handlers.calendar_events = () => {
      throw new Error("offline");
    };
    render(<InviteCard pinned={PINNED} />);
    await flush();
    await flush();
    await flush();
    expect(screen.getByText("Couldn't load your calendar for this day.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing else at this time.")).not.toBeInTheDocument();
    handlers.calendar_events = original;
  });

  test("an invitation that ends at midnight shows the hours up to it, without asking for access first", async () => {
    let answer = () => {};
    const accounts = new Promise<void>((resolve) => (answer = resolve));
    const time = (minutes: number, day = 12) => ({
      ms: new Date(2026, 10, day, 0, minutes).getTime(),
      date: null,
      timeZone: null,
    });
    const handlers = createCalendarHandlers(ACCOUNTS, null, NOW);
    backend(null, {
      calendar_accounts: () => accounts.then(() => handlers.calendar_accounts()),
      message_invite: () => ({
        method: "REQUEST",
        uid: "party",
        sequence: 0,
        cancelled: false,
        summary: "Party",
        start: time(18 * 60),
        end: time(0, 13),
        allDay: false,
        recurrence: [],
        attendees: [],
        live: null,
      }),
    });
    render(<InviteCard pinned={PINNED} />);
    expect(await screen.findByRole("heading", { name: "Party" })).toBeInTheDocument();
    expect(screen.getByText("11 PM")).toBeInTheDocument();
    expect(screen.queryByText("Allow calendar access to see your day here.")).toBeNull();
    answer();
    expect(await screen.findByText("Nothing else at this time.")).toBeInTheDocument();
  });

  test("More options sends a note with the answer", async () => {
    backend(null);
    render(<InviteCard pinned={PINNED} />);
    await flush();
    await flush();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Note for the organizer" }), {
      target: { value: "Running 5 min late" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send “Maybe”" }));
    await flush();
    await flush();
    expect(sent("respond_to_calendar_event")[0].args).toMatchObject({
      response: "tentative",
      comment: "Running 5 min late",
    });
  });

  test("without calendar access it still shows the invitation and offers Allow", async () => {
    backend("missing_scope");
    render(<InviteCard pinned={PINNED} />);
    await flush();
    await flush();
    await flush();
    expect(screen.getByRole("heading", { name: "Design review" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow calendar access" })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Yes" })).not.toBeInTheDocument();
  });

  test("Calendar left unticked at Google brings the Allow button back", async () => {
    backend("missing_scope", {
      begin_oauth: () => ({ flowId: "f", authUrl: "https://accounts.google.com/" }),
      complete_oauth: () => ACCOUNTS[1],
      calendar_sync_now: () => ({ status: "missing_scope" }),
    });
    render(<InviteCard pinned={PINNED} />);
    await flush();
    await flush();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Allow calendar access" }));
    expect(await screen.findByText(/still doesn't have access/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow calendar access" })).toBeInTheDocument();
  });

  test("an all-day invitation names the day's timed events", async () => {
    const day = { ms: null, timeZone: null };
    backend(null, {
      message_invite: () => ({
        method: "REQUEST",
        uid: "offsite",
        sequence: 0,
        cancelled: false,
        summary: "Offsite",
        start: { ...day, date: "2026-11-12" },
        end: { ...day, date: "2026-11-13" },
        allDay: true,
        recurrence: [],
        attendees: [],
        live: null,
      }),
    });
    render(<InviteCard pinned={PINNED} />);
    expect(
      await screen.findByText(/^Also that day: Lunch with Dana \(12:00\sPM\), Design review/),
    ).toBeVisible();
  });

  test("a cancelled invitation says so and can't be answered", async () => {
    backend(null);
    render(
      <InviteCard pinned={{ accountId: "acc-personal", threadId: "p-20", messageId: "p-20-m1" }} />,
    );
    await flush();
    await flush();
    await flush();
    expect(screen.getByText("This event was cancelled.")).toBeInTheDocument();
    expect(screen.getByText("Nothing to answer.")).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Yes" })).not.toBeInTheDocument();
  });

  test("Open … in Calendar shows that day with the email pinned; Back to Mail returns", async () => {
    backend(null);
    render(<InviteCard pinned={PINNED} />);
    await flush();
    await flush();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /^Open Thursday, Nov 12 in Calendar$/ }));
    await flush();
    const s = useCalendarStore.getState();
    expect(s.mode).toBe("calendar");
    expect(s.view).toBe("week");
    expect(s.anchor).toBe("2026-11-12");
    expect(s.pinned).toEqual(PINNED);
    expect(s.reveal).toBe(14 * 60);

    backToMail();
    expect(useCalendarStore.getState().mode).toBe("mail");
    expect(useCalendarStore.getState().reveal).toBeNull();
    expect(useUiStore.getState().openThread).toBe("acc-work:w-13");
  });
});

describe("createEventFromEmail", () => {
  const message: MessageDetail = {
    id: "p-21-m1",
    threadId: "p-21",
    fromName: "Jonas Weber",
    fromAddress: "jonas@example.net",
    to: [{ name: "Avery", address: "avery@example.com" }],
    cc: [],
    subject: "Re: Coffee next week?",
    snippet: "",
    date: NOW,
    bodyHtml: null,
    hasRemoteContent: false,
    declaresDarkMode: false,
    bodyText: "Are you free for coffee Friday at 3pm?",
    bodyAvailable: true,
    unread: false,
    starred: false,
    labelIds: ["INBOX"],
    hasAttachment: false,
    attachments: [],
    unsubscribe: "none",
  };
  const detail = {
    thread: { id: "p-21", accountId: "acc-personal", subject: "Re: Coffee next week?" },
    messages: [message],
    bodyError: null,
  } as unknown as ThreadDetail;

  test("opens the editor filled in from the open conversation, with the email pinned", async () => {
    backend(null);
    useThreadStore.setState({ details: new Map([["acc-personal:p-21", detail]]) });
    useUiStore.setState({ openThread: "acc-personal:p-21" });
    await act(() => createEventFromEmail());

    const editor = useEditStore.getState().editor;
    expect(editor?.event).toBeNull();
    expect(editor?.form).toMatchObject({
      summary: "Coffee next week?",
      accountId: "acc-personal",
      calendarId: "avery@example.com",
      startDate: "2026-11-13",
      startMinutes: 15 * 60,
      allDay: false,
    });
    expect(editor?.form.guests.map((g) => g.address)).toEqual(["jonas@example.net"]);
    const s = useCalendarStore.getState();
    expect(s.mode).toBe("calendar");
    expect(s.anchor).toBe("2026-11-13");
    expect(s.pinned).toEqual({
      accountId: "acc-personal",
      threadId: "p-21",
      messageId: "p-21-m1",
    });
  });

  test("the pinned email stays when a sync changes its conversation, and says when it's gone", async () => {
    let gone = false;
    backend(null, {
      get_thread: () => {
        if (gone) throw { code: "not_found", message: "That conversation isn't on this device." };
        return detail;
      },
    });
    useThreadStore.setState({ details: new Map(), errors: {} });
    useUiStore.setState({ openThread: null });
    const pinned = { accountId: "acc-personal", threadId: "p-21", messageId: "p-21-m1" };
    useCalendarStore.setState({ pinned });
    const off = await useThreadStore.getState().subscribe();
    render(<PinnedEmail />);
    const text = "Are you free for coffee Friday at 3pm?";
    expect(await screen.findByText(text)).toBeInTheDocument();
    const change = { accountId: "acc-personal", added: [], modified: ["p-21"], removed: [] };

    act(() => void emit("sync:messages_updated", change));
    expect(screen.getByText(text)).toBeInTheDocument();
    await flush();
    expect(sent("get_thread")).toHaveLength(2);

    gone = true;
    await act(() => emit("sync:messages_updated", change));
    expect(
      await screen.findByText("This conversation isn't available any more."),
    ).toBeInTheDocument();
    off();
  });

  test("your own send-as address isn't a guest", async () => {
    __resetSendAsForTests();
    backend(null, {
      send_as_addresses: () => [
        { email: "avery@studio.example", name: "Avery", isPrimary: false, isDefault: false },
      ],
    });
    const aliased = {
      ...message,
      to: [{ name: "Avery", address: "avery@studio.example" }],
    };
    const toAlias = { ...detail, messages: [aliased] };
    useThreadStore.setState({ details: new Map([["acc-personal:p-21", toAlias]]) });
    useUiStore.setState({ openThread: "acc-personal:p-21" });
    await act(() => createEventFromEmail());
    const guests = useEditStore.getState().editor!.form.guests;
    expect(guests.map((g) => g.address)).toEqual(["jonas@example.net"]);
  });

  test("an event started while your addresses load isn't replaced", async () => {
    __resetSendAsForTests();
    let release = () => {};
    const loading = new Promise<void>((resolve) => (release = resolve));
    backend(null, { send_as_addresses: () => loading.then(() => []) });
    useThreadStore.setState({ details: new Map([["acc-personal:p-21", detail]]) });
    useUiStore.setState({ openThread: "acc-personal:p-21" });
    useEditStore.setState({ editor: null, draft: null });
    const making = createEventFromEmail();
    await vi.waitFor(() => expect(sent("send_as_addresses")).toHaveLength(1));
    const other = { form: {} as never, initial: null, event: null, detail: null };
    useEditStore.setState({ editor: other });
    release();
    await act(() => making);
    expect(useEditStore.getState().editor).toBe(other);
    useEditStore.setState({ editor: null });
  });

  test("asked for two conversations while your addresses load, the later one opens", async () => {
    __resetSendAsForTests();
    let release = () => {};
    const loading = new Promise<void>((resolve) => (release = resolve));
    backend(null, { send_as_addresses: () => loading.then(() => []) });
    const later = {
      ...detail,
      thread: { ...detail.thread, id: "p-22" },
      messages: [{ ...message, id: "p-22-m1", subject: "Dinner" }],
    } as ThreadDetail;
    useThreadStore.setState({
      details: new Map([
        ["acc-personal:p-21", detail],
        ["acc-personal:p-22", later],
      ]),
    });
    useEditStore.setState({ editor: null, draft: null });
    useUiStore.setState({ openThread: "acc-personal:p-21" });
    const first = createEventFromEmail();
    await vi.waitFor(() => expect(sent("send_as_addresses")).toHaveLength(1));
    useUiStore.setState({ openThread: "acc-personal:p-22" });
    const second = createEventFromEmail();
    await flush();
    release();
    await act(() => Promise.all([first, second]));
    expect(useEditStore.getState().editor?.form.summary).toBe("Dinner");
    expect(useCalendarStore.getState().pinned?.threadId).toBe("p-22");
  });

  test("reads the email, not an unsent reply to it", async () => {
    backend(null);
    const draft = {
      ...message,
      id: "p-21-m2",
      fromAddress: "avery@example.com",
      to: [{ name: null, address: "sam@example.com" }],
      bodyText: "I'll check and get back to you",
      labelIds: ["DRAFT"],
    };
    const withDraft = { ...detail, messages: [message, draft] };
    useThreadStore.setState({ details: new Map([["acc-personal:p-21", withDraft]]) });
    useUiStore.setState({ openThread: "acc-personal:p-21" });
    await act(() => createEventFromEmail());

    const form = useEditStore.getState().editor!.form;
    expect(form.description).toMatch(/^Are you free for coffee/);
    expect(form.startDate).toBe("2026-11-13");
    expect(form.guests.map((g) => g.address)).toEqual(["jonas@example.net"]);
    expect(useCalendarStore.getState().pinned?.messageId).toBe("p-21-m1");
  });

  test("only the receiving account's calendar: without its access, says how to get it", async () => {
    // The work account hasn't allowed calendar access; the personal one has.
    backend("missing_scope");
    const work = {
      ...detail,
      thread: { ...detail.thread, accountId: "acc-work" },
    } as ThreadDetail;
    useThreadStore.setState({ details: new Map([["acc-work:p-21", work]]) });
    useUiStore.setState({ openThread: "acc-work:p-21" });
    await act(() => createEventFromEmail());
    expect(useEditStore.getState().editor).toBeNull();
    expect(useCalendarStore.getState().mode).toBe("calendar");
  });
});

test("Open in Calendar before the calendar's first load stays on the event's day", async () => {
  // Wednesday 3 PM UTC is already Thursday on Kiritimati (UTC+14), the Calendar zone.
  const lookup = byName(createCalendarHandlers(ACCOUNTS, "on", NOW, "Pacific/Kiritimati"));
  let reads = 0;
  mockIPC(async (cmd, args) => {
    // The second account read answers later than the first.
    if (cmd === "calendar_accounts" && ++reads === 2)
      await new Promise((resolve) => setTimeout(resolve, 20));
    return lookup[cmd]?.((args ?? {}) as Record<string, unknown>);
  });
  const event = {
    start: { ms: Date.UTC(2026, 11, 3, 15), date: null, timeZone: null },
  } as CalendarEvent;
  // Another read starts while Open in Calendar's is under way, and overtakes it.
  const opening = openInCalendar(PINNED, event);
  const other = useCalendarStore.getState().loadAccounts();
  await Promise.all([opening, other]);
  expect(useCalendarStore.getState()).toMatchObject({ mode: "calendar", anchor: "2026-12-04" });
  // The calendar screen reading the accounts again doesn't move it back to today.
  await useCalendarStore.getState().loadAccounts();
  expect(useCalendarStore.getState().anchor).toBe("2026-12-04");
});
