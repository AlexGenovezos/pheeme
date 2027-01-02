import type { AccountInfo, LabelInfo, MessageDetail, ThreadSummary } from "../lib/tauri";

/** A connected, synced account; `color` is its slot in the account palette. */
export const account = (id: string, email: string, color = 1): AccountInfo => ({
  id,
  email,
  displayName: null,
  clientId: "c",
  synced: true,
  color,
});

/** A user label of account "a1", with no colour, shown in the sidebar and on rows. */
export const label = (id: string, name: string, extra: Partial<LabelInfo> = {}): LabelInfo => ({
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
  ...extra,
});

/** A read conversation of one message in account "a1", with no labels, subject or sender. */
export const threadSummary = (id: string, extra: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id,
  accountId: "a1",
  subject: null,
  snippet: null,
  fromName: null,
  fromAddress: null,
  date: 0,
  unread: false,
  starred: false,
  hasAttachment: false,
  messageCount: 1,
  labelIds: [],
  systemLabelIds: [],
  ...extra,
});

/** A read inbox message of conversation "t1", with no subject, people or body. */
export const messageDetail = (id: string, extra: Partial<MessageDetail> = {}): MessageDetail => ({
  id,
  threadId: "t1",
  fromName: null,
  fromAddress: null,
  to: [],
  cc: [],
  subject: null,
  snippet: null,
  date: 0,
  bodyHtml: null,
  hasRemoteContent: false,
  declaresDarkMode: false,
  bodyText: null,
  bodyAvailable: true,
  unread: false,
  starred: false,
  labelIds: ["INBOX"],
  hasAttachment: false,
  attachments: [],
  unsubscribe: "none",
  ...extra,
});
