// Helpers for opening a conversation in a separate window, detecting when the current window is one,
// and sharing window-level listeners between the main window and detached conversation windows.
import { useEffect } from "react";
import { toast, toastError } from "../components/ui/Toast";
import { isEditableTarget } from "../keyboard/registry";
import {
  listen,
  type MainWindowAction,
  openThreadWindow,
  runInMainWindow,
  SYNC_EVENTS,
} from "../lib/tauri";

export interface ThreadWindowTarget {
  accountId: string;
  threadId: string;
}

/** Parse `?window=thread&account=...&thread=...` from the URL, or `null` for the main window. */
export function parseThreadWindow(
  search: string = typeof window !== "undefined" ? window.location.search : "",
): ThreadWindowTarget | null {
  const params = new URLSearchParams(search);
  if (params.get("window") !== "thread") return null;
  const accountId = params.get("account");
  const threadId = params.get("thread");
  if (!accountId || !threadId) return null;
  return { accountId, threadId };
}

/** Whether this webview is a standalone conversation window rather than the main app shell. */
export function isThreadWindow(search?: string): boolean {
  return parseThreadWindow(search) !== null;
}

/**
 * What a conversation window can't do itself (it has no calendar or Settings) goes to the main window, which
 * comes forward and runs it (`runMainWindowAction`). `false` in the main window, which runs it itself.
 */
export function inMainWindow(action: MainWindowAction): boolean {
  if (!isThreadWindow()) return false;
  runInMainWindow(action).catch(toastError);
  return true;
}

/** Open a conversation in its own window (or bring its existing window to the front). */
export async function openConversationWindow(
  accountId: string,
  threadId: string,
  subject?: string | null,
): Promise<void> {
  try {
    await openThreadWindow(accountId, threadId, subject?.trim() || null);
  } catch (error) {
    toastError(error);
  }
}

/** Hide the webview's own menu (Reload, Inspect…) outside text; dev builds keep it for devtools. */
export function useNativeContextMenuOnly() {
  useEffect(() => {
    if (import.meta.env.DEV) return;
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (isEditableTarget(target) || target?.closest?.(".selectable")) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);
}

/** Subscribe to rejected outbox mutations and surface a persistent error toast. */
export function listenOutboxRejected() {
  return listen(SYNC_EVENTS.outboxRejected, ({ payload }) =>
    toast({
      title: `Couldn't ${payload.kind}`,
      description: `Gmail said: ${payload.message}. Your change was undone.`,
      tone: "danger",
      duration: 0,
    }),
  );
}
