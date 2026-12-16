// What a message being written must be before it can go: the rules a panel and the store share.
import type { ComposeDraft } from "../lib/tauri";
import { outgoingDraft } from "./inlineImages";
import { isValidAddress } from "./recipients";
import { withoutSignature } from "./signatures";

/** Gmail's limit on everything attached to one message. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const emptyDraft = (): ComposeDraft => ({
  from: null,
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  bodyHtml: "",
  quoteHtml: null,
  attachments: [],
  inReplyTo: null,
  references: [],
  threadId: null,
  draftId: null,
});

const bodyText = (html: string) =>
  html
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .trim();

/** Nothing typed or pasted (a signature alone doesn't count), nobody to send to, nothing attached. */
export function isBlank(d: ComposeDraft): boolean {
  const out = outgoingDraft(d);
  const body = withoutSignature(out.bodyHtml);
  return (
    d.to.length + d.cc.length + d.bcc.length === 0 &&
    !d.subject.trim() &&
    !bodyText(body) &&
    !/<img\b/i.test(body) &&
    out.attachments.length === 0
  );
}

/** What the message's files add up to, as sent (a pasted image deleted from the text doesn't count). */
export const attachmentBytes = (d: ComposeDraft) =>
  outgoingDraft(d).attachments.reduce((sum, a) => sum + a.size, 0);

/** Why the message can't be sent yet, or `null`. */
export function sendProblem(d: ComposeDraft): string | null {
  const all = [...d.to, ...d.cc, ...d.bcc];
  if (all.length === 0) return "Add at least one recipient.";
  const bad = all.find((r) => !isValidAddress(r.address));
  if (bad) return `“${bad.address}” isn't an email address.`;
  if (attachmentBytes(d) > MAX_ATTACHMENT_BYTES) return "Attachments are over Gmail's 25 MB limit.";
  return null;
}
