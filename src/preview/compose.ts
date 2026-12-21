// Compose in browser preview: replies and forwards from fixture messages, Gmail drafts in memory, and sends
// that wait out the undo window, land in the conversation (or a new one) in Sent, and report like the outbox.
import { emit } from "@tauri-apps/api/event";
import type {
  ComposeDraft,
  ComposeMode,
  DraftSummary,
  EmailAddress,
  OutboxSendStatus,
  QueuedSend,
  SavedDraft,
  SendAsAddress,
  SignatureSettings,
  StagedAttachment,
  SyncMessagesUpdated,
} from "../lib/tauri";
import { SYNC_EVENTS } from "../lib/tauri";
import type { FixtureThread } from "./fixtures";
import type { PartialHandlers } from "./handlers";

const escapeHtml = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const prefixed = (subject: string, prefix: string) =>
  subject.toLowerCase().startsWith(prefix.toLowerCase()) ? subject : `${prefix}${subject}`;

const htmlToText = (html: string) =>
  html
    .replace(/<\/p>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .trim();

export function createComposeHandlers(
  threads: FixtureThread[],
  accounts: () => { id: string; email: string; displayName?: string | null }[],
) {
  const drafts = new Map<string, { accountId: string; messageId: string; draft: ComposeDraft }>();
  const sends = new Map<string, ReturnType<typeof setTimeout>>();
  const signatureSettings = new Map<string, SignatureSettings>();
  let seq = 0;
  /** Pasted files' bytes (base64), by staged id. */
  const pasted = new Map<string, string>();

  const me = (accountId: string): EmailAddress => {
    const a = accounts().find((x) => x.id === accountId);
    return { name: a?.displayName ?? null, address: a?.email ?? "you@example.com" };
  };

  const updated = (accountId: string, change: Partial<SyncMessagesUpdated>) =>
    void emit(SYNC_EVENTS.messagesUpdated, {
      accountId,
      added: [],
      removed: [],
      modified: [],
      ...change,
    }).catch(() => {});

  /** Each account's own address, and for the second (work) account two aliases, the default with a signature. */
  const sendAs = (accountId: string): SendAsAddress[] => {
    const own = me(accountId);
    const list: SendAsAddress[] = [
      { email: own.address, name: own.name, isPrimary: true, isDefault: true, signature: null },
    ];
    const [domain] = own.address.split("@").slice(1);
    if (accounts().findIndex((a) => a.id === accountId) === 1) {
      list[0]!.isDefault = false;
      list.push(
        {
          email: `hello@${domain}`,
          name: "Studio",
          isPrimary: false,
          isDefault: true,
          signature: `<div><b>The Studio</b><br><span style="color:#5f6368">hello@${escapeHtml(domain ?? "")}</span></div>`,
        },
        {
          email: `billing@${domain}`,
          name: "Studio Billing",
          isPrimary: false,
          isDefault: false,
          signature: null,
        },
      );
    }
    return list;
  };

  /** The message as it lands in Sent. */
  const deliver = (accountId: string, d: ComposeDraft) => {
    const from = d.from ?? me(accountId);
    const message = {
      id: `sent-${++seq}`,
      fromName: from.name ?? from.address,
      fromAddress: from.address,
      to: d.to,
      cc: d.cc,
      date: Date.now(),
      unread: false,
      bodyText: null,
      bodyHtml: d.quoteHtml ? `${d.bodyHtml}<br>${d.quoteHtml}` : d.bodyHtml,
      hasRemoteContent: false,
      declaresDarkMode: false,
      attachments: [],
      unsubscribe: "none" as const,
    };
    const thread = d.threadId
      ? threads.find((t) => t.accountId === accountId && t.id === d.threadId)
      : undefined;
    if (thread) {
      thread.messages.push(message);
      if (!thread.labelIds.includes("SENT")) thread.labelIds.push("SENT");
      updated(accountId, { modified: [thread.id] });
    } else {
      const id = `preview-sent-${seq}`;
      threads.push({ id, accountId, labelIds: ["SENT"], subject: d.subject, messages: [message] });
      updated(accountId, { added: [id] });
    }
  };

  return {
    /** Each fixture account's Gmail signature: its name, and a line about where it was sent from. */
    gmail_signature: (args) => {
      const from = me(String(args.accountId));
      return `<div><b>${escapeHtml(from.name ?? from.address)}</b><br><span style="color:#5f6368">Sent while previewing Pheeme</span></div>`;
    },
    send_as_addresses: (args) => sendAs(String(args.accountId)),
    signature_settings: (args) => signatureSettings.get(String(args.accountId)) ?? null,
    set_signature_settings: (args) => {
      signatureSettings.set(String(args.accountId), args.settings as SignatureSettings);
    },
    compose_template: (args) => {
      const accountId = String(args.accountId);
      const mode = args.mode as ComposeMode;
      const thread = threads.find(
        (t) => t.accountId === accountId && t.messages.some((m) => m.id === args.messageId),
      );
      const original = thread?.messages.find((m) => m.id === args.messageId);
      if (!thread || !original) throw { code: "not_found", message: "That message isn't here." };
      const sender = { name: original.fromName, address: original.fromAddress };
      const mine = me(accountId).address.toLowerCase();
      const others = [...original.to, ...original.cc].filter(
        (r) => r.address.toLowerCase() !== mine && r.address !== sender.address,
      );
      const when = new Date(original.date).toLocaleString();
      const quotedBody = original.bodyHtml ?? `<p>${escapeHtml(original.bodyText ?? "")}</p>`;
      const quoteHtml =
        mode === "forward"
          ? `<div>---------- Forwarded message ---------<br>From: ${escapeHtml(original.fromName)} &lt;${escapeHtml(original.fromAddress)}&gt;<br>Subject: ${escapeHtml(thread.subject)}</div><br>${quotedBody}`
          : `<div>On ${escapeHtml(when)}, ${escapeHtml(original.fromName)} &lt;${escapeHtml(original.fromAddress)}&gt; wrote:</div><blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${quotedBody}</blockquote>`;
      // From the address it came to, else the default one.
      const addresses = sendAs(accountId);
      const reached = [...original.to, ...original.cc].map((r) => r.address.toLowerCase());
      const fromAlias =
        addresses.find((a) => reached.includes(a.email.toLowerCase())) ??
        addresses.find((a) => a.isDefault);
      const draft: ComposeDraft = {
        from: fromAlias ? { name: fromAlias.name, address: fromAlias.email } : null,
        to: mode === "forward" ? [] : [sender],
        cc: mode === "replyAll" ? others : [],
        bcc: [],
        subject: prefixed(thread.subject, mode === "forward" ? "Fwd: " : "Re: "),
        bodyHtml: "",
        quoteHtml,
        attachments:
          mode === "forward"
            ? original.attachments
                .filter((a) => !a.isInline)
                .map((a) => ({
                  id: `staged-${++seq}`,
                  filename: a.filename ?? "attachment",
                  mimeType: a.mimeType ?? "application/octet-stream",
                  size: a.size ?? 0,
                  contentId: null,
                }))
            : [],
        inReplyTo: mode === "forward" ? null : `<${original.id}@preview>`,
        references: mode === "forward" ? [] : [`<${original.id}@preview>`],
        threadId: mode === "forward" ? null : thread.id,
        draftId: null,
      };
      return draft;
    },
    forward_as_attachment: (args) => {
      const accountId = String(args.accountId);
      const threadIds = args.threadIds as string[];
      const messageIds = args.messageIds as string[];
      const mine = threads.filter((t) => t.accountId === accountId);
      // Fixture messages carry no subject or labels of their own: each goes by its conversation's.
      const picked = mine.flatMap((t) =>
        t.messages
          .filter(
            (m) =>
              (threadIds.includes(t.id) && !t.labelIds.includes("DRAFT")) ||
              messageIds.includes(m.id),
          )
          .map((m) => ({ m, subject: t.subject })),
      );
      if (picked.length === 0)
        throw { code: "invalid_input", message: "There's nothing to forward." };
      const taken = new Set<string>();
      const attachments = picked.map(({ m, subject }): StagedAttachment => {
        const stem =
          subject
            .replace(/[/\\:<>"|?*]/g, " ")
            .replace(/\s+/g, " ")
            .trim() || "(no subject)";
        let filename = `${stem}.eml`;
        for (let n = 2; taken.has(filename.toLowerCase()); n++) filename = `${stem} (${n}).eml`;
        taken.add(filename.toLowerCase());
        return {
          id: `staged-${++seq}`,
          filename,
          mimeType: "message/rfc822",
          size: 2_000 + (m.bodyHtml ?? m.bodyText ?? "").length,
          contentId: null,
        };
      });
      const draft: ComposeDraft = {
        from: null,
        to: [],
        cc: [],
        bcc: [],
        subject:
          threadIds.length + messageIds.length === 1
            ? prefixed(picked[0]?.subject ?? "", "Fwd: ")
            : "",
        bodyHtml: "",
        quoteHtml: null,
        attachments,
        inReplyTo: null,
        references: [],
        threadId: null,
        draftId: null,
      };
      return draft;
    },
    stage_attachment: (args): StagedAttachment => {
      const path = String(args.path);
      const filename = path.split(/[\\/]/).pop() || "file";
      return {
        id: `staged-${++seq}`,
        filename,
        mimeType: "application/octet-stream",
        size: 180_000 + ((seq * 7919) % 900_000),
        contentId: null,
      };
    },
    stage_pasted_attachment: (args): StagedAttachment => {
      const id = `staged-${++seq}`;
      pasted.set(id, String(args.data));
      return {
        id,
        filename: String(args.filename),
        mimeType: String(args.mimeType),
        size: Math.floor((String(args.data).length * 3) / 4),
        contentId: (args.contentId as string | null | undefined) ?? null,
      };
    },
    stage_url_attachment: (args): StagedAttachment => {
      const url = new URL(String(args.url));
      if (url.pathname.endsWith(".html")) {
        throw { code: "invalid_input", message: "That link is to a web page, not a file." };
      }
      return {
        id: `staged-${++seq}`,
        filename: decodeURIComponent(url.pathname.split("/").pop() || "download"),
        mimeType: "application/octet-stream",
        size: 240_000 + ((seq * 7919) % 900_000),
        contentId: null,
      };
    },
    read_staged_attachment: (args): ArrayBuffer => {
      const data = pasted.get(String(args.id));
      if (data === undefined) throw { code: "not_found", message: "That file isn't staged." };
      return Uint8Array.from(atob(data), (c) => c.charCodeAt(0)).buffer;
    },
    discard_attachments: () => undefined,
    save_draft: (args): SavedDraft => {
      const accountId = String(args.accountId);
      const message = args.message as ComposeDraft;
      const draftId =
        message.draftId && drafts.has(message.draftId) ? message.draftId : `draft-${++seq}`;
      const messageId = `draft-msg-${++seq}`;
      drafts.set(draftId, { accountId, messageId, draft: { ...message, draftId } });
      return { draftId, messageId, threadId: message.threadId ?? `draft-thread-${draftId}` };
    },
    get_drafts: (args): DraftSummary[] =>
      [...drafts]
        .filter(([, d]) => d.accountId === args.accountId)
        .map(([draftId, d]) => ({
          draftId,
          messageId: d.messageId,
          threadId: d.draft.threadId ?? `draft-thread-${draftId}`,
          subject: d.draft.subject,
          to: d.draft.to,
          snippet: htmlToText(d.draft.bodyHtml).slice(0, 140),
          date: Date.now(),
        })),
    set_draft_owner: () => undefined,
    open_draft: (args) => {
      const found = [...drafts.values()].find(
        (d) => d.accountId === args.accountId && d.messageId === args.messageId,
      );
      if (!found) throw { code: "not_found", message: "That draft isn't in Gmail any more." };
      return { ...found.draft };
    },
    delete_draft: (args) => {
      drafts.delete(String(args.draftId));
    },
    send_email: (args): QueuedSend => {
      const accountId = String(args.accountId);
      const message = args.message as ComposeDraft;
      if (message.to.length + message.cc.length + message.bcc.length === 0)
        throw { code: "invalid", message: "Add at least one recipient." };
      const undoMs = Math.min(Number(args.undoMs ?? 0), 60_000);
      const opId = `op-${++seq}`;
      sends.set(
        opId,
        setTimeout(() => {
          sends.delete(opId);
          if (message.draftId) drafts.delete(message.draftId);
          deliver(accountId, message);
          const status: OutboxSendStatus = { accountId, opId, status: "sent" };
          void emit(SYNC_EVENTS.outboxSendStatus, status).catch(() => {});
        }, undoMs + 400),
      );
      return { opId, sendAt: Date.now() + undoMs };
    },
    cancel_send: (args) => {
      const timer = sends.get(String(args.opId));
      if (!timer) return false;
      clearTimeout(timer);
      sends.delete(String(args.opId));
      return true;
    },
    // Preview sends always go through, so nothing is ever left failed in the outbox.
    failed_sends: () => [],
    reopen_failed_send: () => null,
  } satisfies PartialHandlers;
}
