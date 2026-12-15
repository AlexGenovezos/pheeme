// Open a conversation in Gmail in the user's default web browser.
import { toastError } from "../components/ui/Toast";
import { openExternal } from "../lib/tauri";
import { useAccountStore } from "../store/accountStore";
import { useMailStore } from "../store/mailStore";
import { useThreadStore } from "../store/threadStore";
import { useUiStore } from "../store/uiStore";
import { parseThreadKey, threadKey } from "./mailboxes";

export const OPEN_IN_GMAIL_COMMAND = "conversation.open-in-gmail";

/** URL for opening a conversation in Gmail on the web, signed into `email` when known. */
export function gmailThreadUrl(
  email: string | undefined,
  threadId: string,
  labelIds?: readonly string[],
): string {
  const folder = labelIds?.includes("TRASH")
    ? "trash"
    : labelIds?.includes("SPAM")
      ? "spam"
      : "all";
  const auth = email ? `?authuser=${encodeURIComponent(email)}` : "";
  return `https://mail.google.com/mail/${auth}#${folder}/${encodeURIComponent(threadId)}`;
}

/** Open a conversation in Gmail in the user's default web browser. */
export async function openInGmail(
  accountId: string,
  threadId: string,
  labelIds?: readonly string[],
): Promise<void> {
  const email = useAccountStore.getState().accounts.find((a) => a.id === accountId)?.email;
  try {
    await openExternal(gmailThreadUrl(email, threadId, labelIds));
  } catch (error) {
    toastError(error);
  }
}

/** Open the currently open conversation in Gmail in the default web browser. */
export async function openOpenConversationInGmail(): Promise<void> {
  const openKey = useUiStore.getState().openThread;
  if (!openKey) return;
  const { accountId, threadId } = parseThreadKey(openKey);
  const labelIds =
    useThreadStore.getState().details.get(openKey)?.thread.systemLabelIds ??
    useMailStore.getState().threads.find((t) => threadKey(t.accountId, t.id) === openKey)
      ?.systemLabelIds;
  await openInGmail(accountId, threadId, labelIds);
}
