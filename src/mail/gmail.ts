// Open a conversation in Gmail in the user's default web browser.
import { toast, toastError } from "../components/ui/Toast";
import { openExternal, type ThreadSummary } from "../lib/tauri";
import { useAccountStore } from "../store/accountStore";
import { useMailStore } from "../store/mailStore";
import { useThreadStore } from "../store/threadStore";
import { useUiStore } from "../store/uiStore";
import { parseThreadKey, threadKey } from "./mailboxes";

export const OPEN_IN_GMAIL_COMMAND = "conversation.open-in-gmail";

export type GmailFolder = "all" | "trash" | "spam";

/**
 * Gmail's view for a conversation from each of its messages' labels: Trash or Spam only when
 * every message is there. Gmail's `#trash/<id>` shows only the trashed messages, so a
 * conversation with one deleted reply opens in All Mail, with Gmail's "deleted message" note.
 */
export function folderOfMessages(labelSets: readonly (readonly string[])[]): GmailFolder {
  if (labelSets.length === 0) return "all";
  if (labelSets.every((s) => s.includes("TRASH"))) return "trash";
  if (labelSets.every((s) => s.includes("SPAM"))) return "spam";
  return "all";
}

/**
 * The same from a list row. Rust's `derive_thread` gives a trashed or spammed message only its
 * TRASH or SPAM label and every other message all of its labels, so a row with nothing else is
 * wholly in Trash or Spam.
 */
export function folderOfRow(t: Pick<ThreadSummary, "labelIds" | "systemLabelIds">): GmailFolder {
  if (t.labelIds.length > 0 || t.systemLabelIds.length !== 1) return "all";
  const [only] = t.systemLabelIds;
  return only === "TRASH" ? "trash" : only === "SPAM" ? "spam" : "all";
}

/** URL for opening a conversation in Gmail on the web, signed into `email` when known. */
export function gmailThreadUrl(
  email: string | undefined,
  threadId: string,
  folder: GmailFolder = "all",
): string {
  const auth = email ? `?authuser=${encodeURIComponent(email)}` : "";
  return `https://mail.google.com/mail/${auth}#${folder}/${encodeURIComponent(threadId)}`;
}

/** Open a conversation in Gmail, from its loaded messages when cached, else its list row. */
export async function openInGmail(
  accountId: string,
  threadId: string,
  row?: Pick<ThreadSummary, "labelIds" | "systemLabelIds">,
): Promise<void> {
  const email = useAccountStore.getState().accounts.find((a) => a.id === accountId)?.email;
  const messages = useThreadStore.getState().details.get(threadKey(accountId, threadId))?.messages;
  const folder = messages
    ? folderOfMessages(messages.map((m) => m.labelIds))
    : row
      ? folderOfRow(row)
      : "all";
  try {
    await openExternal(gmailThreadUrl(email, threadId, folder));
  } catch (error) {
    toastError(error);
  }
}

/** Open the currently open conversation in Gmail in the default web browser. */
export async function openOpenConversationInGmail(): Promise<void> {
  const openKey = useUiStore.getState().openThread;
  if (!openKey) {
    toast({ title: "Open a conversation to open it in Gmail." });
    return;
  }
  const { accountId, threadId } = parseThreadKey(openKey);
  const row = useMailStore.getState().threads.find((t) => threadKey(t.accountId, t.id) === openKey);
  await openInGmail(accountId, threadId, row);
}
