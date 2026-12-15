// Helpers for opening a conversation in a separate window and detecting when the current window is one.
import { toastError } from "../components/ui/Toast";
import { openThreadWindow } from "../lib/tauri";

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
