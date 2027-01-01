import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";
import { beforeEach, expect, test, vi } from "vitest";
import type { ThreadPage, ThreadSummary } from "../lib/tauri";
import { threadKey } from "../mail/mailboxes";
import { __resetMailStoreForTests, newOp, reuseUnchanged, useMailStore } from "./mailStore";
import { __resetUiStoreForTests, useUiStore } from "./uiStore";

const summary = (id: string, accountId = "a"): ThreadSummary => ({
  id,
  accountId,
  subject: `Subject ${id}`,
  snippet: null,
  fromName: null,
  fromAddress: "x@example.com",
  date: 1,
  unread: false,
  starred: false,
  hasAttachment: false,
  messageCount: 1,
  labelIds: [],
  systemLabelIds: [],
});
const page = (...ids: string[]): ThreadPage => ({
  threads: ids.map((id) => summary(id)),
  next: null,
});
const ids = () => useMailStore.getState().threads.map((t) => t.id);

beforeEach(() => {
  __resetMailStoreForTests();
  __resetUiStoreForTests();
});

test("loads threads for the active mailbox across accounts", async () => {
  const calls: [string, unknown][] = [];
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    return cmd === "list_threads" ? page("t1", "t2") : undefined;
  });
  await useMailStore.getState().load({ accountIds: ["a", "b"], labelId: "INBOX" });
  expect(calls).toEqual([["list_threads", { accountIds: ["a", "b"], labelId: "INBOX" }]]);
  expect(ids()).toEqual(["t1", "t2"]);
});

test("reloads on sync:messages_updated", async () => {
  let version = 0;
  mockIPC((cmd) => (cmd === "list_threads" ? page(`t${++version}`) : undefined), {
    shouldMockEvents: true,
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  expect(ids()).toEqual(["t1"]);
  const stop = await useMailStore.getState().subscribe();
  await emit("sync:messages_updated", { accountId: "a", added: ["t2"], removed: [], modified: [] });
  await vi.waitFor(() => expect(ids()).toEqual(["t2"]));
  stop();
});

/** `n` distinct threads, numbered from `from`, newest first. */
const rows = (from: number, n: number, accountId = "a") =>
  Array.from({ length: n }, (_, i) => ({
    ...summary(`t${from + i}`, accountId),
    date: 1000 - (from + i),
  }));
const cursorAfter = (id: string) => ({ lastMessageDate: 0, accountId: "a", threadId: id });
const key = (t: ThreadSummary) => threadKey(t.accountId, t.id);

test("reload keeps the loaded depth", async () => {
  const calls: Record<string, unknown>[] = [];
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return undefined;
    const a = args as Record<string, unknown>;
    calls.push(a);
    if (a.before) return { threads: rows(50, 50), next: null };
    if (a.limit === 100) return { threads: rows(0, 100), next: cursorAfter("t99") };
    return { threads: rows(0, 50), next: cursorAfter("t49") };
  });
  const store = useMailStore.getState();
  await store.load({ accountIds: ["a"], labelId: "INBOX" });
  await useMailStore.getState().loadMore();
  expect(useMailStore.getState().threads).toHaveLength(100);
  await useMailStore.getState().reload();
  const last = calls[calls.length - 1];
  expect(last).toMatchObject({ accountIds: ["a"], labelId: "INBOX", limit: 100 });
  expect(last).not.toHaveProperty("before");
  expect(useMailStore.getState().threads).toHaveLength(100);
  expect(useMailStore.getState().next).toEqual(cursorAfter("t99"));
});

test("reload clamps the depth to 50..500", async () => {
  const limits: unknown[] = [];
  let size = 3;
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return undefined;
    limits.push((args as { limit?: number }).limit);
    return { threads: rows(0, size), next: null };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  await useMailStore.getState().reload();
  size = 800;
  await useMailStore.getState().reload();
  await useMailStore.getState().reload();
  expect(limits).toEqual([undefined, 50, 50, 500]);
});

test("a reload capped below a deep list keeps the rows beyond it, and paging continues past them", async () => {
  const cursorAt = (n: number) => ({
    lastMessageDate: 1000 - n,
    accountId: "a",
    threadId: `t${n}`,
  });
  const newest = { ...summary("new"), date: 5000 };
  const calls: Record<string, unknown>[] = [];
  mockIPC(
    (cmd, args) => {
      if (cmd !== "list_threads") return undefined;
      const a = args as Record<string, unknown>;
      calls.push(a);
      if (a.before) return { threads: rows(600, 10), next: null };
      if (a.limit === 600) return { threads: rows(0, 600), next: cursorAt(599) };
      // New mail on top pushes t499 below the 500 rows the reload reads; t3 was deleted.
      const fresh = [newest, ...rows(0, 500).filter((t) => t.id !== "t3")];
      return { threads: fresh.slice(0, 500), next: cursorAt(499) };
    },
    { shouldMockEvents: true },
  );
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" }, 600);
  const stop = await useMailStore.getState().subscribe();
  await emit("sync:messages_updated", {
    accountId: "a",
    added: ["new"],
    removed: ["t3", "t550"],
    modified: [],
  });
  await vi.waitFor(() => expect(ids()[0]).toBe("new"));
  expect(calls[calls.length - 1]).toMatchObject({ limit: 500 });
  const expected = [
    "new",
    ...rows(0, 600)
      .map((t) => t.id)
      .filter((id) => id !== "t3" && id !== "t550"),
  ];
  expect(ids()).toEqual(expected);
  expect(useMailStore.getState().next).toEqual(cursorAt(599));
  await useMailStore.getState().loadMore();
  expect(calls[calls.length - 1]).toMatchObject({ before: cursorAt(599) });
  expect(ids()).toEqual([...expected, ...rows(600, 10).map((t) => t.id)]);
  stop();
});

test.each([
  ["a mailbox", "list_threads", { accountIds: ["a"], labelId: "INBOX" }],
  ["a search", "search_messages", { accountIds: ["a"], labelId: "ALL", search: "invoice" }],
])(
  "%s read to its end, deeper than a reload, goes on when older mail has downloaded since",
  async (_, command, query) => {
    let stored = 600;
    mockIPC((cmd, args) => {
      if (cmd !== command) return { threads: [], next: {}, failed: [] };
      const { before, limit } = args as { before?: { threadId: string }; limit?: number };
      const from = before ? Number(before.threadId.slice(1)) + 1 : 0;
      const threads = rows(from, Math.min(limit ?? 50, stored - from));
      const last = threads[threads.length - 1];
      const more = from + threads.length < stored;
      return {
        threads,
        next: more ? { lastMessageDate: last.date, accountId: "a", threadId: last.id } : null,
        local: true,
      };
    });
    await useMailStore.getState().load(query, 600);
    expect(useMailStore.getState().next).toBeNull();
    stored = 1100;
    await useMailStore.getState().reload();
    expect(ids()).toHaveLength(600);
    await useMailStore.getState().loadMore();
    expect(ids()).toEqual(rows(0, 650).map((t) => t.id));
  },
);

test("a checked conversation that leaves the list is unchecked when the list reloads", async () => {
  let shown = ["t1", "t2", "t3"];
  mockIPC((cmd) => (cmd === "list_threads" ? page(...shown) : undefined));
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  const k = (id: string) => threadKey("a", id);
  for (const id of ["t1", "t2", "t3"]) useUiStore.getState().toggleChecked(k(id));
  // t2 archived on another device.
  shown = ["t1", "t3"];
  await useMailStore.getState().reload();
  expect(useUiStore.getState().checked).toEqual([k("t1"), k("t3")]);
});

test("loadMore appends and is idempotent while in flight", async () => {
  const calls: Record<string, unknown>[] = [];
  let release: (p: ThreadPage) => void = () => {};
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return undefined;
    const a = args as Record<string, unknown>;
    calls.push(a);
    if (!a.before) return { threads: rows(0, 50), next: cursorAfter("t49") };
    return new Promise<ThreadPage>((resolve) => (release = resolve));
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  const first = useMailStore.getState().loadMore();
  const second = useMailStore.getState().loadMore();
  expect(useMailStore.getState().loading).toBe(true);
  release({ threads: rows(50, 50), next: null });
  await Promise.all([first, second]);
  expect(calls.filter((c) => c.before)).toEqual([
    { accountIds: ["a"], labelId: "INBOX", before: cursorAfter("t49") },
  ]);
  expect(useMailStore.getState().threads.map((t) => t.id)).toEqual(rows(0, 100).map((t) => t.id));
  expect(useMailStore.getState().next).toBeNull();
  expect(useMailStore.getState().loading).toBe(false);
});

test("loadMore does nothing without a next cursor", async () => {
  let calls = 0;
  mockIPC((cmd) => {
    if (cmd === "list_threads") calls++;
    return page("t1");
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  await useMailStore.getState().loadMore();
  expect(calls).toBe(1);
});

test("loadMore skips rows it already has", async () => {
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return undefined;
    return (args as { before?: unknown }).before
      ? { threads: rows(1, 3), next: null }
      : { threads: rows(0, 2), next: cursorAfter("t1") };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  await useMailStore.getState().loadMore();
  expect(ids()).toEqual(["t0", "t1", "t2", "t3"]);
});

test("a reload during loadMore wins; the late page is dropped", async () => {
  let release: (p: ThreadPage) => void = () => {};
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return undefined;
    if ((args as { before?: unknown }).before)
      return new Promise<ThreadPage>((resolve) => (release = resolve));
    return { threads: rows(0, 2), next: cursorAfter("t1") };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  const more = useMailStore.getState().loadMore();
  await useMailStore.getState().reload();
  release({ threads: rows(2, 5), next: null });
  await more;
  expect(ids()).toEqual(["t0", "t1"]);
  expect(useMailStore.getState().next).toEqual(cursorAfter("t1"));
});

test("a failed first page for a new mailbox shows its error, not the old mailbox's rows, and paging stays off", async () => {
  const calls: Record<string, unknown>[] = [];
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return undefined;
    const a = args as Record<string, unknown>;
    calls.push(a);
    if (a.labelId === "SENT") throw { code: "internal", message: "Sent is unavailable" };
    return { threads: rows(0, 50), next: cursorAfter("t49") };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "SENT" });
  expect(useMailStore.getState().error).toEqual({
    code: "internal",
    message: "Sent is unavailable",
  });
  expect(useMailStore.getState().query?.labelId).toBe("SENT");
  expect(useMailStore.getState().threads).toEqual([]);
  expect(useMailStore.getState().next).toBeNull();

  const before = calls.length;
  await useMailStore.getState().loadMore();
  expect(calls).toHaveLength(before);
  expect(useMailStore.getState().threads).toEqual([]);
  expect(useMailStore.getState().error?.message).toBe("Sent is unavailable");
});

test("switching mailboxes keeps the old rows until the new first page arrives", async () => {
  let release: (p: ThreadPage) => void = () => {};
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return undefined;
    if ((args as { labelId: string }).labelId === "SENT")
      return new Promise<ThreadPage>((resolve) => (release = resolve));
    return { threads: rows(0, 2), next: cursorAfter("t1") };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  const switching = useMailStore.getState().load({ accountIds: ["a"], labelId: "SENT" });
  expect(ids()).toEqual(["t0", "t1"]);
  // Paging is off while the switch is in flight.
  await useMailStore.getState().loadMore();
  release({ threads: rows(10, 1), next: null });
  await switching;
  expect(ids()).toEqual(["t10"]);
});

test("a failed reload of the same mailbox keeps its rows and cursor", async () => {
  let fail = false;
  mockIPC((cmd) => {
    if (cmd !== "list_threads") return undefined;
    if (fail) throw { code: "internal", message: "Database busy" };
    return { threads: rows(0, 2), next: cursorAfter("t1") };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  fail = true;
  await useMailStore.getState().reload();
  expect(useMailStore.getState().error?.code).toBe("internal");
  expect(ids()).toEqual(["t0", "t1"]);
  expect(useMailStore.getState().next).toEqual(cursorAfter("t1"));
  expect(useMailStore.getState().errorSource).toBe("load");
});

test("a failed page records errorSource more, and keeps the rows", async () => {
  let fail = false;
  mockIPC((cmd) => {
    if (cmd !== "list_threads") return undefined;
    if (fail) throw { code: "internal", message: "Offline" };
    return { threads: rows(0, 2), next: cursorAfter("t1") };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  fail = true;
  await useMailStore.getState().loadMore();
  expect(useMailStore.getState().error?.message).toBe("Offline");
  expect(useMailStore.getState().errorSource).toBe("more");
  expect(ids()).toEqual(["t0", "t1"]);
});

test("patch rewrites only the rows named by key", async () => {
  mockIPC((cmd) =>
    cmd === "list_threads"
      ? { threads: [summary("t1", "a"), summary("t1", "b"), summary("t2", "a")], next: null }
      : undefined,
  );
  await useMailStore.getState().load({ accountIds: ["a", "b"], labelId: "INBOX" });
  useMailStore.getState().patch(["b:t1", "a:t2"], (t) => ({ ...t, unread: true }));
  expect(useMailStore.getState().threads.map((t) => [key(t), t.unread])).toEqual([
    ["a:t1", false],
    ["b:t1", true],
    ["a:t2", true],
  ]);
});

test("remove drops rows by key across accounts", async () => {
  mockIPC((cmd) =>
    cmd === "list_threads"
      ? { threads: [summary("t1", "a"), summary("t1", "b"), summary("t2", "b")], next: null }
      : undefined,
  );
  await useMailStore.getState().load({ accountIds: ["a", "b"], labelId: "INBOX" });
  useMailStore.getState().remove(["b:t1", "a:t9"]);
  expect(useMailStore.getState().threads.map(key)).toEqual(["a:t1", "b:t2"]);
});

test("pending changes survive loads, reloads and pages until settled", async () => {
  const old = (): ThreadPage => ({
    threads: [summary("t1"), summary("t2"), summary("t3", "b")],
    next: null,
  });
  mockIPC((cmd) => (cmd === "list_threads" ? old() : undefined));
  const store = useMailStore.getState();
  await store.load({ accountIds: ["a", "b"], labelId: "INBOX" });

  const archive = newOp();
  const star = newOp();
  useMailStore.getState().remove(["a:t1", "b:t3"], archive);
  useMailStore.getState().patch(["a:t2"], (t) => ({ ...t, starred: true }), star);
  expect(useMailStore.getState().threads.map((t) => [key(t), t.starred])).toEqual([["a:t2", true]]);

  // The server hasn't heard yet, so these answers still say the old thing.
  await useMailStore.getState().reload();
  expect(useMailStore.getState().threads.map((t) => [key(t), t.starred])).toEqual([["a:t2", true]]);
  await useMailStore.getState().load({ accountIds: ["a", "b"], labelId: "INBOX" });
  expect(useMailStore.getState().threads.map(key)).toEqual(["a:t2"]);

  // One command settling releases only its own changes.
  useMailStore.getState().settle(archive);
  await useMailStore.getState().reload();
  expect(useMailStore.getState().threads.map((t) => [key(t), t.starred])).toEqual([
    ["a:t1", false],
    ["a:t2", true],
    ["b:t3", false],
  ]);
  useMailStore.getState().settle(star);
  await useMailStore.getState().reload();
  expect(useMailStore.getState().threads.every((t) => !t.starred)).toBe(true);
});

test("pending changes also cover rows that arrive on a later page, and apply in the order made", async () => {
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return undefined;
    return (args as { before?: unknown }).before
      ? page("t2")
      : { threads: [summary("t1")], next: cursorAfter("t1") };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  useMailStore.getState().patch(["a:t2"], (t) => ({ ...t, starred: true }), newOp());
  useMailStore.getState().patch(["a:t2"], (t) => ({ ...t, starred: false }), newOp());
  useMailStore.getState().remove(["a:t1"], newOp());
  await useMailStore.getState().loadMore();
  expect(useMailStore.getState().threads.map((t) => [key(t), t.starred])).toEqual([
    ["a:t2", false],
  ]);
});

test("a pending removal is held only for the query it was made in, and settling can be per row", async () => {
  mockIPC((cmd) => (cmd === "list_threads" ? page("t1", "t2") : undefined));
  const inbox = { accountIds: ["a"], labelId: "INBOX" };
  await useMailStore.getState().load(inbox);
  const archive = newOp();
  useMailStore.getState().remove(["a:t1"], archive);
  const flag = newOp();
  useMailStore.getState().patch(["a:t1", "a:t2"], (t) => ({ ...t, starred: true }), flag);

  // Another mailbox still lists it (flag changes follow it everywhere).
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "ALL" });
  expect(useMailStore.getState().threads.map((t) => [key(t), t.starred])).toEqual([
    ["a:t1", true],
    ["a:t2", true],
  ]);
  await useMailStore.getState().load(inbox);
  expect(ids()).toEqual(["t2"]);

  // Settling one row leaves the other's change held.
  useMailStore.getState().settle(flag, ["a:t1"]);
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "ALL" });
  expect(useMailStore.getState().threads.map((t) => [key(t), t.starred])).toEqual([
    ["a:t1", false],
    ["a:t2", true],
  ]);
});

test("changes without an op are not held across reloads", async () => {
  mockIPC((cmd) => (cmd === "list_threads" ? page("t1") : undefined));
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  useMailStore.getState().remove(["a:t1"]);
  await useMailStore.getState().reload();
  expect(ids()).toEqual(["t1"]);
});

test("ignores a stale response", async () => {
  const pending: Record<string, (p: ThreadPage) => void> = {};
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return undefined;
    const label = (args as { labelId: string }).labelId;
    return new Promise<ThreadPage>((resolve) => (pending[label] = resolve));
  });
  const slow = useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  const fast = useMailStore.getState().load({ accountIds: ["a"], labelId: "SENT" });
  await vi.waitFor(() => expect(Object.keys(pending)).toEqual(["INBOX", "SENT"]));
  pending.SENT(page("sent-1"));
  await fast;
  pending.INBOX(page("inbox-1"));
  await slow;
  expect(ids()).toEqual(["sent-1"]);
  expect(useMailStore.getState().query?.labelId).toBe("SENT");
});

test("a just-read row survives syncs and paging until refresh or leaving its mailbox", async () => {
  const calls: Record<string, unknown>[] = [];
  let read = false;
  mockIPC(
    (cmd, args) => {
      if (cmd !== "list_threads") return;
      const a = args as Record<string, unknown>;
      calls.push(a);
      const kept = a.keepRead as [string, string][] | undefined;
      return {
        threads:
          read && !kept?.some(([account, id]) => account === "a" && id === "t1")
            ? []
            : [{ ...summary("t1"), unread: !read }],
        next: a.before ? null : cursorAfter("t1"),
      };
    },
    { shouldMockEvents: true },
  );
  const query = {
    accountIds: ["a"],
    labelId: "INBOX",
    alsoLabelId: "CATEGORY_SOCIAL",
    unreadOnly: true,
  };
  await useMailStore.getState().load(query);
  useMailStore.getState().patch([threadKey("a", "t1")], (t) => ({ ...t, unread: false }));
  read = true;
  const stop = await useMailStore.getState().subscribe();
  await emit("sync:messages_updated", { accountId: "a", added: [], removed: [], modified: ["t1"] });
  await vi.waitFor(() =>
    expect(calls[calls.length - 1]).toMatchObject({ ...query, keepRead: [["a", "t1"]] }),
  );
  expect(ids()).toEqual(["t1"]);
  expect(useMailStore.getState().threads[0].unread).toBe(false);
  await useMailStore.getState().loadMore();
  expect(calls[calls.length - 1]).toMatchObject({
    ...query,
    keepRead: [["a", "t1"]],
    before: cursorAfter("t1"),
  });
  await useMailStore.getState().reload();
  expect(ids()).toEqual([]);
  read = false;
  await useMailStore.getState().load(query);
  useMailStore.getState().patch([threadKey("a", "t1")], (t) => ({ ...t, unread: false }));
  read = true;
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "SENT" });
  await useMailStore.getState().load(query);
  expect(ids()).toEqual([]);
  stop();
});

test("an unread-filter failure clears the previous unfiltered rows and cursor", async () => {
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return;
    if ((args as { unreadOnly?: boolean }).unreadOnly)
      throw { code: "internal", message: "Unavailable" };
    return { threads: [summary("t1")], next: cursorAfter("t1") };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX", unreadOnly: true });
  expect(ids()).toEqual([]);
  expect(useMailStore.getState().next).toBeNull();
});

test("reading during a background load replaces the query that did not yet retain the row", async () => {
  let release!: (page: ThreadPage) => void;
  let calls = 0;
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return;
    calls++;
    if (calls === 2)
      return new Promise<ThreadPage>((resolve) => {
        release = resolve;
      });
    const keep = (args as { keepRead?: [string, string][] }).keepRead;
    return { threads: [{ ...summary("t1"), unread: !keep?.length }], next: null };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX", unreadOnly: true });
  const background = useMailStore.getState().reload(true);
  await vi.waitFor(() => expect(release).toBeDefined());
  useMailStore.getState().patch([threadKey("a", "t1")], (t) => ({
    ...t,
    unread: false,
  }));
  // The new query waits for the one running (one reload at a time), whose answer is then dropped.
  expect(calls).toBe(2);
  release({ threads: [], next: null });
  await background;
  expect(ids()).toEqual(["t1"]);
  await vi.waitFor(() => expect(calls).toBe(3));
  await vi.waitFor(() => expect(useMailStore.getState().loading).toBe(false));
  expect(ids()).toEqual(["t1"]);
  expect(useMailStore.getState().threads[0].unread).toBe(false);
});

test("switching Unread only on shows the loaded unread rows before the query answers", async () => {
  const all = rows(1, 6).map((t, i) => ({ ...t, unread: i % 2 === 0 }));
  const pending: ((page: ThreadPage) => void)[] = [];
  const calls: Record<string, unknown>[] = [];
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return;
    calls.push(args as Record<string, unknown>);
    if (!(args as { unreadOnly?: boolean }).unreadOnly)
      return { threads: all, next: cursorAfter("t6") };
    return new Promise<ThreadPage>((resolve) => pending.push(resolve));
  });
  const inbox = { accountIds: ["a"], labelId: "INBOX" };
  await useMailStore.getState().load(inbox);

  const loading = useMailStore.getState().load({ ...inbox, unreadOnly: true });
  // Newest first, as the query will list them, and paged on from the same cursor.
  expect(ids()).toEqual(["t1", "t3", "t5"]);
  expect(useMailStore.getState().next).toEqual(cursorAfter("t6"));
  expect(useMailStore.getState().loading).toBe(true);
  // Reading one of them while the query runs keeps it, as in a loaded unread list.
  useMailStore.getState().patch([threadKey("a", "t3")], (t) => ({ ...t, unread: false }));
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2]).toMatchObject({ keepRead: [["a", "t3"]] });

  // The first answer predates the read, so the store waits for the one that keeps t3.
  pending[0]({ threads: rows(1, 1).map((t) => ({ ...t, unread: true })), next: null });
  await loading;
  pending[1]({
    threads: [...rows(1, 1), ...rows(3, 1), ...rows(5, 1), ...rows(9, 1)].map((t) => ({
      ...t,
      unread: t.id !== "t3",
    })),
    next: null,
  });
  await vi.waitFor(() => expect(ids()).toEqual(["t1", "t3", "t5", "t9"]));
});

test("switching Unread only off restores the full list at once, as it is now", async () => {
  const all = rows(1, 4).map((t, i) => ({ ...t, unread: i < 2 }));
  let hold = false;
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return;
    if (hold) return new Promise<ThreadPage>(() => {});
    return (args as { unreadOnly?: boolean }).unreadOnly
      ? { threads: all.filter((t) => t.unread), next: null }
      : { threads: all, next: null };
  });
  const inbox = { accountIds: ["a"], labelId: "INBOX" };
  await useMailStore.getState().load(inbox);
  await useMailStore.getState().load({ ...inbox, unreadOnly: true });
  expect(ids()).toEqual(["t1", "t2"]);
  // In the unread list: t1 is read, t2 archived.
  useMailStore.getState().patch([threadKey("a", "t1")], (t) => ({ ...t, unread: false }));
  useMailStore.getState().remove([threadKey("a", "t2")]);

  hold = true;
  void useMailStore.getState().load(inbox);
  expect(ids()).toEqual(["t1", "t3", "t4"]);
  expect(useMailStore.getState().threads[0].unread).toBe(false);
});

test("another mailbox never borrows the unread rows of the last one", async () => {
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return;
    if ((args as { labelId: string }).labelId === "SENT") return new Promise<ThreadPage>(() => {});
    return { threads: rows(1, 2).map((t) => ({ ...t, unread: true })), next: null };
  });
  await useMailStore.getState().load({ accountIds: ["a"], labelId: "INBOX" });
  void useMailStore.getState().load({ accountIds: ["a"], labelId: "SENT", unreadOnly: true });
  expect(useMailStore.getState().loadedQuery?.labelId).toBe("INBOX");
});

test("switching Unread only off keeps the rows past the unread page", async () => {
  // 100 rows, 80 unread; the unread query answers with its first 50 only.
  const all = rows(1, 100).map((t, i) => ({ ...t, unread: i % 5 !== 0 }));
  let hold = false;
  mockIPC((cmd, args) => {
    if (cmd !== "list_threads") return;
    if (hold) return new Promise<ThreadPage>(() => {});
    if (!(args as { unreadOnly?: boolean }).unreadOnly) return { threads: all, next: null };
    const unread = all.filter((t) => t.unread).slice(0, 50);
    return { threads: unread, next: cursorAfter(unread[49].id) };
  });
  const inbox = { accountIds: ["a"], labelId: "INBOX" };
  await useMailStore.getState().load(inbox);
  await useMailStore.getState().load({ ...inbox, unreadOnly: true });
  expect(ids()).toHaveLength(50);

  hold = true;
  void useMailStore.getState().load(inbox);
  expect(ids()).toEqual(all.map((t) => t.id));
  expect(useMailStore.getState().next).toBeNull();
});

test("a row restored in the unread list comes back with the full list", async () => {
  const all = rows(1, 3).map((t) => ({ ...t, unread: true }));
  let hold = false;
  mockIPC((cmd) => {
    if (cmd !== "list_threads") return;
    if (hold) return new Promise<ThreadPage>(() => {});
    return { threads: all, next: null };
  });
  const inbox = { accountIds: ["a"], labelId: "INBOX" };
  await useMailStore.getState().load(inbox);
  await useMailStore.getState().load({ ...inbox, unreadOnly: true });
  // Archived, then undone: the reload brings it back.
  useMailStore.getState().remove([threadKey("a", "t1")]);
  await useMailStore.getState().reload(true);
  expect(ids()).toEqual(["t1", "t2", "t3"]);

  hold = true;
  void useMailStore.getState().load(inbox);
  expect(ids()).toEqual(["t1", "t2", "t3"]);
});

test("a reload keeps the objects of rows that didn't change, so memoized rows don't re-render", () => {
  const before = [summary("t1"), summary("t2"), summary("t3")];
  const fresh = [summary("t1"), { ...summary("t2"), unread: true }, summary("t3")];
  const after = reuseUnchanged(before, fresh);
  expect(after[0]).toBe(before[0]);
  expect(after[1]).toBe(fresh[1]);
  expect(after[2]).toBe(before[2]);
  // Label lists are compared by value.
  const relabelled = [summary("t1"), summary("t2"), { ...summary("t3"), labelIds: ["L1"] }];
  expect(reuseUnchanged(before, relabelled)[2]).toBe(relabelled[2]);
  // Nothing changed: the same array, so the list doesn't re-render at all.
  expect(reuseUnchanged(before, [summary("t1"), summary("t2"), summary("t3")])).toBe(before);
  // Same rows, new order: the rows are kept, the array is new.
  const reordered = reuseUnchanged(before, [summary("t3"), summary("t1"), summary("t2")]);
  expect(reordered).not.toBe(before);
  expect(reordered).toEqual([before[2], before[0], before[1]]);
  expect(reordered[0]).toBe(before[2]);
});
