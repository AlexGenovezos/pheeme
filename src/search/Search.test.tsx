import { mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { registry } from "../keyboard/registry";
import { useGlobalShortcuts } from "../keyboard/useCommands";
import type { AccountInfo, GmailSearchPage, SearchPage, ThreadSummary } from "../lib/tauri";
import { ListPane } from "../shell/ListPane";
import { useAccountStore } from "../store/accountStore";
import { useLabelStore } from "../store/labelStore";
import { __resetMailStoreForTests } from "../store/mailStore";
import { __resetUiStoreForTests, useUiStore } from "../store/uiStore";
import { stubLayout } from "../test/layout";

const accounts: AccountInfo[] = ["a", "b"].map((id) => ({
  id,
  email: `${id}@example.com`,
  displayName: id,
  clientId: "client",
  synced: true,
  color: 1,
}));
const row = (id: string, accountId = "a"): ThreadSummary => ({
  id,
  accountId,
  subject: id,
  snippet: "A matching conversation",
  fromName: "Alex",
  fromAddress: "alex@example.com",
  date: 1,
  unread: false,
  starred: false,
  hasAttachment: false,
  messageCount: 1,
  labelIds: [],
  systemLabelIds: [],
});
const cached = (...threads: ThreadSummary[]): SearchPage => ({ threads, next: null, local: true });
const gmail = (...threads: ThreadSummary[]): GmailSearchPage => ({ threads, next: {}, failed: [] });
let recent: string[];
let calls: [string, Record<string, unknown>][];
let restore: () => void;
let remote: () => GmailSearchPage | Promise<GmailSearchPage>;

function Harness() {
  useGlobalShortcuts();
  return (
    <section className="shell__list">
      <ListPane />
    </section>
  );
}
const input = () => screen.getByRole("searchbox", { name: "Search mail" });
const list = () => screen.getByRole("listbox", { name: "Search results conversations" });
const type = (value: string) => fireEvent.change(input(), { target: { value } });

beforeEach(() => {
  localStorage.clear();
  __resetUiStoreForTests();
  __resetMailStoreForTests();
  registry.clear();
  useAccountStore.setState({ accounts });
  recent = ["invoice", "from:alex@example.com"];
  calls = [];
  remote = () => gmail(row("Older Gmail match"));
  mockIPC((cmd, args) => {
    const a = args as Record<string, unknown>;
    calls.push([cmd, a]);
    if (cmd === "list_threads") return { threads: [row("Previous mailbox")], next: null };
    if (cmd === "search_messages")
      return cached(row("Cached invoice", (a.accountIds as string[])[0]));
    if (cmd === "search_gmail") return remote();
    if (cmd === "recent_searches") return [...recent];
    if (cmd === "add_recent_search")
      recent = [String(a.query), ...recent.filter((q) => q !== a.query)].slice(0, 20);
    if (cmd === "remove_recent_search") recent = recent.filter((q) => q !== a.query);
  });
  restore = stubLayout();
});
afterEach(() => {
  __resetMailStoreForTests();
  registry.clear();
  restore();
});

test("typing shows cached rows without waiting for Gmail, then appends Gmail rows and counts results", async () => {
  let resolve!: (page: GmailSearchPage) => void;
  remote = () =>
    new Promise((done) => {
      resolve = done;
    });
  render(<Harness />);
  await screen.findByText("Previous mailbox");
  fireEvent.keyDown(window, { key: "/" });
  expect(input()).toHaveFocus();
  type("invoice");
  expect(await screen.findByText("Cached invoice")).toBeInTheDocument();
  expect(screen.getByText("1+ result")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("Searching Gmail");
  const originalRow = within(list()).getByRole("option");
  await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
  await act(async () => resolve(gmail(row("Older Gmail match"))));
  expect(await screen.findByText("Older Gmail match")).toBeInTheDocument();
  expect(screen.getByText("2 results")).toBeInTheDocument();
  expect(within(list()).getAllByRole("option")[0]).toBe(originalRow);
});

test("editing a search keeps matching rows mounted until the new cached results arrive", async () => {
  render(<Harness />);
  type("inv");
  await screen.findByText("Cached invoice");
  const originalList = list();
  const originalRow = within(originalList).getByRole("option");
  let resolve!: (page: SearchPage) => void;
  mockIPC((cmd) => {
    if (cmd === "search_messages") return new Promise<SearchPage>((done) => (resolve = done));
    if (cmd === "search_gmail") return gmail();
  });

  type("invoice");
  expect(list()).toBe(originalList);
  expect(within(list()).getByRole("option")).toBe(originalRow);
  await act(async () => resolve(cached(row("Cached invoice"), row("Another invoice"))));
  expect(await screen.findByText("Another invoice")).toBeInTheDocument();
  expect(within(list()).getAllByRole("option")[0]).toBe(originalRow);
});

test("search is account-wide; changing scope clears selection, and clear returns to the previous folder", async () => {
  useUiStore.getState().setMailbox({ accountId: "a", labelId: "SENT" });
  render(<Harness />);
  await screen.findByText("Previous mailbox");
  type("subject:invoice");
  await screen.findByText("Cached invoice");
  expect(calls).toContainEqual([
    "search_messages",
    { accountIds: ["a"], query: "subject:invoice", before: null, limit: null },
  ]);
  expect(document.querySelector(".toolbar__subtitle")).toHaveTextContent(
    /result in a@example\.com$/,
  );
  act(() => useUiStore.getState().checkAll(["a:Cached invoice"]));
  fireEvent.click(screen.getByRole("button", { name: "Search options" }));
  const options = screen.getByRole("dialog", { name: "Search options" });
  const scope = within(options).getByRole("combobox", { name: "Search accounts" });
  expect(scope).toHaveTextContent("a@example.com");
  fireEvent.click(scope);
  fireEvent.click(screen.getByRole("option", { name: "All accounts" }));
  expect(options).toBeInTheDocument();
  fireEvent.click(within(options).getByRole("button", { name: "Search" }));
  expect(screen.queryByRole("dialog", { name: "Search options" })).not.toBeInTheDocument();
  expect(useUiStore.getState().checked).toEqual([]);
  await vi.waitFor(() =>
    expect(calls).toContainEqual([
      "search_messages",
      { accountIds: ["a", "b"], query: "subject:invoice", before: null, limit: null },
    ]),
  );
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(input()).toHaveValue("");
  expect(screen.getByRole("heading", { name: "Sent" })).toBeInTheDocument();
  expect(await screen.findByText("Previous mailbox")).toBeInTheDocument();
  expect(useUiStore.getState().mailbox).toEqual({ accountId: "a", labelId: "SENT" });
});

test("Escape clears search while keeping focus; a mailbox navigation also leaves search", async () => {
  render(<Harness />);
  type("invoice");
  await screen.findByText("Cached invoice");
  fireEvent.keyDown(input(), { key: "Escape" });
  expect(input()).toHaveValue("");
  expect(input()).toHaveFocus();
  type("next search");
  await screen.findByText("Cached invoice");
  act(() => useUiStore.getState().setMailbox({ accountId: "b", labelId: "STARRED" }));
  expect(input()).toHaveValue("");
  expect(screen.getByRole("heading", { name: "Starred" })).toBeInTheDocument();
});

test("recent searches load on focus, can be selected and forgotten, and Enter records a full query", async () => {
  render(<Harness />);
  fireEvent.focus(input());
  const history = await screen.findByRole("region", { name: "Recent searches" });
  expect(within(history).getByRole("button", { name: "invoice" })).toBeInTheDocument();
  fireEvent.click(within(history).getByRole("button", { name: "Forget search: invoice" }));
  await vi.waitFor(() => expect(recent).toEqual(["from:alex@example.com"]));
  await vi.waitFor(() =>
    expect(screen.queryByRole("button", { name: "invoice" })).not.toBeInTheDocument(),
  );
  const item = screen.getByRole("button", { name: "from:alex@example.com" });
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  item.dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  fireEvent.click(item);
  expect(input()).toHaveValue("from:alex@example.com");
  type("subject:release has:attachment");
  await screen.findByText("Cached invoice");
  fireEvent.keyDown(input(), { key: "Enter" });
  await vi.waitFor(() => expect(recent[0]).toBe("subject:release has:attachment"));
  expect(list()).toHaveFocus();
});

test("offline Gmail search leaves cached rows usable and offers a retry", async () => {
  remote = () => {
    throw { code: "network", message: "No connection" };
  };
  render(<Harness />);
  type("invoice");
  expect(await screen.findByText("Cached invoice")).toBeInTheDocument();
  const retry = await screen.findByRole("button", { name: "Retry Gmail" });
  expect(screen.getByText("Cached invoice")).toBeInTheDocument();
  expect(screen.getByRole("status")).toContainElement(retry);
  expect(retry).toHaveAttribute("title", "Gmail search incomplete: No connection. Retry Gmail");
  // Selecting results keeps the retry in reach.
  act(() => useUiStore.getState().checkAll(["a:Cached invoice"]));
  expect(screen.getByRole("status")).toContainElement(retry);
  remote = () => gmail(row("Recovered match"));
  fireEvent.click(retry);
  expect(await screen.findByText("Recovered match")).toBeInTheDocument();
  await vi.waitFor(() =>
    expect(screen.queryByRole("button", { name: "Retry Gmail" })).not.toBeInTheDocument(),
  );
});

test("empty results are honest when Gmail is unavailable, including before first sync", async () => {
  useAccountStore.setState({ accounts: accounts.map((a) => ({ ...a, synced: false })) });
  mockIPC((cmd) => {
    if (cmd === "list_threads") return { threads: [], next: null };
    if (cmd === "search_messages") return cached();
    if (cmd === "search_gmail") throw { code: "network", message: "Offline" };
  });
  render(<Harness />);
  type("uncached query");
  expect(await screen.findByText("Looking for matching mail…")).toBeInTheDocument();
  expect(
    await screen.findByText("No cached matches. Retry Gmail to search the rest of your mail."),
  ).toBeInTheDocument();
  expect(screen.queryByText("No conversations match your search.")).not.toBeInTheDocument();
});

test("Escape from results clears selection first, then returns to the mailbox", async () => {
  render(<Harness />);
  type("invoice");
  await screen.findByText("Cached invoice");
  act(() => useUiStore.getState().checkAll(["a:Cached invoice"]));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(useUiStore.getState().checked).toEqual([]);
  expect(input()).toHaveValue("invoice");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(input()).toHaveValue("");
  expect(await screen.findByText("Previous mailbox")).toBeInTheDocument();
});

test("starting a search adds nothing under the search box, and Unread only stays as is:unread", async () => {
  render(<Harness />);
  await screen.findByText("Previous mailbox");
  // The box's own buttons swap (the shortcut for Clear); the rows around it must not change.
  const pane = document.querySelector(".list-pane")!;
  const rows = (el: Element) => [...el.children].map((c) => c.className).join();
  const shape = () => `${rows(pane)} | ${rows(pane.querySelector(".mail-search")!)}`;
  const idle = shape();
  type("invoice");
  await screen.findByText("Cached invoice");
  fireEvent.blur(input());
  expect(shape()).toBe(idle);
  expect(screen.queryByRole("combobox", { name: "Search accounts" })).not.toBeInTheDocument();

  const unread = screen.getByRole("button", { name: "Unread only" });
  expect(unread).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(unread);
  expect(input()).toHaveValue("invoice is:unread");
  expect(unread).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(unread);
  expect(input()).toHaveValue("invoice");
});

test("Search options reads the search into fields and writes the form back", async () => {
  render(<Harness />);
  type("invoice from:amy -draft");
  await screen.findByText("Cached invoice");
  fireEvent.click(screen.getByRole("button", { name: "Search options" }));
  const options = screen.getByRole("dialog", { name: "Search options" });
  expect(within(options).getByRole("textbox", { name: "From" })).toHaveValue("amy");
  expect(within(options).getByRole("textbox", { name: "Has the words" })).toHaveValue("invoice");
  expect(within(options).getByRole("textbox", { name: "Doesn't have" })).toHaveValue("draft");
  fireEvent.change(within(options).getByRole("textbox", { name: "Subject" }), {
    target: { value: "q3 plan" },
  });
  fireEvent.click(within(options).getByRole("checkbox", { name: "Attachment" }));
  fireEvent.click(within(options).getByRole("checkbox", { name: "Unread" }));
  fireEvent.click(within(options).getByRole("combobox", { name: "Search in" }));
  fireEvent.click(screen.getByRole("option", { name: "Sent" }));
  fireEvent.submit(options);
  expect(input()).toHaveValue(
    'from:amy subject:"q3 plan" invoice -draft in:sent is:unread has:attachment',
  );
  await vi.waitFor(() =>
    expect(calls).toContainEqual([
      "search_messages",
      expect.objectContaining({
        query: 'from:amy subject:"q3 plan" invoice -draft in:sent is:unread has:attachment',
      }),
    ]),
  );

  fireEvent.click(screen.getByRole("button", { name: "Search options" }));
  const again = screen.getByRole("dialog", { name: "Search options" });
  const newer = within(again).getByRole("textbox", { name: "Newer than" });
  fireEvent.change(newer, { target: { value: "7d" } });
  fireEvent.submit(again);
  // A value Gmail can't read keeps the form open on it rather than dropping it.
  expect(again).toBeInTheDocument();
  expect(newer).toHaveAttribute("aria-invalid", "true");
  fireEvent.keyDown(again, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "Search options" })).not.toBeInTheDocument();
});

test("Search options picks the label the box suggested, whatever its case", async () => {
  useLabelStore.setState({
    labels: { a: [{ id: "L1", accountId: "a", name: "Projects/Q3 plan", type: "user" } as never] },
  });
  render(<Harness />);
  for (const query of ["label:Projects-Q3-plan", "label:projects-q3-plan"]) {
    type(query);
    fireEvent.click(screen.getByRole("button", { name: "Search options" }));
    const options = screen.getByRole("dialog", { name: "Search options" });
    expect(within(options).getByRole("combobox", { name: "Search in" })).toHaveTextContent(
      "Projects/Q3 plan",
    );
    fireEvent.submit(options);
  }
});

test("Search options takes a typed date", async () => {
  render(<Harness />);
  type("invoice");
  await screen.findByText("Cached invoice");
  fireEvent.click(screen.getByRole("button", { name: "Search options" }));
  const options = screen.getByRole("dialog", { name: "Search options" });
  const after = within(options).getByRole("combobox", { name: "After" });
  fireEvent.change(after, { target: { value: "2019" } });
  fireEvent.keyDown(after, { key: "Enter" });
  // Enter took the date rather than searching.
  expect(options).toBeInTheDocument();
  expect(after).toHaveValue("Tue, Jan 1, 2019");
  const before = within(options).getByRole("combobox", { name: "Before" });
  fireEvent.change(before, { target: { value: "3/1/19" } });
  fireEvent.blur(before);
  fireEvent.submit(options);
  expect(input()).toHaveValue("invoice after:2019/01/01 before:2019/03/01");
});

test("the box suggests operators and their values, completed with Tab or a click", async () => {
  render(<Harness />);
  fireEvent.focus(input());
  type("invoice ha");
  const suggestions = await screen.findByRole("region", { name: "Search suggestions" });
  expect(within(suggestions).getByRole("button", { name: /^has:/ })).toBeInTheDocument();
  fireEvent.keyDown(input(), { key: "Tab" });
  expect(input()).toHaveValue("invoice has:");
  type("invoice has:att");
  fireEvent.click(await screen.findByRole("button", { name: /^has:attachment/ }));
  expect(input()).toHaveValue("invoice has:attachment ");
});

// Keystrokes arrive as `insertText` input events; `type` above (a bare change event) stands for
// anything else, like a paste.
const keystroke = (value: string) =>
  fireEvent.input(input(), { target: { value }, inputType: "insertText" });
const cachedSearches = () => calls.filter(([cmd]) => cmd === "search_messages");
const lastSearch = () => cachedSearches()[cachedSearches().length - 1][1];

test("typed text waits for a pause before the full-text search; Enter, Clear and a paste search at once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    render(<Harness />);
    await act(async () => {});
    const before = cachedSearches().length;
    // The first key leaves the mailbox's rows at once; the keys after it wait.
    keystroke("i");
    expect(cachedSearches()).toHaveLength(before + 1);
    keystroke("in");
    keystroke("inv");
    // Still typing: nothing more has searched.
    await act(async () => void vi.advanceTimersByTime(100));
    expect(cachedSearches()).toHaveLength(before + 1);
    // A pause: one search, for what was typed.
    await act(async () => void vi.advanceTimersByTime(100));
    expect(cachedSearches()).toHaveLength(before + 2);
    expect(lastSearch()).toMatchObject({ query: "inv" });

    // Enter doesn't wait out the pause.
    keystroke("invo");
    expect(cachedSearches()).toHaveLength(before + 2);
    await act(async () => void fireEvent.keyDown(input(), { key: "Enter" }));
    expect(cachedSearches()).toHaveLength(before + 3);
    expect(lastSearch()).toMatchObject({ query: "invo" });
    await act(async () => void vi.advanceTimersByTime(500));
    expect(cachedSearches()).toHaveLength(before + 3);

    // A paste arrives all at once: searched at once.
    await act(async () => void type("invoice 2026"));
    expect(cachedSearches()).toHaveLength(before + 4);

    // Clearing goes back to the mailbox at once.
    const lists = calls.filter(([cmd]) => cmd === "list_threads").length;
    await act(
      async () => void fireEvent.click(screen.getByRole("button", { name: "Clear search" })),
    );
    expect(calls.filter(([cmd]) => cmd === "list_threads").length).toBe(lists + 1);
  } finally {
    vi.useRealTimers();
  }
});

test("Enter that accepts an input method's text doesn't search yet", async () => {
  render(<Harness />);
  await screen.findByText("Previous mailbox");
  input().focus();
  type("会議");
  await screen.findByText("Cached invoice");
  const remembered = () => calls.filter(([cmd]) => cmd === "add_recent_search");
  fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
  expect(remembered()).toEqual([]);
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(remembered()).not.toEqual([]);
});

test("operator suggestions are worked out only while the box has focus", async () => {
  render(<Harness />);
  await screen.findByText("Previous mailbox");
  input().focus();
  type("fr");
  expect(await screen.findByRole("region", { name: "Search suggestions" })).toBeInTheDocument();
  act(() => input().blur());
  expect(screen.queryByRole("region", { name: "Search suggestions" })).toBeNull();
});
