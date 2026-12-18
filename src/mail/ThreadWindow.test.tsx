import { emit, TauriEvent } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { __resetComposeStoreForTests } from "../compose/composeStore";
import { emptyDraft } from "../compose/draft";
import { registry } from "../keyboard/registry";
import { type AccountInfo, listen, SEND_RELEASED_EVENT, type ThreadDetail } from "../lib/tauri";
import * as runtime from "../preview/runtime";
import { useAccountStore } from "../store/accountStore";
import { __resetLabelStoreForTests } from "../store/labelStore";
import { __resetMailStoreForTests } from "../store/mailStore";
import { __resetThreadStoreForTests } from "../store/threadStore";
import { __resetUiStoreForTests, useUiStore } from "../store/uiStore";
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
    useAccountStore.setState({ accounts: [], loaded: false, error: null });
    window.history.replaceState(null, "", "/?window=thread&account=acc-1&thread=t-1");
  });

  afterEach(() => {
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
});
