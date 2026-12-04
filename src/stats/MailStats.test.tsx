import { mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import { useToastStore } from "../components/ui/Toast";
import { useComposeStore } from "../compose/composeStore";
import type { MailStats, SenderStats, Unsubscribed } from "../lib/tauri";
import { __resetUnsubscribedForTests, parseMailto } from "../mail/unsubscribe";
import { useAccountStore } from "../store/accountStore";
import { buckets, dayKey, HOLD_MS, percent, rate, windowStart } from "./MailStats";
import { Stats } from "./StatsDialog";
import { useStatsStore } from "./statsStore";

/** The Stats window, open. */
function renderStats() {
  useStatsStore.setState({ open: true });
  return render(<Stats />);
}

const counts = (received: number, opened: number, replied = 0, starred = 0) => ({
  received,
  opened,
  replied,
  starred,
  engaged: opened + replied,
});

const sender = (over: Partial<SenderStats>): SenderStats => ({
  accountId: "a",
  threadId: "t1",
  // Each sender's newest message, named after its conversation (t2 → m2).
  messageId: `m${over.threadId?.slice(1) ?? "1"}`,
  sender: "deals@shop.com",
  name: "Shop",
  tab: "promotions",
  unsubscribe: "one_click",
  lastDate: 0,
  ...counts(12, 0),
  ...over,
});

function stats(): MailStats {
  const today = dayKey(new Date());
  return {
    since: 0,
    complete: true,
    totals: counts(60, 30, 3, 6),
    days: [{ day: today, ...counts(60, 30, 3, 6) }],
    tabs: [
      { id: "primary", name: "Primary", ...counts(20, 18) },
      { id: "promotions", name: "Promotions", ...counts(30, 3) },
      { id: "social", name: "Social", ...counts(0, 0) },
      { id: "updates", name: "Updates", ...counts(10, 9) },
      { id: "forums", name: "Forums", ...counts(0, 0) },
      { id: "spam", name: "Spam", ...counts(0, 0) },
    ],
    labels: [{ id: "Receipts", name: "Receipts", ...counts(4, 4) }],
    senders: [
      sender({}),
      sender({ sender: "news@x.com", name: null, threadId: "t2", unsubscribe: "link" }),
      sender({ sender: "list@y.com", name: "List", threadId: "t3", unsubscribe: "email" }),
      sender({ sender: "bank@z.com", name: "Bank", threadId: "t4", unsubscribe: "none" }),
    ],
  };
}

const unsubscribed: Record<string, Unsubscribed> = {
  t1: {
    sender: "deals@shop.com",
    method: "one_click",
    unsubscribed: true,
    web: null,
    mailto: null,
  },
  t2: {
    sender: "news@x.com",
    method: "link",
    unsubscribed: false,
    web: "https://x.com/leave",
    mailto: null,
  },
  t3: {
    sender: "list@y.com",
    method: "email",
    unsubscribed: false,
    web: null,
    mailto: "mailto:leave@y.com?subject=Remove%20me",
  },
};

let calls: { cmd: string; args: Record<string, unknown> }[];

beforeEach(() => {
  calls = [];
  useStatsStore.setState({ open: false, shape: null });
  __resetUnsubscribedForTests();
  useToastStore.setState({ toasts: [] });
  useAccountStore.setState({
    accounts: [
      { id: "a", email: "a@example.com", displayName: null, clientId: "c", synced: true, color: 1 },
      { id: "b", email: "b@example.com", displayName: null, clientId: "c", synced: true, color: 1 },
    ],
    loaded: true,
  });
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: args as Record<string, unknown> });
    if (cmd === "mail_stats") return stats();
    if (cmd === "unsubscribe_sender")
      return unsubscribed[String((args as { threadId: string }).threadId)];
  });
});

test("shows the totals, where mail lands and who sends the most on one page", async () => {
  const { container } = renderStats();
  await screen.findByText("60 emails in 30 days");
  const tiles = [...container.querySelectorAll(".stats__tile")].map((t) => t.textContent);
  // 60 emails over 30 days is 2 a day.
  expect(tiles).toEqual(["2received a day", "50%opened", "5%replied to", "10%starred"]);
  expect(screen.getByText("Received each day")).toBeInTheDocument();
  expect(screen.getByText("Receipts")).toBeInTheDocument();

  const table = screen.getByRole("table");
  const shop = within(table).getByText("Shop").closest("tr")!;
  expect(shop).toHaveTextContent("Promotions");
  expect(shop).toHaveTextContent("2.8"); // 12 in 30 days is 2.8 a week
  expect(shop).toHaveTextContent("0%");
  expect(within(table).getByText("Bank").closest("tr")).toHaveTextContent("No unsubscribe");

  const first = calls.find((c) => c.cmd === "mail_stats")!;
  expect(first.args).toEqual({ accountId: null, sinceMs: windowStart(30).getTime() });
});

test("changing the range or account asks again", async () => {
  renderStats();
  await screen.findByText("60 emails in 30 days");
  fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
  await screen.findByText("60 emails in 7 days");
  fireEvent.click(screen.getByRole("combobox", { name: "Account" }));
  fireEvent.click(screen.getByRole("option", { name: "b@example.com" }));
  await waitFor(() =>
    expect(calls.filter((c) => c.cmd === "mail_stats").slice(-1)[0].args).toEqual({
      accountId: "b",
      sinceMs: windowStart(7).getTime(),
    }),
  );
});

test("the last answer stays while the next count runs, then gives way to placeholders", async () => {
  const { container } = renderStats();
  await screen.findByText("60 emails in 30 days");
  // The next count never answers.
  mockIPC((cmd) => (cmd === "mail_stats" ? new Promise(() => {}) : undefined));
  vi.useFakeTimers();
  try {
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    // A quick count would swap in place: the old page holds, dimmed, with no placeholders.
    expect(screen.getByText("60 emails in 30 days")).toBeInTheDocument();
    const content = container.querySelector(".stats__content")!;
    expect(content).toHaveAttribute("data-stale");
    expect(container.querySelector(".ui-skeleton")).toBeNull();

    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(screen.queryByText("60 emails in 30 days")).toBeNull();
    expect(content).not.toHaveAttribute("data-stale");
    expect(content).toHaveAttribute("aria-busy", "true");
    // Placeholders draw as many rows as the last answer had: four senders, one label.
    expect(screen.getByRole("table").querySelectorAll("tbody tr")).toHaveLength(4);
    expect(container.querySelectorAll(".stats__pending").length).toBeGreaterThan(0);
  } finally {
    vi.useRealTimers();
  }
});

test("going back to a range that answered holds again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    // The first count is slow, then answers.
    let answer: (() => void) | undefined;
    mockIPC((cmd) =>
      cmd === "mail_stats"
        ? new Promise((resolve) => (answer = () => resolve(stats())))
        : undefined,
    );
    renderStats();
    await waitFor(() => expect(answer).toBeDefined());
    act(() => vi.advanceTimersByTime(HOLD_MS));
    await act(async () => answer!());
    await screen.findByText("60 emails in 30 days");
    // Its hold, long over, must not count as slow later.
    act(() => vi.advanceTimersByTime(HOLD_MS * 2));
    mockIPC((cmd) => (cmd === "mail_stats" ? stats() : undefined));
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    await screen.findByText("60 emails in 7 days");
    mockIPC((cmd) => (cmd === "mail_stats" ? new Promise(() => {}) : undefined));
    fireEvent.click(screen.getByRole("radio", { name: "30 days" }));
    expect(screen.getByText("60 emails in 7 days")).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

test("a slow count left behind doesn't skip the hold when you go back to it", async () => {
  renderStats();
  await screen.findByText("60 emails in 30 days");
  mockIPC((cmd) => (cmd === "mail_stats" ? new Promise(() => {}) : undefined));
  vi.useFakeTimers();
  try {
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(screen.queryByText("60 emails in 30 days")).toBeNull();
    // Leave the slow 7-day count for 90 days, then come back to 7 before anything answers.
    fireEvent.click(screen.getByRole("radio", { name: "90 days" }));
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    expect(screen.getByText("60 emails in 30 days")).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

test("Refresh counts again; Close and Escape close the window", async () => {
  renderStats();
  await screen.findByText("60 emails in 30 days");
  const asked = () => calls.filter((c) => c.cmd === "mail_stats").length;
  const before = asked();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(asked()).toBe(before + 1));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(useStatsStore.getState().open).toBe(false);

  act(() => useStatsStore.getState().openStats());
  fireEvent.keyDown(screen.getByRole("dialog", { name: "Stats" }), { key: "Escape" });
  expect(useStatsStore.getState().open).toBe(false);
});

test("one-click unsubscribes say so and don't offer it again", async () => {
  renderStats();
  fireEvent.click(await screen.findByRole("button", { name: "Unsubscribe from Shop" }));
  await screen.findByText("Unsubscribed");
  expect(calls.find((c) => c.cmd === "unsubscribe_sender")!.args).toEqual({
    accountId: "a",
    threadId: "t1",
    messageId: "m1",
  });
  expect(useToastStore.getState().toasts.map((t) => t.title)).toEqual(["Unsubscribed from Shop"]);
});

test("a sender that unsubscribes by link opens it", async () => {
  renderStats();
  fireEvent.click(await screen.findByRole("button", { name: "Unsubscribe from news@x.com" }));
  await waitFor(() =>
    expect(calls.find((c) => c.cmd === "open_mail_link")?.args).toEqual({
      url: "https://x.com/leave",
    }),
  );
});

test("a sender that unsubscribes by email gets a message ready to send", async () => {
  renderStats();
  fireEvent.click(await screen.findByRole("button", { name: "Unsubscribe from List" }));
  await waitFor(() => expect(useStatsStore.getState().open).toBe(false));
  const { windows } = useComposeStore.getState();
  const panel = windows[windows.length - 1];
  expect(panel.draft.to).toEqual([{ name: null, address: "leave@y.com" }]);
  expect(panel.draft.subject).toBe("Remove me");
});

test("days without mail are empty bars; a year goes by week", () => {
  const start = new Date(2026, 9, 1);
  const days = buckets({ days: [{ day: "2026-10-02", ...counts(5, 2) }] }, start, 3);
  expect(days.map((b) => [b.length, b.received, b.engaged])).toEqual([
    [1, 0, 0],
    [1, 5, 2],
    [1, 0, 0],
  ]);
  const weeks = buckets({ days: [{ day: "2026-10-02", ...counts(5, 2) }] }, start, 365);
  expect(weeks).toHaveLength(53);
  expect(weeks[0]).toMatchObject({ length: 7, received: 5 });
  expect(weeks[weeks.length - 1].length).toBe(1);
});

test("numbers read plainly", () => {
  expect(percent(0, 0)).toBe("–");
  expect(percent(1, 300)).toBe("<1%");
  expect(percent(1, 3)).toBe("33%");
  expect(rate(60, 30)).toBe("2");
  expect(rate(12, 30, 7)).toBe("2.8");
  expect(rate(1, 365)).toBe("<0.1");
  expect(rate(1200, 30, 7)).toBe("280");
  expect(parseMailto("mailto:a@b.com")).toEqual({
    to: "a@b.com",
    subject: "unsubscribe",
    body: "",
  });
  expect(parseMailto("mailto:a%40b.com?subject=Stop&body=Please")).toEqual({
    to: "a@b.com",
    subject: "Stop",
    body: "Please",
  });
  expect(parseMailto("https://x.com")).toBeNull();
});
