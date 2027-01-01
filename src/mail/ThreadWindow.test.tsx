import { emit, TauriEvent } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { __resetComposeStoreForTests } from "../compose/composeStore";
import { emptyDraft } from "../compose/draft";
import { KEYBINDINGS_KEY } from "../keyboard/bindings";
import { registry } from "../keyboard/registry";
import { usePickerStore } from "../labels/pickerStore";
import { useRevealStore } from "../labels/reveal";
import { type AccountInfo, listen, SEND_RELEASED_EVENT, type ThreadDetail } from "../lib/tauri";
import * as runtime from "../preview/runtime";
import { useAccountStore } from "../store/accountStore";
import { __resetInboxTabsForTests, useInboxTabs } from "../store/inboxTabsStore";
import { __resetLabelStoreForTests } from "../store/labelStore";
import { __resetMailStoreForTests, useMailStore } from "../store/mailStore";
import { __resetThreadStoreForTests } from "../store/threadStore";
import { __resetUiStoreForTests, LAYOUT_KEY, useUiStore } from "../store/uiStore";
import { THEME_MODE_KEY, useThemeStore } from "../theme/theme";
import { isThreadWindow, parseThreadWindow } from "./window";
import { ThreadWindow } from "./ThreadWindow";

const ACCOUNT: AccountInfo = {
  id: "acc-1",
  email: "me@example.com",
  displayName: "Me",
  clientId: "client-1",
  synced: true,
  color: 1,
};

const SECOND_ACCOUNT: AccountInfo = {
  id: "acc-2",
  email: "work@example.com",
  displayName: "Work",
  clientId: "client-1",
  synced: true,
  color: 2,
};

function makeDetail(over: Partial<ThreadDetail["thread"]> = {}): ThreadDetail {
  const thread: ThreadDetail["thread"] = {
    id: "t-1",
    accountId: "acc-1",
    subject: "Quarterly roadmap",
    snippet: "See attached",
    fromName: "Alex",
    fromAddress: "alex@example.com",
    date: Date.now(),
    unread: false,
    starred: false,
    hasAttachment: false,
    messageCount: 1,
    labelIds: [],
    systemLabelIds: ["INBOX"],
    ...over,
  };
  return {
    thread,
    messages: [
      {
        id: "m-1",
        threadId: thread.id,
        fromName: thread.fromName,
        fromAddress: thread.fromAddress,
        to: [{ name: "Me", address: "me@example.com" }],
        cc: [],
        subject: thread.subject,
        snippet: thread.snippet,
        date: thread.date,
        bodyHtml: "<p>Hello from the roadmap</p>",
        hasRemoteContent: false,
        declaresDarkMode: false,
        bodyText: "Hello from the roadmap",
        bodyAvailable: true,
        unread: thread.unread,
        starred: thread.starred,
        labelIds: [...thread.systemLabelIds, ...thread.labelIds],
        hasAttachment: false,
        attachments: [],
        unsubscribe: "none",
      },
    ],
    bodyError: null,
  };
}

describe("parseThreadWindow", () => {
  test("parses account and thread params only when window=thread", () => {
    expect(parseThreadWindow("")).toBeNull();
    expect(parseThreadWindow("?window=other&account=a1&thread=t1")).toBeNull();
    expect(parseThreadWindow("?window=thread&account=a1")).toBeNull();
    expect(parseThreadWindow("?window=thread&account=a%2F1&thread=t%262")).toEqual({
      accountId: "a/1",
      threadId: "t&2",
    });
    expect(isThreadWindow("?window=thread&account=a1&thread=t1")).toBe(true);
    expect(isThreadWindow("")).toBe(false);
  });
});

describe("ThreadWindow", () => {
  const originalSearch = window.location.search;

  beforeEach(() => {
    localStorage.clear();
    __resetComposeStoreForTests();
    __resetUiStoreForTests();
    __resetMailStoreForTests();
    __resetThreadStoreForTests();
    __resetLabelStoreForTests();
    __resetInboxTabsForTests();
    useRevealStore.setState({ pending: 0 });
    usePickerStore.getState().close();
    useAccountStore.setState({ accounts: [], loaded: false, error: null });
    window.history.replaceState(null, "", "/?window=thread&account=acc-1&thread=t-1");
  });

  afterEach(() => {
    usePickerStore.getState().close();
    registry.clear();
    window.history.replaceState(null, "", originalSearch || "/");
  });

  test.each(["queued", "read failed"])(
    "close waits for the draft card send (%s)",
    async (outcome) => {
      vi.spyOn(runtime, "isTauri").mockReturnValue(true);
      mockWindows("thread-1");
      const events: string[] = [];
      let read: () => void;
      let queue: () => void;
      mockIPC(
        (cmd) => {
          if (cmd === "list_accounts") return [ACCOUNT];
          if (cmd === "list_labels") return [];
          if (cmd === "signature_settings") return { signatures: {}, defaults: {} };
          if (cmd === "get_thread") return makeDetail({ systemLabelIds: ["DRAFT"] });
          if (cmd === "open_draft") {
            events.push("read");
            return new Promise((resolve, reject) => {
              read = () => {
                if (outcome === "read failed")
                  reject({ code: "offline", message: "No connection." });
                else resolve({ ...emptyDraft(), to: [{ address: ACCOUNT.email }], draftId: "d" });
              };
            });
          }
          if (cmd === "send_email") {
            events.push("send");
            return new Promise((resolve) => {
              queue = () => resolve({ opId: "op1", sendAt: Date.now() + 5000 });
            });
          }
          if (cmd === "plugin:window|destroy") events.push("destroy");
        },
        { shouldMockEvents: true },
      );
      const stop = await listen(SEND_RELEASED_EVENT, ({ payload }) => events.push(...payload));
      render(<ThreadWindow target={{ accountId: "acc-1", threadId: "t-1" }} />);
      fireEvent.click(await screen.findByRole("button", { name: "Send" }));
      await act(() => emit(TauriEvent.WINDOW_CLOSE_REQUESTED));
      expect(events).toEqual(["read"]);
      await act(async () => read());
      if (outcome === "read failed") {
        expect(events).toEqual(["read"]);
        expect(screen.getByText("No connection.")).toBeInTheDocument();
        await act(() => emit(TauriEvent.WINDOW_CLOSE_REQUESTED));
        expect(events).toEqual(["read", "destroy"]);
        stop();
        return;
      }
      await act(() => emit(TauriEvent.WINDOW_CLOSE_REQUESTED));
      expect(events).toEqual(["read", "send"]);
      await act(async () => queue());
      expect(events).toEqual(["read", "send", "op1", "destroy"]);
      stop();
    },
  );

  test("loads the conversation, sets document title, hides main-window-only controls, and keeps the thread open after Delete", async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    mockIPC(
      (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "list_accounts") return [ACCOUNT];
        if (cmd === "list_labels") return [];
        if (cmd === "inbox_tabs") return [];
        if (cmd === "mailbox_counts") return [];
        if (cmd === "label_counts") return [];
        if (cmd === "signature_settings") return { signatures: {}, defaults: {} };
        if (cmd === "get_thread") return makeDetail({ unread: true });
        return undefined;
      },
      { shouldMockEvents: true },
    );

    render(<ThreadWindow target={{ accountId: "acc-1", threadId: "t-1" }} />);

    expect(await screen.findByRole("heading", { name: "Quarterly roadmap" })).toBeInTheDocument();
    expect(document.title).toBe("Quarterly roadmap");

    // Unread thread is marked read quietly on open.
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        cmd: "modify_threads",
        args: { accountId: "acc-1", threadIds: ["t-1"], add: [], remove: ["UNREAD"] },
      }),
    );

    // Main-window-only toolbar controls are omitted.
    expect(screen.queryByRole("button", { name: "Back to list" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Create event from email" }),
    ).not.toBeInTheDocument();

    // Deleting sends trash_threads without blanking the standalone window to "No conversation selected".
    const deleteBtn = screen.getByRole("button", { name: "Delete" });
    expect(deleteBtn).toBeEnabled();
    fireEvent.click(deleteBtn);

    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        cmd: "trash_threads",
        args: { accountId: "acc-1", threadIds: ["t-1"] },
      }),
    );
    expect(useUiStore.getState().openThread).toBe("acc-1:t-1");
    expect(screen.getByRole("heading", { name: "Quarterly roadmap" })).toBeInTheDocument();
  });

  test("a star Gmail's queue refused comes off again, Undo has its shortcuts, and Settings apply on focus", async () => {
    const changes: unknown[] = [];
    mockIPC(
      (cmd, args) => {
        if (cmd === "list_accounts") return [ACCOUNT];
        if (["list_labels", "inbox_tabs", "mailbox_counts", "label_counts"].includes(cmd))
          return [];
        if (cmd === "signature_settings") return { signatures: {}, defaults: {} };
        if (cmd === "get_thread") return makeDetail();
        if (cmd === "modify_threads") {
          const change = args as { add: string[]; remove: string[] };
          if (change.add.includes("STARRED")) throw { code: "internal", message: "Refused" };
          changes.push([change.add, change.remove]);
        }
      },
      { shouldMockEvents: true },
    );
    render(<ThreadWindow target={{ accountId: "acc-1", threadId: "t-1" }} />);
    await screen.findByRole("heading", { name: "Quarterly roadmap" });

    fireEvent.keyDown(document.body, { key: "s" });
    expect(useMailStore.getState().threads[0].starred).toBe(true);
    await vi.waitFor(() => expect(useMailStore.getState().threads[0].starred).toBe(false));

    fireEvent.keyDown(document.body, { key: "e" });
    await vi.waitFor(() => expect(changes).toEqual([[[], ["INBOX"]]]));
    await act(async () => {});
    fireEvent.keyDown(document.body, { key: "z" });
    await vi.waitFor(() => expect(changes[1]).toEqual([["INBOX"], []]));

    localStorage.setItem(THEME_MODE_KEY, "dark");
    localStorage.setItem(KEYBINDINGS_KEY, JSON.stringify({ "conversation.archive": "y" }));
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(useThemeStore.getState().mode).toBe("dark");
    fireEvent.keyDown(document.body, { key: "y" });
    await vi.waitFor(() => expect(changes[2]).toEqual([[], ["INBOX"]]));
  });

  test("loads hidden inbox tabs for Move to, refreshes them on focus, and cleans up on unmount", async () => {
    let hiddenByAccount: Record<string, string[]> = {
      "acc-1": ["CATEGORY_SOCIAL", "CATEGORY_FORUMS"],
      "acc-2": ["CATEGORY_UPDATES"],
    };
    let inboxTabReads = 0;
    mockIPC(
      (cmd, args) => {
        if (cmd === "list_accounts") return [ACCOUNT, SECOND_ACCOUNT];
        if (cmd === "list_labels") return [];
        if (cmd === "inbox_tabs") {
          inboxTabReads++;
          return hiddenByAccount[(args as { accountId: string }).accountId] ?? [];
        }
        if (cmd === "mailbox_counts") return [];
        if (cmd === "label_counts") return [];
        if (cmd === "signature_settings") return { signatures: {}, defaults: {} };
        if (cmd === "get_thread") return makeDetail();
        return undefined;
      },
      { shouldMockEvents: true },
    );

    const { unmount } = render(<ThreadWindow target={{ accountId: "acc-1", threadId: "t-1" }} />);

    expect(await screen.findByRole("heading", { name: "Quarterly roadmap" })).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(useInboxTabs.getState().hidden).toEqual({
        "acc-1": ["CATEGORY_SOCIAL", "CATEGORY_FORUMS"],
        "acc-2": ["CATEGORY_UPDATES"],
      }),
    );

    const openMoveToOptions = async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /Move to/ }));
      const dialog = await screen.findByRole("dialog", { name: "Move to" });
      return within(dialog)
        .getAllByRole("option")
        .map((el) => el.textContent);
    };

    expect(await openMoveToOptions()).toEqual([
      "Inbox",
      "Primary",
      "Promotions",
      "Updates",
      "Trash",
      "Manage labels",
    ]);

    // Close the picker, change hidden tabs (as Settings in the main window would), then refocus.
    act(() => usePickerStore.getState().close());
    hiddenByAccount = {
      "acc-1": ["CATEGORY_PROMOTIONS"],
      "acc-2": [],
    };
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(() =>
      expect(useInboxTabs.getState().hidden).toEqual({
        "acc-1": ["CATEGORY_PROMOTIONS"],
        "acc-2": [],
      }),
    );

    expect(await openMoveToOptions()).toEqual([
      "Inbox",
      "Primary",
      "Social",
      "Updates",
      "Forums",
      "Trash",
      "Manage labels",
    ]);

    // Unmounting removes the focus listener so later focus events do not re-read hidden tabs.
    const readsBeforeUnmount = inboxTabReads;
    unmount();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(inboxTabReads).toBe(readsBeforeUnmount);
  });

  test("drops hidden inbox tabs when accounts are removed", async () => {
    mockIPC(
      (cmd, args) => {
        if (cmd === "list_accounts") return [ACCOUNT, SECOND_ACCOUNT];
        if (cmd === "list_labels") return [];
        if (cmd === "inbox_tabs") {
          const id = (args as { accountId: string }).accountId;
          return id === "acc-1" ? ["CATEGORY_SOCIAL"] : ["CATEGORY_FORUMS"];
        }
        if (cmd === "mailbox_counts") return [];
        if (cmd === "label_counts") return [];
        if (cmd === "signature_settings") return { signatures: {}, defaults: {} };
        if (cmd === "get_thread") return makeDetail();
        return undefined;
      },
      { shouldMockEvents: true },
    );

    render(<ThreadWindow target={{ accountId: "acc-1", threadId: "t-1" }} />);

    await vi.waitFor(() =>
      expect(useInboxTabs.getState().hidden).toEqual({
        "acc-1": ["CATEGORY_SOCIAL"],
        "acc-2": ["CATEGORY_FORUMS"],
      }),
    );

    act(() => useAccountStore.setState({ accounts: [ACCOUNT] }));
    await vi.waitFor(() =>
      expect(useInboxTabs.getState().hidden).toEqual({
        "acc-1": ["CATEGORY_SOCIAL"],
      }),
    );

    act(() => useAccountStore.setState({ accounts: [] }));
    await vi.waitFor(() => expect(useInboxTabs.getState().hidden).toEqual({}));
  });

  test("Manage labels routes to the main window without writing the conversation window's layout to storage", async () => {
    const savedLayout = {
      mailbox: { accountId: "acc-other", labelId: "INBOX" },
      readingPane: false,
      sidebarCollapsed: true,
      activeAccountId: "acc-other",
    };
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(savedLayout));
    __resetUiStoreForTests();

    const calls: Array<{ cmd: string; args: unknown }> = [];
    mockIPC(
      (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "list_accounts") return [ACCOUNT];
        if (cmd === "list_labels" || cmd === "inbox_tabs") return [];
        if (cmd === "mailbox_counts") return [];
        if (cmd === "label_counts") return [];
        if (cmd === "signature_settings") return { signatures: {}, defaults: {} };
        if (cmd === "get_thread") return makeDetail();
        return undefined;
      },
      { shouldMockEvents: true },
    );

    render(<ThreadWindow target={{ accountId: "acc-1", threadId: "t-1" }} />);
    expect(await screen.findByRole("heading", { name: "Quarterly roadmap" })).toBeInTheDocument();

    // Open "Label as…" through the conversation window's real shortcut and pick "Manage labels".
    fireEvent.keyDown(document.body, { key: "l" });
    fireEvent.click(await screen.findByRole("option", { name: "Manage labels" }));

    expect(screen.queryByRole("dialog", { name: "Label as" })).toBeNull();
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        cmd: "run_in_main_window",
        args: { action: { kind: "reveal-labels", accountId: "acc-1" } },
      }),
    );

    // Shared layout preferences stay untouched (not overwritten with readingPane: true or labelId: "ALL").
    expect(JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "null")).toEqual(savedLayout);
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);
    expect(useUiStore.getState().activeAccountId).toBe("acc-other");
    expect(useRevealStore.getState().pending).toBe(0);
  });
});
