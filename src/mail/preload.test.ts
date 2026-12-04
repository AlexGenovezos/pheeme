import { mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, type Mock, test, vi } from "vitest";
import type { ThreadSummary } from "../lib/tauri";
import { useAccountStore } from "../store/accountStore";
import { useInboxTabs } from "../store/inboxTabsStore";
import { __resetMailStoreForTests, type MailQuery, useMailStore } from "../store/mailStore";
import { __resetThreadStoreForTests, useThreadStore } from "../store/threadStore";
import { __resetUiStoreForTests, useUiStore } from "../store/uiStore";
import { CATEGORIES } from "./mailboxes";
import { setTravelDirection, startPreloading } from "./preload";

const row = (id: string, accountId = "a") => ({ id, accountId, unread: true }) as ThreadSummary;
const rows = Array.from({ length: 50 }, (_, i) => row(String(i)));
const keys = (from: number, count: number, step = 1) =>
  Array.from({ length: count }, (_, i) => `a:${from + i * step}`);
const inbox = { accountIds: ["a"], labelId: "INBOX" };

let prefetch: Mock<(keys: string[]) => void>;
let stop: () => void;
beforeEach(() => {
  __resetMailStoreForTests();
  __resetThreadStoreForTests();
  __resetUiStoreForTests();
  useAccountStore.setState({ accounts: [] });
  useInboxTabs.setState({ hidden: {} });
  setTravelDirection(1);
  prefetch = vi.fn<(keys: string[]) => void>();
  useThreadStore.setState({ prefetch });
  mockIPC((cmd) => {
    throw new Error(`unexpected ${cmd}`);
  });
});
afterEach(() => stop());

const show = (query: MailQuery, threads = rows) =>
  useMailStore.setState({ query, loadedQuery: query, threads, loading: false });

test.each([
  inbox,
  { ...inbox, unreadOnly: true },
  { accountIds: ["a"], labelId: "ALL", search: "receipt" },
])("the first twenty rows of the list shown are preloaded (%o)", (query) => {
  stop = startPreloading();
  show(query);
  expect(prefetch).toHaveBeenLastCalledWith(keys(0, 20));
  stop();
  expect(prefetch).toHaveBeenLastCalledWith([]);
});

test("nothing from a list that is being replaced", () => {
  stop = startPreloading();
  useMailStore.setState({
    query: { ...inbox, unreadOnly: true },
    loadedQuery: inbox,
    threads: rows,
  });
  expect(prefetch).not.toHaveBeenCalledWith(expect.arrayContaining(["a:0"]));
  useMailStore.setState({ loadedQuery: { ...inbox, unreadOnly: true }, loading: true });
  expect(prefetch).not.toHaveBeenCalledWith(expect.arrayContaining(["a:0"]));
});

test("while navigating, sixteen rows ahead and four behind, leaning the way the reader goes", () => {
  stop = startPreloading();
  show(inbox);
  useUiStore.setState({ openThread: "a:25" });
  expect(prefetch).toHaveBeenLastCalledWith([...keys(26, 16), ...keys(24, 4, -1)]);
  setTravelDirection(-1);
  useUiStore.setState({ openThread: "a:24" });
  expect(prefetch).toHaveBeenLastCalledWith([...keys(23, 16, -1), ...keys(25, 4)]);
});

test("the first rows of Inbox and each category follow the list, with its Unread only", async () => {
  const asked: Array<Record<string, unknown>> = [];
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") throw new Error(`unexpected ${cmd}`);
    const query = args as Record<string, unknown>;
    asked.push(query);
    return { threads: [row(String(query.alsoLabelId ?? "inbox"))], next: null };
  });
  useAccountStore.setState({ accounts: [{ id: "a" }] as never });
  useUiStore.setState({ unreadOnly: true });
  stop = startPreloading();
  show(inbox, rows.slice(0, 2));
  useInboxTabs.setState({ hidden: { a: [] } });
  await vi.waitFor(() =>
    expect(prefetch).toHaveBeenLastCalledWith([
      "a:0",
      "a:1",
      "a:inbox",
      ...CATEGORIES.map((c) => `a:${c.labelId}`),
    ]),
  );
  expect(asked).toHaveLength(1 + CATEGORIES.length);
  expect(asked.every((q) => q.limit === 20)).toBe(true);
  expect(asked.every((q) => q.unreadOnly === true)).toBe(true);
});

test("with the each-mailbox scope, each category's first rows use that tab's own Unread only", async () => {
  const asked: Array<Record<string, unknown>> = [];
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") throw new Error(`unexpected ${cmd}`);
    const query = args as Record<string, unknown>;
    asked.push(query);
    return { threads: [row(String(query.alsoLabelId ?? "inbox"))], next: null };
  });
  useAccountStore.setState({ accounts: [{ id: "a" }] as never });
  useUiStore.setState({
    unreadOnlyScope: "each",
    unreadOnlyMailboxes: ["a/INBOX/CATEGORY_PROMOTIONS"],
  });
  stop = startPreloading();
  show(inbox, rows.slice(0, 2));
  useInboxTabs.setState({ hidden: { a: [] } });
  await vi.waitFor(() => expect(asked).toHaveLength(1 + CATEGORIES.length));
  const unread = asked.filter((q) => q.unreadOnly).map((q) => q.alsoLabelId);
  expect(unread).toEqual(["CATEGORY_PROMOTIONS"]);
});

/** A `list_threads` that answers when told, recording what is asked and how many are out at once. */
function gatedBackend() {
  const asked: Array<Record<string, unknown>> = [];
  const gates: Array<() => void> = [];
  let out = 0;
  let most = 0;
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") throw new Error(`unexpected ${cmd}`);
    asked.push(args as Record<string, unknown>);
    out++;
    most = Math.max(most, out);
    return new Promise((resolve) =>
      gates.push(() => {
        out--;
        resolve({ threads: [], next: null });
      }),
    );
  });
  return { asked, gates, most: () => most };
}

test("the categories wait for the list on screen and for the account's tabs, then ask two at a time", async () => {
  const backend = gatedBackend();
  useAccountStore.setState({ accounts: [{ id: "a" }] as never });
  stop = startPreloading();
  // Launch: nothing shown yet, tabs unknown. No speculative reads beside the first paint.
  await new Promise((r) => setTimeout(r, 0));
  expect(backend.asked).toHaveLength(0);

  show(inbox, rows.slice(0, 2));
  await new Promise((r) => setTimeout(r, 0));
  expect(backend.asked).toHaveLength(0); // the list is there, the tabs are not known yet

  useInboxTabs.setState({ hidden: { a: ["CATEGORY_FORUMS"] } });
  await vi.waitFor(() => expect(backend.asked).toHaveLength(2));
  // The rest follow as these finish, never more than two out.
  backend.gates.splice(0).forEach((open) => open());
  await vi.waitFor(() => expect(backend.asked).toHaveLength(4));
  backend.gates.splice(0).forEach((open) => open());
  await vi.waitFor(() => expect(backend.asked).toHaveLength(5)); // Inbox + four shown categories
  expect(backend.most()).toBe(2);
});

test("a list that failed to load doesn't hold the categories back", async () => {
  const backend = gatedBackend();
  useAccountStore.setState({ accounts: [{ id: "a" }] as never });
  useInboxTabs.setState({ hidden: { a: [] } });
  stop = startPreloading();
  expect(backend.asked).toHaveLength(0);
  useMailStore.setState({ loading: false, error: { code: "internal", message: "boom" } });
  await vi.waitFor(() => expect(backend.asked).toHaveLength(2));
});

test("dragging a divider, typing a search or checking a row doesn't re-run the preload", () => {
  stop = startPreloading();
  show(inbox);
  prefetch.mockClear();
  const subscribed = vi.spyOn(useMailStore, "getState");
  useUiStore.setState({ listWidth: 400 });
  useUiStore.setState({ sidebarWidth: 300 });
  useUiStore.setState({ searchText: "receipt" });
  useUiStore.setState({ checked: ["a:3"] });
  expect(subscribed).not.toHaveBeenCalled();
  useUiStore.setState({ openThread: "a:25" });
  expect(subscribed).toHaveBeenCalled();
  expect(prefetch).toHaveBeenLastCalledWith([...keys(26, 16), ...keys(24, 4, -1)]);
  subscribed.mockRestore();
});

test("a scope that has been replaced stops asking for its remaining categories", async () => {
  const backend = gatedBackend();
  useAccountStore.setState({ accounts: [{ id: "a" }] as never });
  useInboxTabs.setState({ hidden: { a: [] } });
  stop = startPreloading();
  show(inbox, rows.slice(0, 2));
  await vi.waitFor(() => expect(backend.asked).toHaveLength(2));
  useUiStore.setState({ unreadOnly: true }); // a new scope starts its own two
  await vi.waitFor(() => expect(backend.asked).toHaveLength(4));
  const old = backend.asked.slice(0, 2);
  backend.gates.splice(0).forEach((open) => open());
  await vi.waitFor(() => expect(backend.asked).toHaveLength(6));
  // Everything asked after the switch is the new scope's (Unread only); the old one asked nothing more.
  expect(old.every((q) => !q.unreadOnly)).toBe(true);
  expect(backend.asked.slice(2).every((q) => q.unreadOnly === true)).toBe(true);
  stop();
  backend.gates.splice(0).forEach((open) => open());
  await new Promise((r) => setTimeout(r, 0));
  expect(backend.asked).toHaveLength(6);
});

test("a scope that comes back doesn't revive the batch it replaced", async () => {
  const backend = gatedBackend();
  useAccountStore.setState({ accounts: [{ id: "a" }] as never });
  useInboxTabs.setState({ hidden: { a: [] } });
  stop = startPreloading();
  show(inbox, rows.slice(0, 2));
  await vi.waitFor(() => expect(backend.asked).toHaveLength(2)); // batch 1: Unread only off
  useUiStore.setState({ unreadOnly: true });
  await vi.waitFor(() => expect(backend.asked).toHaveLength(4)); // batch 2: on
  useUiStore.setState({ unreadOnly: false });
  await vi.waitFor(() => expect(backend.asked).toHaveLength(6)); // batch 3: off again
  // Releasing everything: only batch 3 asks for its remaining reads (6 categories: 2 asked + 4 more... 6 total).
  for (let i = 0; i < 4; i++) {
    backend.gates.splice(0).forEach((open) => open());
    await new Promise((r) => setTimeout(r, 0));
  }
  expect(backend.asked).toHaveLength(6 + (1 + CATEGORIES.length - 2));
});

test("a scope change while the list reloads stops the old batch, and the old scope can start again", async () => {
  const backend = gatedBackend();
  useAccountStore.setState({ accounts: [{ id: "a" }] as never });
  useInboxTabs.setState({ hidden: { a: [] } });
  stop = startPreloading();
  show(inbox, rows.slice(0, 2));
  await vi.waitFor(() => expect(backend.asked).toHaveLength(2));
  useMailStore.setState({ loading: true }); // the foreground list is reloading
  useUiStore.setState({ unreadOnly: true });
  backend.gates.splice(0).forEach((open) => open());
  await new Promise((r) => setTimeout(r, 0));
  expect(backend.asked).toHaveLength(2); // the stale batch asked nothing more
  useUiStore.setState({ unreadOnly: false }); // back to the old scope, still reloading
  useMailStore.setState({ loading: false });
  await vi.waitFor(() => expect(backend.asked).toHaveLength(4)); // it starts afresh
});
