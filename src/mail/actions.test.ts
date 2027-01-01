import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useToastStore } from "../components/ui/Toast";
import { showContextMenu } from "../lib/contextMenu";
import type { LabelInfo, MessageDetail, ThreadDetail, ThreadSummary } from "../lib/tauri";
import { __resetLabelStoreForTests, useLabelStore } from "../store/labelStore";
import { __resetMailStoreForTests, useMailStore } from "../store/mailStore";
import { __resetThreadStoreForTests, useThreadStore } from "../store/threadStore";
import { __resetUiStoreForTests, useUiStore } from "../store/uiStore";
import { usePickerStore } from "../labels/pickerStore";
import { useAccountStore } from "../store/accountStore";
import {
  applyLabel,
  archive,
  archiveSlotAction,
  findSimilar,
  markSearchResultsRead,
  moveSelection,
  moveTo,
  moveToCategory,
  openAndMarkRead,
  openFocused,
  openLabelMenu,
  openMoveMenu,
  reportSpam,
  setImportant,
  setRead,
  setStarred,
  targets,
  toggleLabel,
  toggleStar,
  trash,
} from "./actions";
import { appCommands } from "../keyboard/appCommands";
import { threadKey } from "./mailboxes";

vi.mock("../lib/contextMenu", () => ({ showContextMenu: vi.fn(async () => {}) }));

const thread = (n: number, accountId = "a1", over: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: `t${n}`,
  accountId,
  subject: `Subject ${n}`,
  snippet: null,
  fromName: null,
  fromAddress: null,
  date: 1_700_000_000_000 - n * 1000,
  unread: false,
  starred: false,
  hasAttachment: false,
  messageCount: 1,
  labelIds: [],
  systemLabelIds: [],
  ...over,
});
const key = (n: number, accountId = "a1") => threadKey(accountId, `t${n}`);

interface Call {
  cmd: string;
  args: Record<string, unknown>;
}
let calls: Call[] = [];
/** Accounts whose commands the fake backend rejects. */
let rejecting: Set<string>;
/** What `list_threads` answers: the cache as the server side sees it. */
let listPage: ThreadSummary[];
/** What `get_thread` answers, by thread key. */
let details: Record<string, ThreadDetail>;
/** While set, `get_thread` answers only once it settles. */
let detailGate: Promise<void> | null;
/** Commands held back: `modify_threads` and `trash_threads` calls that match wait for their gate, as when the cache hasn't applied them yet. */
let gates: Array<{ match: (args: Record<string, unknown>) => boolean; open: Promise<void> }>;
/** Hold the matching commands (all of them by default); returns the release. */
const hold = (match: (args: Record<string, unknown>) => boolean = () => true) => {
  let release!: () => void;
  const gate = { match, open: new Promise<void>((resolve) => (release = resolve)) };
  gates.push(gate);
  return () => {
    gates = gates.filter((g) => g !== gate);
    release();
  };
};

const modifyCalls = () => calls.filter((c) => c.cmd === "modify_threads").map((c) => c.args);
const toasts = () => useToastStore.getState().toasts;
const last = <T>(items: T[]): T => items[items.length - 1];

const realReloadFn = useMailStore.getState().reload;
/** Use the store's real reload, answered by `listPage`, instead of the mock the other tests count calls on. */
const useRealReload = (accountIds = ["a1"]) =>
  useMailStore.setState({ reload: realReloadFn, query: { accountIds, labelId: "INBOX" } });
/** Reload for real, with the server side saying `rows`. */
const reloadWith = async (rows: ThreadSummary[]) => {
  listPage = rows;
  await realReloadFn();
};
const realPrefetch = useThreadStore.getState().prefetch;
const realWaitForDetail = useThreadStore.getState().waitForDetail;
let reload: ReturnType<typeof vi.fn<typeof realReloadFn>>;

const setList = (threads: ThreadSummary[]) => useMailStore.setState({ threads });
const listKeys = () => useMailStore.getState().threads.map((t) => threadKey(t.accountId, t.id));
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  localStorage.clear();
  __resetUiStoreForTests();
  __resetMailStoreForTests();
  __resetThreadStoreForTests();
  __resetLabelStoreForTests();
  useToastStore.setState({ toasts: [] });
  usePickerStore.getState().close();
  calls = [];
  rejecting = new Set();
  reload = vi.fn(async () => {});
  useMailStore.setState({ reload, query: null });
  listPage = [];
  details = {};
  detailGate = null;
  gates = [];
  mockIPC((cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args: a });
    if (cmd === "list_threads") return { threads: listPage, next: null };
    if (cmd === "get_thread")
      return (async () => {
        await detailGate;
        return details[threadKey(a.accountId as string, a.threadId as string)];
      })();
    if (cmd !== "modify_threads" && cmd !== "trash_threads") return undefined;
    return (async () => {
      await Promise.all(gates.filter((g) => g.match(a)).map((g) => g.open));
      if (rejecting.has(a.accountId as string))
        throw { code: "gmail", message: `Gmail refused ${a.accountId}` };
    })();
  });
});
afterEach(() => {
  clearMocks();
  useMailStore.setState({ reload: realReloadFn });
  useThreadStore.setState({ prefetch: realPrefetch, waitForDetail: realWaitForDetail });
  vi.mocked(showContextMenu).mockClear();
});

describe("archive", () => {
  test("removes rows now, calls modify_threads once per account, and opens the next row", async () => {
    setList([thread(1), thread(2), thread(3, "a2"), thread(4)]);
    useUiStore.setState({ checked: [key(2), key(3, "a2"), key(4)], openThread: key(2) });

    const done = archive();
    // Synchronously: before any command has settled.
    expect(listKeys()).toEqual([key(1)]);
    expect(useUiStore.getState().checked).toEqual([]);
    expect(useUiStore.getState().openThread).toBe(key(1));
    await done;

    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t2", "t4"], add: [], remove: ["INBOX"] },
      { accountId: "a2", threadIds: ["t3"], add: [], remove: ["INBOX"] },
    ]);
    expect(toasts()[0]).toMatchObject({ title: "Archived", description: "3 conversations" });
  });

  test("the open row goes to the one below, else the one above, else nothing", async () => {
    setList([thread(1), thread(2), thread(3)]);
    useUiStore.setState({ openThread: key(2) });
    await archive();
    expect(useUiStore.getState().openThread).toBe(key(3));
    await archive();
    expect(useUiStore.getState().openThread).toBe(key(1));
    await archive();
    expect(useUiStore.getState().openThread).toBeNull();
    expect(listKeys()).toEqual([]);
  });

  test("outside the inbox the rows stay (they only lose the INBOX label)", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "STARRED" }, openThread: key(1) });
    setList([thread(1), thread(2)]);
    await archive();
    expect(listKeys()).toEqual([key(1), key(2)]);
    expect(useUiStore.getState().openThread).toBe(key(1));
    expect(modifyCalls()).toHaveLength(1);
  });

  test("undo re-adds INBOX and reloads the rows back", async () => {
    setList([thread(1), thread(2)]);
    useUiStore.setState({ openThread: key(1) });
    await archive();
    toasts()[0].action!.run();
    await flush();
    expect(modifyCalls()[1]).toEqual({
      accountId: "a1",
      threadIds: ["t1"],
      add: ["INBOX"],
      remove: [],
    });
    expect(reload).toHaveBeenCalled();
  });

  test("rejection for one account restores only that account's rows", async () => {
    setList([thread(1), thread(2, "a2")]);
    useUiStore.setState({ checked: [key(1), key(2, "a2")] });
    rejecting.add("a2");
    // The cache after the failed call: a1's thread is archived there, a2's never was.
    reload.mockImplementation(async () => setList([thread(2, "a2")]));

    await archive();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(listKeys()).toEqual([key(2, "a2")]);
    expect(toasts().map((t) => t.title)).toContain("Gmail refused a2");
    // The account that went through still gets its Undo.
    const announced = toasts().find((t) => t.title === "Archived");
    expect(announced?.description).toBeUndefined();
    announced!.action!.run();
    await flush();
    expect(last(modifyCalls())).toEqual({
      accountId: "a1",
      threadIds: ["t1"],
      add: ["INBOX"],
      remove: [],
    });
  });

  test("nothing is announced when every account is refused", async () => {
    setList([thread(1)]);
    useUiStore.setState({ openThread: key(1) });
    rejecting.add("a1");
    await archive();
    expect(toasts().map((t) => t.title)).toEqual(["Gmail refused a1"]);
    expect(toasts()[0].tone).toBe("danger");
  });
});

describe("pending changes and reloads", () => {
  const starredOf = () => useMailStore.getState().threads.map((t) => t.starred);

  test("a reload answered before the command commits doesn't bring archived rows back; settling releases them", async () => {
    useRealReload(["a1", "a2"]);
    const rows = [thread(1), thread(2), thread(3, "a2")];
    setList(rows);
    useUiStore.setState({ checked: [key(1), key(3, "a2")] });
    const release = hold();

    const done = archive();
    await reloadWith(rows); // the cache hasn't heard yet, so this still has all three
    expect(listKeys()).toEqual([key(2)]);
    await reloadWith(rows); // another account's event does the same
    expect(listKeys()).toEqual([key(2)]);

    release();
    await done;
    // Settled: the server side is the authority again.
    await reloadWith([thread(2)]);
    expect(listKeys()).toEqual([key(2)]);
    await reloadWith(rows);
    expect(listKeys()).toEqual(rows.map((t) => threadKey(t.accountId, t.id)));
  });

  test("a second s reads the optimistic star and unstars", async () => {
    useRealReload();
    setList([thread(1)]);
    useUiStore.setState({ openThread: key(1) });
    const release = hold();

    const first = toggleStar();
    await reloadWith([thread(1)]);
    expect(starredOf()).toEqual([true]);
    const second = toggleStar();
    await flush();
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: ["STARRED"], remove: [] },
      { accountId: "a1", threadIds: ["t1"], add: [], remove: ["STARRED"] },
    ]);
    release();
    await Promise.all([first, second]);
    expect(starredOf()).toEqual([false]);
  });

  test("opening an unread thread marks it read once even when a reload says it is still unread", async () => {
    useRealReload();
    setList([thread(1, "a1", { unread: true })]);
    const release = hold();

    openAndMarkRead(key(1));
    await reloadWith([thread(1, "a1", { unread: true })]);
    expect(useMailStore.getState().threads[0].unread).toBe(false);
    openAndMarkRead(key(1));
    release();
    await flush();
    expect(modifyCalls()).toHaveLength(1);
  });

  test("Undo is held the same way: a reload before it commits keeps the undone state, settling releases it", async () => {
    useRealReload();
    setList([thread(1)]);
    useUiStore.setState({ openThread: key(1) });
    await setStarred(true);
    expect(starredOf()).toEqual([true]);

    const release = hold();
    toasts()[0].action!.run();
    expect(starredOf()).toEqual([false]);
    await reloadWith([thread(1, "a1", { starred: true })]); // the server side still has the star
    expect(starredOf()).toEqual([false]);

    release();
    await flush();
    await reloadWith([thread(1, "a1", { starred: true })]);
    expect(starredOf()).toEqual([true]);
  });

  test("each account is released when its own command settles, not when the slowest does", async () => {
    useRealReload(["a1", "a2"]);
    const rows = [thread(1), thread(2, "a2")];
    setList(rows);
    useUiStore.setState({ checked: [key(1), key(2, "a2")] });
    const releaseB = hold((a) => a.accountId === "a2");

    const starring = setStarred(true);
    await flush(); // A's command has settled; B's is still pending
    await reloadWith(rows); // the server side has neither star
    expect(starredOf()).toEqual([false, true]); // A is released and shows it; B's star is still held

    // Unstar A while B is still pending: a reload must not bring A's older star back.
    useUiStore.setState({ openThread: key(1), checked: [] });
    await setStarred(false);
    await reloadWith([thread(1, "a1", { starred: false }), thread(2, "a2")]);
    expect(
      useMailStore.getState().threads.map((t) => [threadKey(t.accountId, t.id), t.starred]),
    ).toEqual([
      [key(1), false],
      [key(2, "a2"), true], // B is held
    ]);

    releaseB();
    await starring;
    await reloadWith(rows);
    expect(starredOf()).toEqual([false, false]); // nothing held any more
  });

  test("archiving in the inbox doesn't hide the conversation in All Mail while the command is pending", async () => {
    useRealReload();
    const rows = [thread(1), thread(2)];
    setList(rows);
    useUiStore.setState({ openThread: key(1) });
    const release = hold();

    const done = archive();
    expect(listKeys()).toEqual([key(2)]);
    // Switch to All Mail: the cache still lists the thread there (it is only losing INBOX).
    useMailStore.setState({ query: { accountIds: ["a1"], labelId: "ALL" } });
    listPage = rows;
    await useMailStore.getState().load({ accountIds: ["a1"], labelId: "ALL" });
    expect(listKeys()).toEqual([key(1), key(2)]);
    await reloadWith(rows); // an event reload of All Mail
    expect(listKeys()).toEqual([key(1), key(2)]);

    // Back in the inbox the removal is still held until the command settles.
    await useMailStore.getState().load({ accountIds: ["a1"], labelId: "INBOX" });
    expect(listKeys()).toEqual([key(2)]);
    release();
    await done;
    await useMailStore.getState().load({ accountIds: ["a1"], labelId: "INBOX" });
    expect(listKeys()).toEqual([key(1), key(2)]);
  });

  test("a refusal releases the changes before it reloads, so the refused rows come back", async () => {
    useRealReload(["a1", "a2"]);
    listPage = [thread(2, "a2")]; // a1's thread is archived in the cache, a2's is not
    setList([thread(1), thread(2, "a2")]);
    useUiStore.setState({ checked: [key(1), key(2, "a2")] });
    rejecting.add("a2");
    await archive();
    await flush();
    expect(listKeys()).toEqual([key(2, "a2")]);
  });
});

describe("Undo of a mixed selection", () => {
  const inbox = { systemLabelIds: ["INBOX"] };
  test.each([
    {
      name: "archive",
      act: () => archive(),
      rows: [inbox, {}],
      undo: { add: ["INBOX"], remove: [] },
    },
    {
      name: "star",
      act: () => setStarred(true),
      rows: [{}, { starred: true }],
      undo: { add: [], remove: ["STARRED"] },
    },
    {
      name: "mark as read",
      act: () => setRead(true),
      rows: [{ unread: true }, {}],
      undo: { add: ["UNREAD"], remove: [] },
    },
  ])("$name: only the conversations it changed", async ({ act, rows, undo }) => {
    useUiStore.setState({
      mailbox: { accountId: "a1", labelId: "ALL" },
      checked: [key(1), key(2)],
    });
    const before = rows.map((over, i) => thread(i + 1, "a1", over));
    setList(before);
    await act();
    expect(modifyCalls()[0].threadIds).toEqual(["t1", "t2"]);
    toasts()[0].action!.run();
    await flush();
    expect(modifyCalls().slice(1)).toEqual([{ accountId: "a1", threadIds: ["t1"], ...undo }]);
    expect(useMailStore.getState().threads).toEqual(before);

    // Nothing it changed: nothing to undo.
    useUiStore.setState({ checked: [key(2)] });
    await act();
    expect(last(toasts()).action).toBeUndefined();
  });
});

describe("trash", () => {
  test("calls trash_threads and toasts without undo", async () => {
    setList([thread(1), thread(2)]);
    useUiStore.setState({ openThread: key(1) });
    await trash();
    expect(calls.filter((c) => c.cmd === "trash_threads").map((c) => c.args)).toEqual([
      { accountId: "a1", threadIds: ["t1"] },
    ]);
    expect(modifyCalls()).toEqual([]);
    expect(toasts()[0].title).toBe("Moved to Trash");
    expect(toasts()[0].action).toBeUndefined();
    expect(listKeys()).toEqual([key(2)]);
    expect(useUiStore.getState().openThread).toBe(key(2));
  });

  test("in Trash it says so and changes nothing", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "TRASH" }, openThread: key(1) });
    setList([thread(1)]);
    await trash();
    expect(calls).toEqual([]);
    expect(listKeys()).toEqual([key(1)]);
    expect(toasts()[0].title).toBe("Already in Trash");
  });
});

describe("leaving Spam and Trash", () => {
  test("in Spam, archive is Not spam: back to the inbox, out of the list, no Undo", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "SPAM" }, openThread: key(1) });
    setList([thread(1), thread(2)]);
    await archiveSlotAction();
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: ["INBOX"], remove: ["SPAM"] },
    ]);
    expect(listKeys()).toEqual([key(2)]);
    expect(toasts()[0].title).toBe("Marked as not spam");
    expect(toasts()[0].action).toBeUndefined();
  });

  test("in Trash, archive is Move to Inbox", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "TRASH" }, openThread: key(1) });
    setList([thread(1)]);
    await archiveSlotAction();
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: ["INBOX"], remove: ["SPAM"] },
    ]);
    expect(listKeys()).toEqual([]);
    expect(toasts()[0].title).toBe("Moved to Inbox");
  });

  test("archive itself stays archive there (the Inbox chip's x on a conversation partly in Trash)", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "TRASH" }, openThread: key(1) });
    setList([thread(1)]);
    await archive([key(1)], { evenIfGone: true });
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: [], remove: ["INBOX"] },
    ]);
  });

  test("the open conversation's label chips leave Trash and Spam at once", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "TRASH" }, openThread: key(1) });
    setList([thread(1)]);
    useThreadStore.setState({
      details: new Map([
        [
          key(1),
          {
            thread: thread(1),
            messages: [{ id: "m1", labelIds: ["TRASH", "UNREAD"] } as MessageDetail],
          } as ThreadDetail,
        ],
      ]),
    });
    await archiveSlotAction();
    expect(useThreadStore.getState().details.get(key(1))?.messages[0].labelIds).toEqual([
      "UNREAD",
      "INBOX",
    ]);
  });
});

describe("report spam", () => {
  const inbox = { systemLabelIds: ["INBOX"] };

  test("adds Spam and removes INBOX, takes the rows out of the list, and Undo restores the inbox", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "INBOX" }, openThread: key(1) });
    setList([thread(1, "a1", inbox), thread(2, "a1", inbox)]);
    await reportSpam();
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: ["SPAM"], remove: ["INBOX"] },
    ]);
    expect(listKeys()).toEqual([key(2)]);
    expect(toasts()[0].title).toBe("Conversation reported as spam");
    toasts()[0].action?.run();
    await flush();
    expect(modifyCalls()[1]).toEqual({
      accountId: "a1",
      threadIds: ["t1"],
      add: ["INBOX"],
      remove: ["SPAM"],
    });
  });

  test("a selection is reported together; Undo brings INBOX back only to what had it", async () => {
    useUiStore.setState({
      mailbox: { accountId: "a1", labelId: "STARRED" },
      checked: [key(1), key(2)],
    });
    setList([thread(1, "a1", inbox), thread(2, "a1", { systemLabelIds: [] })]);
    await reportSpam();
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1", "t2"], add: ["SPAM"], remove: ["INBOX"] },
    ]);
    expect(toasts()[0].title).toBe("Conversations reported as spam");
    expect(toasts()[0].description).toBe("2 conversations");
    toasts()[0].action?.run();
    await flush();
    expect(modifyCalls().slice(1)).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: ["INBOX"], remove: ["SPAM"] },
      { accountId: "a1", threadIds: ["t2"], add: [], remove: ["SPAM"] },
    ]);
  });

  test("skips conversations already in Spam, Trash or Drafts, and does nothing when none are left", async () => {
    useUiStore.setState({ checked: [key(1), key(2), key(3), key(4)] });
    setList([
      thread(1, "a1", { systemLabelIds: ["SPAM"] }),
      thread(2, "a1", { systemLabelIds: ["TRASH"] }),
      thread(3, "a1", { systemLabelIds: ["DRAFT"] }),
      thread(4, "a1", inbox),
    ]);
    await reportSpam();
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t4"], add: ["SPAM"], remove: ["INBOX"] },
    ]);
    await reportSpam([key(1)]);
    expect(modifyCalls()).toHaveLength(1);
  });

  test("in search results the rows leave too: local search never lists Spam", async () => {
    useMailStore.setState({ query: { accountIds: ["a1"], labelId: "ALL", search: "x" } });
    setList([thread(1, "a1", inbox), thread(2, "a1", inbox)]);
    await reportSpam([key(1)]);
    expect(listKeys()).toEqual([key(2)]);
  });

  test("is the Report spam command, bound to !", () => {
    const command = appCommands().find((c) => c.id === "conversation.report-spam");
    expect(command?.shortcut).toBe("!");
  });
});

describe("star and read", () => {
  test("star toggles based on the first target's state", async () => {
    setList([thread(1, "a1", { starred: true }), thread(2)]);
    useUiStore.setState({ checked: [key(1), key(2)] });
    await toggleStar();
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1", "t2"], add: [], remove: ["STARRED"] },
    ]);
    expect(useMailStore.getState().threads.map((t) => t.starred)).toEqual([false, false]);

    useUiStore.setState({ checked: [key(2), key(1)] });
    await toggleStar();
    expect(modifyCalls()[1]).toEqual({
      accountId: "a1",
      threadIds: ["t2", "t1"],
      add: ["STARRED"],
      remove: [],
    });
    expect(useMailStore.getState().threads.map((t) => t.starred)).toEqual([true, true]);
  });

  test("starring and reading patch the rows, announce, and undo restores the patch", async () => {
    setList([thread(1, "a1", { unread: true })]);
    useUiStore.setState({ openThread: key(1) });
    await setStarred(true);
    expect(useMailStore.getState().threads[0].starred).toBe(true);
    expect(toasts()[0].title).toBe("Starred");
    toasts()[0].action!.run();
    expect(useMailStore.getState().threads[0].starred).toBe(false);
    await flush();
    expect(modifyCalls()[1]).toMatchObject({ add: [], remove: ["STARRED"] });

    await setRead(true);
    expect(useMailStore.getState().threads[0].unread).toBe(false);
    expect(modifyCalls()[2]).toMatchObject({ add: [], remove: ["UNREAD"] });
    expect(last(toasts())?.title).toBe("Marked as read");
    last(toasts())!.action!.run();
    expect(useMailStore.getState().threads[0].unread).toBe(true);
  });
});

describe("important", () => {
  test("marking patches the rows and the cached conversation, announces, and Undo restores them", async () => {
    setList([thread(1, "a1", { systemLabelIds: ["INBOX"] })]);
    useUiStore.setState({ openThread: key(1) });
    await setImportant(true);
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: ["IMPORTANT"], remove: [] },
    ]);
    expect(useMailStore.getState().threads[0].systemLabelIds).toEqual(["IMPORTANT", "INBOX"]);
    expect(toasts()[0].title).toBe("Marked as important");

    toasts()[0].action!.run();
    expect(useMailStore.getState().threads[0].systemLabelIds).toEqual(["INBOX"]);
    await flush();
    expect(modifyCalls()[1]).toMatchObject({ add: [], remove: ["IMPORTANT"] });
  });

  test("Undo takes the label back off the open conversation's messages too", async () => {
    setList([thread(1, "a1", { systemLabelIds: ["INBOX"] })]);
    useUiStore.setState({ openThread: key(1) });
    useThreadStore.setState({
      details: new Map([
        [
          key(1),
          {
            thread: thread(1, "a1", { systemLabelIds: ["INBOX"] }),
            messages: [{ id: "m1", labelIds: ["INBOX"] } as MessageDetail],
          } as ThreadDetail,
        ],
      ]),
    });
    await setImportant(true);
    const labels = () => useThreadStore.getState().details.get(key(1))?.messages[0].labelIds;
    expect(labels()).toContain("IMPORTANT");
    toasts()[0].action!.run();
    expect(labels()).not.toContain("IMPORTANT");
  });

  test("only the conversations that aren't in that state yet change; none left does nothing", async () => {
    setList([
      thread(1, "a1", { systemLabelIds: ["IMPORTANT"] }),
      thread(2),
      thread(3, "a1", { systemLabelIds: ["IMPORTANT"] }),
    ]);
    useUiStore.setState({ checked: [key(1), key(2), key(3)] });
    await setImportant(true);
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t2"], add: ["IMPORTANT"], remove: [] },
    ]);

    await setImportant(true);
    expect(modifyCalls()).toHaveLength(1);
    expect(toasts()).toHaveLength(1);
  });

  test("not important takes the row out of the Important mailbox, and Undo asks the cache to bring it back", async () => {
    setList([
      thread(1, "a1", { systemLabelIds: ["IMPORTANT"] }),
      thread(2, "a1", { systemLabelIds: ["IMPORTANT"] }),
    ]);
    useUiStore.setState({ mailbox: { accountId: null, labelId: "IMPORTANT" }, openThread: key(1) });
    await setImportant(false);
    expect(listKeys()).toEqual([key(2)]);
    expect(modifyCalls()[0]).toMatchObject({ add: [], remove: ["IMPORTANT"] });
    expect(toasts()[0].title).toBe("Marked as not important");
    expect(toasts()[0].action).toBeDefined();
  });

  test("in a search the row stays, like archive", async () => {
    setList([thread(1, "a1", { systemLabelIds: ["IMPORTANT"] })]);
    useMailStore.setState({
      query: { accountIds: ["a1"], labelId: "ALL", search: "is:important" },
    });
    useUiStore.setState({ openThread: key(1) });
    await setImportant(false);
    expect(listKeys()).toEqual([key(1)]);
    expect(useMailStore.getState().threads[0].systemLabelIds).toEqual([]);
  });

  test("a partly trashed conversation that still shows IMPORTANT can be cleared", async () => {
    setList([thread(1, "a1", { systemLabelIds: ["IMPORTANT", "TRASH"] })]);
    useUiStore.setState({ openThread: key(1) });
    await setImportant(false);
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: [], remove: ["IMPORTANT"] },
    ]);
  });

  test("Spam and Trash conversations can't be marked: Gmail shows no importance there", async () => {
    setList([
      thread(1, "a1", { systemLabelIds: ["SPAM"] }),
      thread(2, "a1", { systemLabelIds: ["TRASH"] }),
    ]);
    useUiStore.setState({ checked: [key(1), key(2)] });
    await setImportant(true);
    expect(modifyCalls()).toEqual([]);
    expect(toasts()).toHaveLength(0);
  });

  test("not important elsewhere keeps the row", async () => {
    setList([thread(1, "a1", { systemLabelIds: ["IMPORTANT", "INBOX"] })]);
    useUiStore.setState({ openThread: key(1) });
    await setImportant(false);
    expect(useMailStore.getState().threads[0].systemLabelIds).toEqual(["INBOX"]);
  });

  test("+ and = mark important and - marks not important, through the registry commands", () => {
    const byId = new Map(appCommands().map((c) => [c.id, c]));
    expect(byId.get("conversation.mark-important")?.shortcut).toBe("+");
    expect(byId.get("conversation.mark-important-alt")?.shortcut).toBe("=");
    expect(byId.get("conversation.mark-not-important")?.shortcut).toBe("-");
    setList([thread(1)]);
    useUiStore.setState({ openThread: key(1) });
    byId.get("conversation.mark-important-alt")!.run();
    expect(useMailStore.getState().threads[0].systemLabelIds).toEqual(["IMPORTANT"]);
    byId.get("conversation.mark-not-important")!.run();
    expect(useMailStore.getState().threads[0].systemLabelIds).toEqual([]);
  });
});

describe("the selection", () => {
  test("stays checked through a change that keeps the rows, so mark read then archive acts on the same ones", async () => {
    setList([thread(1, "a1", { unread: true }), thread(2), thread(3, "a1", { unread: true })]);
    useUiStore.setState({ checked: [key(1), key(3)] });

    await setRead(true);
    expect(useUiStore.getState().checked).toEqual([key(1), key(3)]);
    await toggleStar();
    expect(useUiStore.getState().checked).toEqual([key(1), key(3)]);

    const done = archive();
    expect(listKeys()).toEqual([key(2)]);
    expect(useUiStore.getState().checked).toEqual([]);
    await done;
    expect(last(modifyCalls())).toEqual({
      accountId: "a1",
      threadIds: ["t1", "t3"],
      add: [],
      remove: ["INBOX"],
    });
  });

  test("a row that leaves is unchecked, the rest of the selection stays", async () => {
    setList([thread(1), thread(2), thread(3)]);
    useUiStore.setState({ checked: [key(1), key(2)], anchor: key(2) });
    await archive([key(2)]);
    expect(useUiStore.getState().checked).toEqual([key(1)]);
    expect(useUiStore.getState().anchor).toBeNull();
    await archive([key(3)]);
    expect(useUiStore.getState().checked).toEqual([key(1)]);
  });
});

describe("unstarring in Starred", () => {
  test("takes the row out, opens the next one, and Undo brings it back", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "STARRED" }, openThread: key(1) });
    setList([thread(1, "a1", { starred: true }), thread(2, "a1", { starred: true })]);
    const done = setStarred(false);
    expect(listKeys()).toEqual([key(2)]);
    expect(useUiStore.getState().openThread).toBe(key(2));
    await done;
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: [], remove: ["STARRED"] },
    ]);

    toasts()[0].action!.run();
    await flush();
    expect(modifyCalls()[1]).toMatchObject({ add: ["STARRED"], remove: [] });
    expect(reload).toHaveBeenCalled();
  });

  test("while the command is pending, All Mail shows it unstarred and s stars it again", async () => {
    useRealReload();
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "STARRED" }, openThread: key(1) });
    const starredRows = [thread(1, "a1", { starred: true }), thread(2, "a1", { starred: true })];
    setList(starredRows);
    const release = hold();

    const unstarring = setStarred(false);
    expect(listKeys()).toEqual([key(2)]);
    // Switch to All Mail: the cache still has the star, but the change is on its way.
    useMailStore.setState({ query: { accountIds: ["a1"], labelId: "ALL" } });
    await reloadWith(starredRows);
    expect(
      useMailStore.getState().threads.map((t) => [threadKey(t.accountId, t.id), t.starred]),
    ).toEqual([
      [key(1), false],
      [key(2), true],
    ]);

    useUiStore.setState({ openThread: key(1) });
    const starring = toggleStar();
    await flush();
    expect(modifyCalls().map((c) => [c.add, c.remove])).toEqual([
      [[], ["STARRED"]],
      [["STARRED"], []],
    ]);
    release();
    await Promise.all([unstarring, starring]);
  });

  test("starring there keeps the row, and elsewhere unstarring keeps it too", async () => {
    setList([thread(1, "a1", { starred: true })]);
    useUiStore.setState({ openThread: key(1) });
    await setStarred(false);
    expect(listKeys()).toEqual([key(1)]);
    expect(useMailStore.getState().threads[0].starred).toBe(false);
  });
});

describe("opening", () => {
  test("rapid navigation lowers mailbox and inbox counts before details or commands finish", async () => {
    let releaseDetail!: () => void;
    detailGate = new Promise((resolve) => (releaseDetail = resolve));
    const releaseCommand = hold();
    useMailStore.setState({
      query: { accountIds: ["a1"], labelId: "INBOX", alsoLabelId: "CATEGORY_UPDATES" },
    });
    useLabelStore.setState({
      counts: {
        a1: { INBOX: { unread: 50, total: 100 }, ALL: { unread: 80, total: 200 } },
        a2: { INBOX: { unread: 5, total: 10 } },
      },
      categoryCounts: { a1: { INBOX: 50, CATEGORY_UPDATES: 47, CATEGORY_PERSONAL: 3 } },
      allInboxUnread: 55,
    });
    setList([1, 2, 3].map((n) => thread(n, "a1", { unread: true })));

    for (let i = 0; i < 3; i++) {
      moveSelection(1);
      expect(useLabelStore.getState().categoryCounts.a1.CATEGORY_UPDATES).toBe(46 - i);
      expect(useLabelStore.getState().allInboxUnread).toBe(54 - i);
    }
    openAndMarkRead(key(3)); // Already read: don't decrement twice.
    expect(useLabelStore.getState().categoryCounts.a1).toEqual({
      INBOX: 47,
      CATEGORY_UPDATES: 44,
      CATEGORY_PERSONAL: 3,
    });
    expect(useLabelStore.getState().counts.a1).toEqual({
      INBOX: { unread: 47, total: 100 },
      ALL: { unread: 77, total: 200 },
    });
    expect(useLabelStore.getState().counts.a2.INBOX.unread).toBe(5);
    expect(modifyCalls()).toEqual([]);
    releaseDetail();
    await vi.waitFor(() => expect(modifyCalls()).toHaveLength(3));
    expect(useLabelStore.getState().categoryCounts.a1.CATEGORY_UPDATES).toBe(44);
    releaseCommand();
    await flush();
  });

  test("opening an unread thread marks it read once", async () => {
    setList([thread(1, "a1", { unread: true }), thread(2)]);
    useUiStore.setState({ checked: [key(2)] });
    openAndMarkRead(key(1));
    openAndMarkRead(key(1));
    await flush();
    expect(useUiStore.getState().openThread).toBe(key(1));
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: [], remove: ["UNREAD"] },
    ]);
    expect(useMailStore.getState().threads[0].unread).toBe(false);
    // Quiet, and the selection is left alone.
    expect(toasts()).toEqual([]);
    expect(useUiStore.getState().checked).toEqual([key(2)]);
  });

  test.each([
    ["marking it unread", () => setRead(false, [key(1)]), { add: ["UNREAD"], remove: [] }],
    ["archiving it", () => archive([key(1)]), { add: [], remove: ["INBOX"] }],
  ])("%s while its detail is still loading cancels the automatic read", async (_, act, sent) => {
    let release!: () => void;
    detailGate = new Promise((resolve) => (release = resolve));
    setList([thread(1, "a1", { unread: true }), thread(2)]);
    openAndMarkRead(key(1));
    expect(useMailStore.getState().threads[0].unread).toBe(false);

    await act();
    release();
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.cmd === "get_thread").length).toBeGreaterThan(0),
    );
    await flush();
    await flush();

    // Only the explicit change reaches Gmail; the older automatic read never follows it.
    expect(modifyCalls()).toEqual([{ accountId: "a1", threadIds: ["t1"], ...sent }]);
  });

  test("an automatic read whose detail never got cached is dropped, and the list goes back to the cache", async () => {
    useThreadStore.setState({ waitForDetail: async () => false }); // superseded or failed every time
    setList([thread(1, "a1", { unread: true })]);
    openAndMarkRead(key(1));
    expect(useMailStore.getState().threads[0].unread).toBe(false);
    await flush();
    await flush();
    expect(modifyCalls()).toEqual([]);
    expect(reload).toHaveBeenCalled();
  });

  test("a mark-unread on another conversation leaves this one's automatic read alone", async () => {
    let release!: () => void;
    detailGate = new Promise((resolve) => (release = resolve));
    setList([thread(1, "a1", { unread: true }), thread(2)]);
    openAndMarkRead(key(1));
    await setRead(false, [key(2)]);
    release();
    await vi.waitFor(() => expect(modifyCalls()).toHaveLength(2));
    expect(modifyCalls()[1]).toEqual({
      accountId: "a1",
      threadIds: ["t1"],
      add: [],
      remove: ["UNREAD"],
    });
  });

  test("an already-read thread sends no mutation", async () => {
    setList([thread(1)]);
    openAndMarkRead(key(1));
    await flush();
    expect(modifyCalls()).toEqual([]);
  });

  const unreadDetail = (labelIds: string[]): ThreadDetail => ({
    thread: thread(1),
    messages: [{ id: "m1", threadId: "t1", labelIds } as MessageDetail],
    bodyError: null,
  });

  test("a conversation known to be unread is marked read before its row has loaded", async () => {
    useRealReload();
    setList([]);
    details[key(1)] = unreadDetail(["INBOX", "UNREAD"]);
    const release = hold();
    openAndMarkRead(key(1), 1, { unread: true });
    expect(useUiStore.getState().openThread).toBe(key(1));
    await vi.waitFor(() => expect(modifyCalls()).toHaveLength(1));
    expect(modifyCalls()[0]).toEqual({
      accountId: "a1",
      threadIds: ["t1"],
      add: [],
      remove: ["UNREAD"],
    });
    // The list arriving while the command is out shows the row read already.
    await reloadWith([thread(1, "a1", { unread: true })]);
    expect(useMailStore.getState().threads[0].unread).toBe(false);
    release();
    await flush();
    expect(toasts()).toEqual([]);
  });

  test("a conversation known to be unread but read elsewhere since sends nothing", async () => {
    setList([]);
    details[key(1)] = unreadDetail(["INBOX"]);
    openAndMarkRead(key(1), 1, { unread: true });
    await flush();
    await flush();
    expect(modifyCalls()).toEqual([]);
  });

  test("j and k stop at the ends, and start from the ends when nothing is open", () => {
    setList([thread(1), thread(2)]);
    moveSelection(-1);
    expect(useUiStore.getState().openThread).toBe(key(2));
    moveSelection(1);
    expect(useUiStore.getState().openThread).toBe(key(2));
    useUiStore.setState({ openThread: null });
    moveSelection(1);
    expect(useUiStore.getState().openThread).toBe(key(1));
  });
});

describe("with the reading pane off", () => {
  const closeConversation = () =>
    appCommands()
      .find((c) => c.id === "conversation.close")!
      .run();
  beforeEach(() => {
    useUiStore.getState().setReadingPane(false);
    setList([thread(1), thread(2), thread(3)]);
  });

  test("j and k move the highlight without opening anything", () => {
    moveSelection(1);
    expect(useUiStore.getState().cursor).toBe(key(1));
    expect(useUiStore.getState().openThread).toBeNull();
    moveSelection(1);
    expect(useUiStore.getState().cursor).toBe(key(2));
    expect(useUiStore.getState().openThread).toBeNull();
    expect(calls.filter((c) => c.cmd === "get_thread")).toEqual([]);
  });

  test("o opens the highlighted conversation", () => {
    useUiStore.getState().setCursor(key(2));
    openFocused();
    expect(useUiStore.getState().openThread).toBe(key(2));
  });

  test("actions with nothing checked act on the highlighted conversation", () => {
    useUiStore.getState().setCursor(key(2));
    expect(targets()).toEqual([key(2)]);
  });

  test("inside a conversation, j and k move to the next one", () => {
    useUiStore.setState({ openThread: key(1), cursor: null });
    moveSelection(1);
    expect(useUiStore.getState().openThread).toBe(key(2));
    expect(targets()).toEqual([key(2)]);
  });

  test("closing the conversation highlights it in the list", () => {
    useUiStore.setState({ openThread: key(2) });
    closeConversation();
    expect(useUiStore.getState().openThread).toBeNull();
    expect(useUiStore.getState().cursor).toBe(key(2));
  });

  test("archiving the highlighted conversation moves the highlight to the next one", async () => {
    useUiStore.getState().setCursor(key(2));
    await archive();
    expect(listKeys()).toEqual([key(1), key(3)]);
    expect(useUiStore.getState().cursor).toBe(key(3));
    expect(useUiStore.getState().openThread).toBeNull();
  });

  test("filtering or searching drops the highlight, and o never opens a row that left the list", () => {
    const ui = useUiStore.getState();
    for (const reset of [
      () => ui.toggleUnreadOnly(),
      () => ui.setSearch("invoice"),
      () => ui.setSearchAccount("a1"),
    ]) {
      ui.setCursor(key(2));
      reset();
      expect(useUiStore.getState().cursor).toBeNull();
    }
    ui.setCursor(key(9));
    openFocused();
    expect(useUiStore.getState().openThread).toBe(key(1));
  });

  test("with the reading pane on, the highlight is ignored", () => {
    useUiStore.getState().setReadingPane(true);
    useUiStore.getState().setCursor(key(2));
    expect(targets()).toEqual([]);
    moveSelection(1);
    expect(useUiStore.getState().openThread).toBe(key(1));
  });
});

describe("a thread removed underneath", () => {
  test("actions do nothing and don't throw; j and k keep working on what is left", async () => {
    setList([thread(1), thread(2)]);
    useUiStore.setState({ openThread: key(9), checked: [] });
    expect(targets()).toEqual([key(9)]);

    await archive();
    await trash();
    await setStarred(true);
    await toggleStar();
    await setRead(false);
    await toggleLabel("a1", "Label_1");
    await openLabelMenu({ x: 0, y: 0 });
    expect(calls).toEqual([]);
    expect(toasts()).toEqual([]);
    expect(listKeys()).toEqual([key(1), key(2)]);

    moveSelection(1);
    expect(useUiStore.getState().openThread).toBe(key(1));
  });

  test("j and k step from where the open conversation sorted when it left the list, not from the top", () => {
    setList([thread(1), thread(2), thread(4), thread(5)]);
    const gone = (n: number) =>
      useThreadStore.setState({
        details: new Map([[key(n), { thread: thread(n), messages: [], bodyError: null }]]),
      });
    gone(3);
    useUiStore.setState({ openThread: key(3) });
    moveSelection(1);
    expect(useUiStore.getState().openThread).toBe(key(4));

    gone(3);
    useUiStore.setState({ openThread: key(3) });
    moveSelection(-1);
    expect(useUiStore.getState().openThread).toBe(key(2));

    // Below the last row, k goes to the last; j has nowhere to go.
    gone(6);
    useUiStore.setState({ openThread: key(6) });
    moveSelection(1);
    expect(useUiStore.getState().openThread).toBe(key(6));
    moveSelection(-1);
    expect(useUiStore.getState().openThread).toBe(key(5));
  });

  test("a checked row that vanished is skipped, the others are still acted on", async () => {
    setList([thread(1)]);
    useUiStore.setState({ checked: [key(9), key(1)] });
    await archive();
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: [], remove: ["INBOX"] },
    ]);
  });
});

describe("labels", () => {
  const label = (id: string, name: string): LabelInfo => ({
    id,
    accountId: "a1",
    name,
    type: "user",
    messagesTotal: 0,
    messagesUnread: 0,
    threadsTotal: 0,
    threadsUnread: 0,
    colorBackground: null,
    colorText: null,
    messageListVisibility: "show",
    labelListVisibility: "labelShow",
  });
  const detail = (n: number, labelIds: string[]): ThreadDetail => ({
    thread: thread(n),
    messages: [{ id: `m${n}`, threadId: `t${n}`, labelIds } as MessageDetail],
    bodyError: null,
  });
  const cache = (...details: ThreadDetail[]) =>
    useThreadStore.setState({
      details: new Map(details.map((d) => [threadKey(d.thread.accountId, d.thread.id), d])),
    });

  beforeEach(() => {
    useLabelStore.setState({
      labels: { a1: [label("Label_1", "Work"), label("Label_2", "Home")] },
    });
  });

  test("toggling patches the row's label ids at once, sorted by name", async () => {
    setList([thread(1, "a1", { labelIds: ["Label_1"] })]);
    cache(detail(1, ["INBOX", "Label_1"]));
    const pending = toggleLabel("a1", "Label_2", [key(1)]);
    await flush();
    expect(useMailStore.getState().threads[0].labelIds).toEqual(["Label_2", "Label_1"]);
    await pending;
    await toggleLabel("a1", "Label_1", [key(1)]);
    expect(useMailStore.getState().threads[0].labelIds).toEqual(["Label_2"]);
  });

  test("toggling adds the label unless every target has it", async () => {
    setList([thread(1), thread(2)]);
    cache(detail(1, ["INBOX", "Label_1"]), detail(2, ["INBOX"]));
    useUiStore.setState({ checked: [key(1), key(2)] });
    await toggleLabel("a1", "Label_1");
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1", "t2"], add: ["Label_1"], remove: [] },
    ]);

    cache(detail(1, ["Label_1"]), detail(2, ["Label_1"]));
    await toggleLabel("a1", "Label_1", [key(1), key(2)]);
    expect(modifyCalls()[1]).toEqual({
      accountId: "a1",
      threadIds: ["t1", "t2"],
      add: [],
      remove: ["Label_1"],
    });
    // Labels don't show in the list, so the rows stay in an inbox.
    expect(listKeys()).toEqual([key(1), key(2)]);
  });

  test("removing the label of the mailbox being shown takes the row out", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "Label_1" }, openThread: key(1) });
    setList([thread(1), thread(2)]);
    cache(detail(1, ["Label_1"]));
    await toggleLabel("a1", "Label_1");
    expect(listKeys()).toEqual([key(2)]);
    expect(useUiStore.getState().openThread).toBe(key(2));
  });

  test("only the targets of that account are sent", async () => {
    setList([thread(1), thread(2, "a2")]);
    cache(detail(1, []));
    await toggleLabel("a1", "Label_1", [key(1), key(2, "a2")]);
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: ["Label_1"], remove: [] },
    ]);
  });

  test("removing a label from more conversations than the detail cache holds still removes it", async () => {
    const count = 35;
    const rows = Array.from({ length: count }, (_, i) => thread(i));
    setList(rows);
    for (const row of rows)
      details[key(Number(row.id.slice(1)))] = detail(Number(row.id.slice(1)), ["INBOX", "Label_1"]);
    useUiStore.setState({ checked: rows.map((t) => threadKey(t.accountId, t.id)) });
    await toggleLabel("a1", "Label_1");
    expect(modifyCalls()).toHaveLength(1);
    expect(modifyCalls()[0]).toMatchObject({ add: [], remove: ["Label_1"] });
    expect(modifyCalls()[0].threadIds).toHaveLength(count);
  });

  test("the picker marks a label all across a selection larger than the cache", async () => {
    const rows = Array.from({ length: 32 }, (_, i) => thread(i));
    setList(rows);
    for (let i = 0; i < 32; i++) details[key(i)] = detail(i, ["Label_1"]);
    useUiStore.setState({ checked: rows.map((t) => threadKey(t.accountId, t.id)) });
    await openLabelMenu({ x: 0, y: 0 });
    const spec = usePickerStore.getState().spec;
    expect(spec?.membership?.get("Label_1")).toBe("all");
    expect(spec?.membership?.get("Label_2")).toBe("none");
  });

  test("the chip goes at once, stays gone across a second toggle, and a refusal puts it back", async () => {
    const original = detail(1, ["INBOX", "Label_1"]);
    details[key(1)] = original;
    setList([thread(1)]);
    cache(original);
    useUiStore.setState({ openThread: key(1) });
    const labelsNow = () =>
      useThreadStore
        .getState()
        .details.get(key(1))
        ?.messages.flatMap((m) => m.labelIds);
    const release = hold();

    const removing = toggleLabel("a1", "Label_1");
    await flush();
    expect(labelsNow()).toEqual(["INBOX"]); // before the command has been applied
    // A second toggle sees the optimistic state, so it adds the label back.
    const adding = toggleLabel("a1", "Label_1");
    await flush();
    expect(modifyCalls().map((c) => [c.add, c.remove])).toEqual([
      [[], ["Label_1"]],
      [["Label_1"], []],
    ]);
    expect(labelsNow()).toEqual(["INBOX", "Label_1"]);
    release();
    await Promise.all([removing, adding]);

    // A refusal: the cached conversation is refetched from the cache the backend still has.
    rejecting.add("a1");
    const releaseRefused = hold();
    const refused = toggleLabel("a1", "Label_1");
    await flush();
    expect(labelsNow()).toEqual(["INBOX"]); // optimistic remove
    releaseRefused();
    await refused;
    await flush();
    expect(calls.filter((c) => c.cmd === "get_thread").length).toBeGreaterThan(0);
    expect(labelsNow()).toEqual(["INBOX", "Label_1"]);
  });

  test("a refresh after one label action completes keeps the chip of a second, still pending, action", async () => {
    const withLabels = (ids: string[]) => detail(1, ids);
    details[key(1)] = withLabels(["INBOX", "Label_1", "Label_2"]);
    setList([thread(1)]);
    cache(details[key(1)]);
    useUiStore.setState({ openThread: key(1) });
    const labelsNow = () =>
      useThreadStore
        .getState()
        .details.get(key(1))
        ?.messages.flatMap((m) => m.labelIds);
    const releaseSecond = hold(
      (a) => (a.remove as string[]).includes("Label_2") || (a.add as string[]).includes("Label_2"),
    );

    // Action 1 goes through; the cache now has Label_1 gone but not yet Label_2.
    await toggleLabel("a1", "Label_1");
    details[key(1)] = withLabels(["INBOX", "Label_2"]);
    const second = toggleLabel("a1", "Label_2"); // pending
    await flush();
    expect(labelsNow()).toEqual(["INBOX"]);

    // The refresh that action 1's event triggers lands now, still showing Label_2.
    useThreadStore.getState().evict("a1", ["t1"]);
    await useThreadStore.getState().load(key(1));
    expect(labelsNow()).toEqual(["INBOX"]);

    // So a second toggle of Label_2 sees it gone and sends an add.
    const third = toggleLabel("a1", "Label_2");
    await flush();
    expect(modifyCalls().map((c) => [c.add, c.remove])).toEqual([
      [[], ["Label_1"]],
      [[], ["Label_2"]],
      [["Label_2"], []],
    ]);
    releaseSecond();
    await Promise.all([second, third]);
  });

  test("tri_state membership: the picker opens with all, some or none per label", async () => {
    setList([thread(1), thread(2)]);
    cache(detail(1, ["Label_1"]), detail(2, ["Label_1", "Label_2"]));
    useUiStore.setState({ checked: [key(1), key(2)] });
    await openLabelMenu({ x: 4, y: 8 });

    expect(showContextMenu).not.toHaveBeenCalled();
    const spec = usePickerStore.getState().spec;
    expect(spec).toMatchObject({ mode: "label", accountId: "a1", keys: [key(1), key(2)] });
    expect(spec?.at).toEqual({ x: 4, y: 8 });
    expect([...(spec?.membership ?? [])]).toEqual([
      ["Label_2", "some"],
      ["Label_1", "all"],
    ]);
  });

  test("applyLabel adds or removes as told, whatever the targets have", async () => {
    setList([thread(1), thread(2)]);
    cache(detail(1, ["Label_1"]), detail(2, []));
    await applyLabel("a1", "Label_1", true, [key(1), key(2)]);
    await applyLabel("a1", "Label_1", false, [key(1), key(2)]);
    expect(modifyCalls().map((c) => [c.add, c.remove])).toEqual([
      [["Label_1"], []],
      [[], ["Label_1"]],
    ]);
  });

  test("an account without labels still opens the picker, so one can be created", async () => {
    useLabelStore.setState({ labels: { a1: [] } });
    setList([thread(1)]);
    useUiStore.setState({ openThread: key(1) });
    await openLabelMenu({ x: 0, y: 0 });
    expect(usePickerStore.getState().spec?.mode).toBe("label");
    expect(toasts()).toEqual([]);
  });

  test("mixed_accounts_toast: a selection spanning accounts opens neither menu", async () => {
    setList([thread(1), thread(2, "a2")]);
    useUiStore.setState({ checked: [key(1), key(2, "a2")] });
    await openLabelMenu({ x: 0, y: 0 });
    expect(usePickerStore.getState().spec).toBeNull();
    expect(toasts().map((t) => t.title)).toEqual([
      "Select conversations from one account to label them",
    ]);
    openMoveMenu({ x: 0, y: 0 });
    expect(usePickerStore.getState().spec).toBeNull();
    expect(toasts()).toHaveLength(2);
  });
});

describe("move", () => {
  const label = (id: string, name: string): LabelInfo => ({
    id,
    accountId: "a1",
    name,
    type: "user",
    messagesTotal: 0,
    messagesUnread: 0,
    threadsTotal: 0,
    threadsUnread: 0,
    colorBackground: null,
    colorText: null,
    messageListVisibility: "show",
    labelListVisibility: "labelShow",
  });
  const detail = (n: number, labelIds: string[]): ThreadDetail => ({
    thread: thread(n),
    messages: [{ id: `m${n}`, threadId: `t${n}`, labelIds } as MessageDetail],
    bodyError: null,
  });
  const cache = (...ds: ThreadDetail[]) =>
    useThreadStore.setState({
      details: new Map(ds.map((d) => [threadKey(d.thread.accountId, d.thread.id), d])),
    });
  const undo = () => last(toasts()).action?.run();

  beforeEach(() => {
    useLabelStore.setState({
      labels: { a1: [label("Label_1", "Work"), label("Label_2", "Clients/Acme")] },
    });
  });

  test("moveTo_from_inbox_removes_inbox, takes the rows out and Undo puts it back", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "INBOX" }, openThread: key(1) });
    setList([thread(1), thread(2)]);
    cache(detail(1, ["INBOX"]));
    const done = moveTo("a1", [key(1)], "Label_2");
    await flush();
    expect(listKeys()).toEqual([key(2)]);
    await done;
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: ["Label_2"], remove: ["INBOX"] },
    ]);
    expect(last(toasts()).title).toBe('Moved to "Clients/Acme"');

    undo();
    await flush();
    expect(modifyCalls()[1]).toEqual({
      accountId: "a1",
      threadIds: ["t1"],
      add: ["INBOX"],
      remove: ["Label_2"],
    });
    expect(reload).toHaveBeenCalled();
  });

  test("a category inbox counts as the Inbox", async () => {
    useUiStore.setState({
      mailbox: { accountId: "a1", labelId: "INBOX", category: "CATEGORY_SOCIAL" },
    });
    setList([thread(1)]);
    await moveTo("a1", [key(1)], "Label_1");
    expect(modifyCalls()[0]).toMatchObject({ add: ["Label_1"], remove: ["INBOX"] });
    expect(listKeys()).toEqual([]);
  });

  test("moveTo_from_label_removes_that_label, including a move to Inbox", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "Label_1" } });
    setList([
      thread(1, "a1", { labelIds: ["Label_1"] }),
      thread(2, "a1", { labelIds: ["Label_1"] }),
    ]);
    cache(detail(1, ["Label_1"]), detail(2, ["Label_1"]));
    await moveTo("a1", [key(1)], "Label_2");
    expect(modifyCalls()[0]).toEqual({
      accountId: "a1",
      threadIds: ["t1"],
      add: ["Label_2"],
      remove: ["Label_1"],
    });
    expect(listKeys()).toEqual([key(2)]);

    await moveTo("a1", [key(2)], "INBOX");
    expect(modifyCalls()[1]).toMatchObject({ add: ["INBOX"], remove: ["Label_1"] });
    expect(last(toasts()).title).toBe('Moved to "Inbox"');
  });

  test("moveTo_from_all_mail_removes_inbox_only; the rows stay and Undo restores only what each had", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "ALL" } });
    setList([thread(1), thread(2, "a1", { labelIds: ["Label_2"] })]);
    cache(detail(1, ["INBOX"]), detail(2, ["Label_2"]));
    await moveTo("a1", [key(1), key(2)], "Label_2");
    expect(modifyCalls()).toEqual([
      { accountId: "a1", threadIds: ["t1", "t2"], add: ["Label_2"], remove: ["INBOX"] },
    ]);
    expect(listKeys()).toEqual([key(1), key(2)]);
    expect(useMailStore.getState().threads.map((t) => t.labelIds)).toEqual([
      ["Label_2"],
      ["Label_2"],
    ]);

    undo();
    await flush();
    // t1 had INBOX and not the label; t2 had the label and no INBOX, so it is left alone.
    expect(modifyCalls().slice(1)).toEqual([
      { accountId: "a1", threadIds: ["t1"], add: ["INBOX"], remove: ["Label_2"] },
    ]);
    expect(useMailStore.getState().threads.map((t) => t.labelIds)).toEqual([[], ["Label_2"]]);
  });

  test("search results count as elsewhere, and moving to Inbox from there removes nothing", async () => {
    useMailStore.setState({ query: { accountIds: ["a1"], labelId: "ALL", search: "invoice" } });
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "Label_1" } });
    setList([thread(1)]);
    cache(detail(1, ["Label_1"]));
    await moveTo("a1", [key(1)], "INBOX");
    expect(modifyCalls()[0]).toMatchObject({ add: ["INBOX"], remove: [] });
    expect(listKeys()).toEqual([key(1)]);
  });

  test("moving to Trash trashes", async () => {
    setList([thread(1)]);
    await moveTo("a1", [key(1)], "TRASH");
    expect(calls.filter((c) => c.cmd === "trash_threads")).toHaveLength(1);
  });

  test("in Spam and Trash, Move to points at Not spam and Move to Inbox", () => {
    setList([thread(1)]);
    for (const labelId of ["SPAM", "TRASH"]) {
      useUiStore.setState({ mailbox: { accountId: "a1", labelId }, openThread: key(1) });
      openMoveMenu({ x: 0, y: 0 });
      expect(usePickerStore.getState().spec).toBeNull();
    }
    expect(
      toasts()
        .map((t) => t.description)
        .sort(),
    ).toEqual(["Use Move to Inbox.", "Use Not spam to move it to the inbox."]);
  });

  test("Move to opens the picker in move mode for the targets", () => {
    setList([thread(1)]);
    useUiStore.setState({ openThread: key(1) });
    openMoveMenu({ x: 1, y: 2 });
    expect(usePickerStore.getState().spec).toMatchObject({
      mode: "move",
      accountId: "a1",
      keys: [key(1)],
      at: { x: 1, y: 2 },
    });
  });
});

test("search actions use the search results, rather than the mailbox underneath them", async () => {
  // Searching while the Inbox is underneath must not make archive discard a search hit.
  useMailStore.setState({ query: { accountIds: ["a1"], labelId: "ALL", search: "invoice" } });
  useUiStore.getState().setMailbox({ accountId: "a1", labelId: "INBOX" });
  setList([thread(1)]);
  await archive([key(1)]);
  expect(listKeys()).toEqual([key(1)]);
  // The same is true for unstar in a search launched from Starred.
  useUiStore.getState().setMailbox({ accountId: "a1", labelId: "STARRED" });
  setList([thread(1, "a1", { starred: true })]);
  await setStarred(false, [key(1)]);
  expect(listKeys()).toEqual([key(1)]);
  // And Trash underneath doesn't prevent trashing a hit from another folder.
  useUiStore.getState().setMailbox({ accountId: "a1", labelId: "TRASH" });
  await trash([key(1)]);
  expect(listKeys()).toEqual([]);
  expect(calls.some((c) => c.cmd === "trash_threads")).toBe(true);
});

describe("moveToCategory", () => {
  const OTHERS_THAN = (c: string) =>
    [
      "CATEGORY_PERSONAL",
      "CATEGORY_SOCIAL",
      "CATEGORY_PROMOTIONS",
      "CATEGORY_UPDATES",
      "CATEGORY_FORUMS",
    ].filter((id) => id !== c);
  const undo = () => last(toasts()).action?.run();

  test("from the Primary tab: leaves it, and Undo restores each conversation's own categories", async () => {
    useUiStore.setState({
      mailbox: { accountId: "a1", labelId: "INBOX", category: "CATEGORY_PERSONAL" },
    });
    setList([
      thread(1, "a1", { systemLabelIds: ["CATEGORY_PERSONAL", "INBOX"] }),
      thread(2, "a1", { systemLabelIds: ["INBOX"] }),
      thread(3, "a1", { systemLabelIds: ["CATEGORY_PERSONAL", "INBOX"] }),
    ]);
    await moveToCategory("a1", [key(1), key(2)], "CATEGORY_UPDATES");
    expect(modifyCalls()).toEqual([
      {
        accountId: "a1",
        threadIds: ["t1", "t2"],
        add: ["CATEGORY_UPDATES", "INBOX"],
        remove: OTHERS_THAN("CATEGORY_UPDATES"),
      },
    ]);
    expect(listKeys()).toEqual([key(3)]);
    expect(last(toasts())).toMatchObject({
      title: 'Moved to "Updates"',
      description: "2 conversations",
    });

    undo();
    await flush();
    expect(modifyCalls().slice(1)).toEqual([
      {
        accountId: "a1",
        threadIds: ["t1"],
        add: ["CATEGORY_PERSONAL"],
        remove: ["CATEGORY_UPDATES"],
      },
      { accountId: "a1", threadIds: ["t2"], add: [], remove: ["CATEGORY_UPDATES"] },
    ]);
  });

  test("an archived conversation comes back to the inbox, and Undo archives it again", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "ALL" } });
    setList([thread(1, "a1", { systemLabelIds: ["CATEGORY_SOCIAL"] })]);
    await moveToCategory("a1", [key(1)], "CATEGORY_FORUMS");
    expect(listKeys()).toEqual([key(1)]);
    expect(useMailStore.getState().threads[0].systemLabelIds).toEqual(["CATEGORY_FORUMS", "INBOX"]);
    undo();
    await flush();
    expect(modifyCalls()[1]).toEqual({
      accountId: "a1",
      threadIds: ["t1"],
      add: ["CATEGORY_SOCIAL"],
      remove: ["CATEGORY_FORUMS", "INBOX"],
    });
    expect(useMailStore.getState().threads[0].systemLabelIds).toEqual(["CATEGORY_SOCIAL"]);
  });

  test("moves the sender's other inbox mail too, and Undo takes back the saved rules", async () => {
    useUiStore.setState({
      mailbox: { accountId: "a1", labelId: "INBOX", category: "CATEGORY_PROMOTIONS" },
    });
    setList([thread(1, "a1", { systemLabelIds: ["CATEGORY_PROMOTIONS", "INBOX"] })]);
    const saved = { created: ["filter_1"], replaced: [] };
    await moveToCategory("a1", [key(1)], "CATEGORY_UPDATES", {
      extra: [{ threadId: "t9", categories: ["CATEGORY_SOCIAL"] }],
      rules: Promise.resolve(saved),
      note: "Future mail from a@x.com goes there too",
    });
    expect(modifyCalls()[0]).toMatchObject({ threadIds: ["t1", "t9"] });
    expect(last(toasts()).description).toBe(
      "2 conversations · Future mail from a@x.com goes there too",
    );

    undo();
    await flush();
    await flush();
    expect(modifyCalls().slice(1)).toEqual([
      {
        accountId: "a1",
        threadIds: ["t1"],
        add: ["CATEGORY_PROMOTIONS"],
        remove: ["CATEGORY_UPDATES"],
      },
      {
        accountId: "a1",
        threadIds: ["t9"],
        add: ["CATEGORY_SOCIAL"],
        remove: ["CATEGORY_UPDATES"],
      },
    ]);
    expect(calls.filter((c) => c.cmd === "undo_sender_rules").map((c) => c.args)).toEqual([
      { accountId: "a1", saved },
    ]);
  });

  test("Undo after a rule that couldn't be saved only moves the mail back", async () => {
    useUiStore.setState({ mailbox: { accountId: "a1", labelId: "ALL" } });
    setList([thread(1, "a1", { systemLabelIds: ["INBOX"] })]);
    await moveToCategory("a1", [key(1)], "CATEGORY_SOCIAL", { rules: Promise.resolve(null) });
    undo();
    await flush();
    await flush();
    expect(modifyCalls()).toHaveLength(2);
    expect(calls.some((c) => c.cmd === "undo_sender_rules")).toBe(false);
  });

  test("leaves other accounts' rows alone", async () => {
    setList([thread(1, "a1"), thread(2, "a2")]);
    await moveToCategory("a1", [key(1), key(2, "a2")], "CATEGORY_SOCIAL");
    expect(modifyCalls().map((c) => c.threadIds)).toEqual([["t1"]]);
  });
});

describe("find similar", () => {
  const account = (id: string, email: string) => ({
    id,
    email,
    displayName: null,
    clientId: "c",
    synced: true,
    color: 1,
  });
  beforeEach(() =>
    useAccountStore.setState({
      accounts: [account("a1", "me@x.com"), account("a2", "two@x.com")],
    }),
  );

  test("searches the sender's account for who wrote to you, not your own reply", async () => {
    useUiStore.getState().setOpenThread(key(1));
    setList([thread(1, "a1", { fromAddress: "me@x.com" })]);
    details[key(1)] = {
      thread: thread(1),
      messages: [
        { id: "m1", threadId: "t1", labelIds: ["INBOX"], fromAddress: "them@y.com" },
        { id: "m2", threadId: "t1", labelIds: ["SENT"], fromAddress: "me@x.com" },
      ] as MessageDetail[],
      bodyError: null,
    };
    await findSimilar("sender");
    const ui = useUiStore.getState();
    expect(ui.searchText).toBe("from:them@y.com");
    expect(ui.searchAccountId).toBe("a1");
  });

  test("searches the subject as a phrase, without Re:", async () => {
    setList([thread(2, "a2", { subject: "Re: Lunch Friday" })]);
    await findSimilar("subject", key(2, "a2"));
    expect(useUiStore.getState().searchText).toBe('subject:"Lunch Friday"');
    expect(useUiStore.getState().searchAccountId).toBe("a2");
  });

  test("Mark all as read covers every account the search covers", async () => {
    useUiStore.getState().setSearch("from:them@y.com", null);
    await markSearchResultsRead();
    expect(calls.filter((c) => c.cmd === "mark_search_read").map((c) => c.args)).toEqual([
      { accountIds: ["a1", "a2"], query: "from:them@y.com" },
    ]);
    useUiStore.getState().setSearch("from:them@y.com", "a2");
    await markSearchResultsRead();
    expect(last(calls).args).toEqual({ accountIds: ["a2"], query: "from:them@y.com" });
  });
});
