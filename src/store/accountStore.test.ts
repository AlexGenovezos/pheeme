import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AccountInfo } from "../lib/tauri";
import { useAccountStore } from "./accountStore";
import { __resetUiStoreForTests, useUiStore } from "./uiStore";

const account = (id: string, synced: boolean): AccountInfo => ({
  id,
  email: `${id}@example.com`,
  displayName: null,
  clientId: "c.apps.googleusercontent.com",
  synced,
  color: 1,
});

beforeEach(() =>
  useAccountStore.setState({
    accounts: [account("a", false), account("b", false)],
    loaded: true,
    error: null,
    syncErrors: {},
    slowSync: {},
    offline: false,
  }),
);

test("markSynced flips one account and leaves the rest", () => {
  const before = useAccountStore.getState().accounts;
  useAccountStore.getState().markSynced("b");
  const after = useAccountStore.getState().accounts;
  expect(after.map((a) => [a.id, a.synced])).toEqual([
    ["a", false],
    ["b", true],
  ]);
  expect(after[0]).toBe(before[0]);
  // Already synced, or unknown: nothing changes.
  useAccountStore.getState().markSynced("b");
  useAccountStore.getState().markSynced("zzz");
  expect(useAccountStore.getState().accounts).toBe(after);
});

test("sync:completed marks that account synced", async () => {
  mockIPC(() => undefined, { shouldMockEvents: true });
  const stop = await useAccountStore.getState().subscribe();
  await emit("sync:completed", { accountId: "a" });
  await vi.waitFor(() =>
    expect(useAccountStore.getState().accounts.find((a) => a.id === "a")?.synced).toBe(true),
  );
  expect(useAccountStore.getState().accounts.find((a) => a.id === "b")?.synced).toBe(false);
  stop();
});

test("sync:error records the failure per account until that account completes a sync", async () => {
  mockIPC(() => undefined, { shouldMockEvents: true });
  const stop = await useAccountStore.getState().subscribe();
  await emit("sync:error", { accountId: "a", code: "network", message: "Gmail didn't answer" });
  await emit("sync:error", { accountId: "b", code: "auth", message: "Sign in again" });
  await vi.waitFor(() =>
    expect(useAccountStore.getState().syncErrors).toEqual({
      a: { code: "network", message: "Gmail didn't answer" },
      b: { code: "auth", message: "Sign in again" },
    }),
  );
  await emit("sync:completed", { accountId: "a" });
  await vi.waitFor(() =>
    expect(useAccountStore.getState().syncErrors).toEqual({
      b: { code: "auth", message: "Sign in again" },
    }),
  );
  stop();
});

test("offline, network failures give way to one offline state; other failures still show", async () => {
  mockIPC(() => undefined, { shouldMockEvents: true });
  const stop = await useAccountStore.getState().subscribe();
  await emit("sync:error", { accountId: "a", code: "network", message: "Gmail didn't answer" });
  await emit("sync:error", { accountId: "b", code: "auth", message: "Sign in again" });
  await vi.waitFor(() =>
    expect(Object.keys(useAccountStore.getState().syncErrors)).toHaveLength(2),
  );

  await emit("network:status", { online: false });
  await vi.waitFor(() => expect(useAccountStore.getState().offline).toBe(true));
  expect(useAccountStore.getState().syncErrors).toEqual({
    b: { code: "auth", message: "Sign in again" },
  });
  await emit("sync:error", { accountId: "a", code: "network", message: "Gmail didn't answer" });
  await emit("network:status", { online: true });
  await vi.waitFor(() => expect(useAccountStore.getState().offline).toBe(false));
  expect(useAccountStore.getState().syncErrors).toEqual({
    b: { code: "auth", message: "Sign in again" },
  });
  stop();
});

test("subscribing picks up an app that went offline before the window listened", async () => {
  mockIPC((cmd) => (cmd === "network_online" ? false : undefined), { shouldMockEvents: true });
  const stop = await useAccountStore.getState().subscribe();
  expect(useAccountStore.getState().offline).toBe(true);
  stop();
});

const MINUTE = 60_000;
const quotaMinute = (refused: number, units: number) => ({
  startMs: 0,
  units: { newMail: units, olderMail: 0, yourChanges: 0, youAsked: 0, assistants: 0 },
  refused,
});
// Refused at 10 units after a minute of 10: this Pheeme was far under 250, so something else spent it.
const contendedUsage = {
  limitPerMinute: 250,
  minutes: [quotaMinute(0, 10), quotaMinute(3, 10)],
};
const aloneUsage = { limitPerMinute: 250, minutes: [quotaMinute(0, 200), quotaMinute(3, 100)] };

describe("sync:rate_limited", () => {
  afterEach(() => vi.useRealTimers());

  const setup = async (usage: unknown) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const asked = vi.fn();
    mockIPC(
      (cmd, args) => {
        if (cmd !== "gmail_quota_usage") return undefined;
        asked(args);
        return usage;
      },
      { shouldMockEvents: true },
    );
    const stop = await useAccountStore.getState().subscribe();
    return { stop, asked };
  };

  test("marks the account slow, contended only when the numbers show another device", async () => {
    const { stop } = await setup(contendedUsage);
    await emit("sync:rate_limited", { accountId: "a", retryInMs: 1000 });
    await vi.waitFor(() => expect(useAccountStore.getState().slowSync.a?.contended).toBe(true));
    stop();
  });

  test("stays plain when this Pheeme could have hit the limit alone", async () => {
    const { stop, asked } = await setup(aloneUsage);
    await emit("sync:rate_limited", { accountId: "a", retryInMs: null });
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
    expect(useAccountStore.getState().slowSync.a?.contended).toBe(false);
    stop();
  });

  test("clears 3 minutes after the last event, each event restarting the wait", async () => {
    const { stop } = await setup(aloneUsage);
    await emit("sync:rate_limited", { accountId: "a", retryInMs: null });
    await vi.waitFor(() => expect(useAccountStore.getState().slowSync).toHaveProperty("a"));
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await emit("sync:rate_limited", { accountId: "a", retryInMs: null });
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(useAccountStore.getState().slowSync).toHaveProperty("a");
    await vi.advanceTimersByTimeAsync(MINUTE + 1);
    expect(useAccountStore.getState().slowSync).toEqual({});
    stop();
  });

  test("removing an account forgets its slowdown and failure; signing in again forgets the failure", async () => {
    const { stop, asked } = await setup(aloneUsage);
    await emit("sync:rate_limited", { accountId: "a", retryInMs: null });
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
    useAccountStore.setState({
      syncErrors: { a: { code: "auth", message: "Sign in again" } },
      reconnecting: "a",
    });
    await useAccountStore.getState().remove("a");
    expect(useAccountStore.getState()).toMatchObject({
      slowSync: {},
      syncErrors: {},
      reconnecting: null,
    });
    // Added back within the hold: a new refusal starts over, asking for the usage again.
    useAccountStore.getState().upsert(account("a", true));
    await emit("sync:rate_limited", { accountId: "a", retryInMs: null });
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2));

    useAccountStore.setState({ syncErrors: { b: { code: "auth", message: "Sign in again" } } });
    useAccountStore.getState().upsert(account("b", true));
    expect(useAccountStore.getState().syncErrors).toEqual({});
    stop();
  });

  test("asks for the usage at most once a minute per account", async () => {
    const { stop, asked } = await setup(aloneUsage);
    for (let i = 0; i < 5; i++)
      await emit("sync:rate_limited", { accountId: "a", retryInMs: null });
    await emit("sync:rate_limited", { accountId: "b", retryInMs: null });
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(MINUTE + 1);
    await emit("sync:rate_limited", { accountId: "a", retryInMs: null });
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(3));
    stop();
  });
});

describe("removing an account reconciles navigation", () => {
  beforeEach(() => {
    localStorage.clear();
    __resetUiStoreForTests();
    mockIPC(() => undefined);
  });

  const browseAccountA = () => {
    useUiStore
      .getState()
      .setMailbox({ accountId: "a", labelId: "INBOX", category: "CATEGORY_SOCIAL" });
    useUiStore.getState().toggleAccountCollapsed("a");
    useUiStore.getState().toggleAccountCollapsed("b");
    useUiStore.setState({ openThread: "a:t1", checked: ["a:t1", "b:t2", "a:t3"], anchor: "a:t3" });
  };

  test("with two or more accounts left it goes to All Inboxes and forgets the removed account", async () => {
    useAccountStore.setState({
      accounts: [account("a", true), account("b", true), account("c", true)],
    });
    browseAccountA();
    expect(useUiStore.getState().activeAccountId).toBe("a");

    await useAccountStore.getState().remove("a");

    const ui = useUiStore.getState();
    expect(ui.mailbox).toEqual({ accountId: null, labelId: "INBOX" });
    expect(ui.openThread).toBeNull();
    expect(ui.checked).toEqual([]);
    expect(ui.activeAccountId).toBeNull();
    expect(ui.collapsedAccounts).toEqual(["b"]);
    expect(JSON.parse(localStorage.getItem("pheeme.layout")!)).toMatchObject({
      activeAccountId: null,
      collapsedAccounts: ["b"],
    });
  });

  test("with one account left it goes to that account's Primary", async () => {
    browseAccountA();
    await useAccountStore.getState().remove("a");
    expect(useUiStore.getState().mailbox).toEqual({
      accountId: "b",
      labelId: "INBOX",
      category: "CATEGORY_PERSONAL",
    });
  });

  test("browsing another account, only the removed account's open and checked conversations go", async () => {
    useAccountStore.setState({
      accounts: [account("a", true), account("b", true), account("c", true)],
    });
    useUiStore.getState().setMailbox({ accountId: null, labelId: "INBOX" });
    useUiStore.setState({
      openThread: "a:t1",
      checked: ["a:t1", "b:t2"],
      anchor: "a:t1",
      activeAccountId: "b",
    });

    await useAccountStore.getState().remove("a");

    const ui = useUiStore.getState();
    expect(ui.mailbox).toEqual({ accountId: null, labelId: "INBOX" });
    expect(ui.openThread).toBeNull();
    expect(ui.checked).toEqual(["b:t2"]);
    expect(ui.anchor).toBeNull();
    expect(ui.activeAccountId).toBe("b");

    useUiStore.setState({ openThread: "b:t2" });
    await useAccountStore.getState().remove("c");
    expect(useUiStore.getState().openThread).toBe("b:t2");
    expect(useUiStore.getState().checked).toEqual(["b:t2"]);
  });

  test("a failed removal leaves navigation alone", async () => {
    mockIPC(() => {
      throw { code: "keychain_unavailable", message: "No system keychain is available." };
    });
    browseAccountA();
    await expect(useAccountStore.getState().remove("a")).rejects.toBeDefined();
    expect(useUiStore.getState().mailbox.accountId).toBe("a");
    expect(useUiStore.getState().openThread).toBe("a:t1");
  });
});

describe("colour and order", () => {
  test("setColor shows the colour at once and saves it", async () => {
    const calls: unknown[] = [];
    mockIPC((cmd, args) => {
      calls.push([cmd, args]);
    });
    await useAccountStore.getState().setColor("b", 9);
    expect(useAccountStore.getState().accounts.map((a) => a.color)).toEqual([1, 9]);
    expect(calls).toEqual([["set_account_color", { accountId: "b", color: 9 }]]);
  });

  test("a colour Pheeme couldn't save goes back", async () => {
    mockIPC(() => {
      throw { code: "internal", message: "No" };
    });
    await expect(useAccountStore.getState().setColor("a", 4)).rejects.toMatchObject({
      code: "internal",
    });
    expect(useAccountStore.getState().accounts[0].color).toBe(1);
  });

  test("reorder shows the order at once and saves it; an order Pheeme couldn't save goes back", async () => {
    const calls: unknown[] = [];
    mockIPC((cmd, args) => {
      calls.push([cmd, args]);
    });
    await useAccountStore.getState().reorder(["b", "a"]);
    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual(["b", "a"]);
    expect(calls).toEqual([["reorder_accounts", { accountIds: ["b", "a"] }]]);
    // The same order again: nothing to save.
    await useAccountStore.getState().reorder(["b", "a"]);
    expect(calls).toHaveLength(1);

    mockIPC(() => {
      throw { code: "internal", message: "No" };
    });
    await expect(useAccountStore.getState().reorder(["a", "b"])).rejects.toBeTruthy();
    expect(useAccountStore.getState().accounts.map((a) => a.id)).toEqual(["b", "a"]);
  });

  test("two quick changes that both fail go back to what was saved, not to the first of them", async () => {
    const replies: Array<(saved: boolean) => void> = [];
    mockIPC(
      () =>
        new Promise<void>((resolve, reject) =>
          replies.push((saved) =>
            saved ? resolve() : reject({ code: "internal", message: "No" }),
          ),
        ),
    );
    const { setColor, reorder } = useAccountStore.getState();
    const answer = async (...saved: boolean[]) => {
      for (const ok of saved) {
        await vi.waitFor(() => expect(replies).not.toHaveLength(0));
        replies.shift()!(ok);
      }
    };
    const color = () => useAccountStore.getState().accounts[0].color;
    const order = () => useAccountStore.getState().accounts.map((a) => a.id);

    let changes = [setColor("a", 4), setColor("a", 5)];
    await Promise.all([answer(false, false), Promise.allSettled(changes)]);
    expect(color()).toBe(1);
    // The first was saved: back to that one.
    changes = [setColor("a", 4), setColor("a", 5)];
    await Promise.all([answer(true, false), Promise.allSettled(changes)]);
    expect(color()).toBe(4);
    // The first failed, but the last, to the same colour, was saved.
    changes = [setColor("a", 7), setColor("a", 8), setColor("a", 7)];
    await Promise.all([answer(false, true, true), Promise.allSettled(changes)]);
    expect(color()).toBe(7);

    useAccountStore.getState().upsert({ ...useAccountStore.getState().accounts[0], id: "c" });
    changes = [reorder(["b", "a", "c"]), reorder(["b", "c", "a"])];
    await Promise.all([answer(false, false), Promise.allSettled(changes)]);
    expect(order()).toEqual(["a", "b", "c"]);
  });

  test("an order that fails to save goes back without losing a change made meanwhile", async () => {
    let fail!: (e: unknown) => void;
    mockIPC((cmd) => {
      if (cmd === "reorder_accounts") return new Promise((_, reject) => (fail = reject));
    });
    const reordering = useAccountStore.getState().reorder(["b", "a"]);
    useAccountStore.getState().markSynced("a");
    fail({ code: "internal", message: "No" });
    await expect(reordering).rejects.toBeTruthy();
    const accounts = useAccountStore.getState().accounts;
    expect(accounts.map((a) => [a.id, a.synced])).toEqual([
      ["a", true],
      ["b", false],
    ]);
  });
});
