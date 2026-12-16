// Open a conversation in Gmail in the user's default web browser.
import { toast, toastError } from "../components/ui/Toast";
import { openExternal } from "../lib/tauri";
import { useAccountStore } from "../store/accountStore";
import { useMailStore } from "../store/mailStore";
import { useThreadStore } from "../store/threadStore";
import { useUiStore } from "../store/uiStore";
import { parseThreadKey, threadKey } from "./mailboxes";

export const OPEN_IN_GMAIL_COMMAND = "conversation.open-in-gmail";

/** Labels that mean part of the conversation is still outside Trash and Spam. */
const LIVE = ["INBOX", "SENT", "DRAFT"];

/**
 * Gmail's view for a conversation, from its messages' label sets (or one set for the whole
 * thread): Trash or Spam only when all of it is there. Gmail's `#trash/<id>` shows only the
 * trashed messages, so a conversation with one deleted reply opens in All Mail instead.
 */
export function gmailFolder(labelSets: readonly (readonly string[])[]): "all" | "trash" | "spam" {
  if (labelSets.length === 0 || labelSets.some((s) => LIVE.some((l) => s.includes(l)))) {
    return "all";
  }
  if (labelSets.every((s) => s.includes("TRASH"))) return "trash";
  if (labelSets.every((s) => s.includes("SPAM"))) return "spam";
  return "all";
}

/** URL for opening a conversation in Gmail on the web, signed into `email` when known. */
export function gmailThreadUrl(
  email: string | undefined,
  threadId: string,
  folder: "all" | "trash" | "spam" = "all",
): string {
  const auth = email ? `?authuser=${encodeURIComponent(email)}` : "";
  return `https://mail.google.com/mail/${auth}#${folder}/${encodeURIComponent(threadId)}`;
}

/** Open a conversation in Gmail; `labelSets` as for `gmailFolder`. */
export async function openInGmail(
  accountId: string,
  threadId: string,
  labelSets: readonly (readonly string[])[],
): Promise<void> {
  const email = useAccountStore.getState().accounts.find((a) => a.id === accountId)?.email;
  try {
    await openExternal(gmailThreadUrl(email, threadId, gmailFolder(labelSets)));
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
  // Each message's labels when the conversation is loaded, else the thread's.
  const messages = useThreadStore.getState().details.get(openKey)?.messages;
  const row = useMailStore.getState().threads.find((t) => threadKey(t.accountId, t.id) === openKey);
  const labelSets = messages?.map((m) => m.labelIds) ?? (row ? [row.systemLabelIds] : []);
  await openInGmail(accountId, threadId, labelSets);
}
