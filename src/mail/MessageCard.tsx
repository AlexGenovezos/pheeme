import {
  ChevronUp,
  Forward,
  MoreVertical,
  Pencil,
  Printer,
  Reply,
  ReplyAll,
  Send,
} from "lucide-react";
import { memo, type MouseEvent, useRef } from "react";
import { showPerson } from "../contacts/personStore";
import { useComposeStore } from "../compose/composeStore";
import { forwardMessageAsAttachment } from "./actions";
import { Button } from "../components/ui/Button";
import { IconButton } from "../components/ui/IconButton";
import { showContextMenu } from "../lib/contextMenu";
import { formatFullDate, formatListDate } from "../lib/dates";
import type { CommandError, MessageDetail, ThreadLoading } from "../lib/tauri";
import { useAccountStore } from "../store/accountStore";
import { useThreadStore } from "../store/threadStore";
import { AttachmentList } from "./AttachmentList";
import { EmailBody } from "./EmailBody";
import { threadKey } from "./mailboxes";
import { showOriginal } from "./original";
import { printMessage } from "./print";
import { openInGmail } from "./gmail";
import {
  confirmUnsubscribe,
  messageKey,
  UNSUBSCRIBE_COMMAND,
  useUnsubscribeStore,
} from "./unsubscribe";
import "./mail.css";
import "./unsubscribe.css";

export interface MessageCardProps {
  message: MessageDetail;
  accountId: string;
  expanded: boolean;
  /** Called with this message's id, so one stable callback can serve every card. */
  onToggle(messageId: string): void;
  /** Why the thread's missing bodies couldn't be fetched, if they couldn't. */
  bodyError?: CommandError | null;
  /** What a fetch of the thread's bodies is waiting on, while one runs. */
  loading?: ThreadLoading;
  /** Offer Reply, Reply all and Forward for this message. The toolbar's answer the latest message, so a
   *  conversation of several needs these to reach an earlier one (the original of a bounce, say). */
  respondHere?: boolean;
}

const UNSUBSCRIBE_LABEL = {
  idle: "Unsubscribe",
  busy: "Unsubscribe",
  done: "Unsubscribed",
  opened: "Opened",
};

const senderName = (m: MessageDetail) => m.fromName || m.fromAddress || "Unknown sender";

/** Memoized: expanding one message in a long conversation re-renders that card alone, not every body. */
export const MessageCard = memo(function MessageCard({
  message,
  accountId,
  expanded,
  onToggle,
  bodyError,
  loading,
  respondHere = false,
}: MessageCardProps) {
  const myAddress = useAccountStore((s) =>
    s.accounts.find((a) => a.id === accountId)?.email.toLowerCase(),
  );
  const isDraft = message.labelIds.includes("DRAFT");
  const name = isDraft ? "Draft" : senderName(message);
  const when = message.date > 0 ? new Date(message.date) : null;
  const pressedAt = useRef<{ x: number; y: number } | null>(null);
  const unsubscribeState = useUnsubscribeStore((s) => s.senders[messageKey(accountId, message.id)]);

  if (!expanded) {
    return (
      <article className="message-card message-card--collapsed" aria-label={`Message from ${name}`}>
        <button
          type="button"
          className="message-card__summary"
          aria-expanded="false"
          onClick={() => onToggle(message.id)}
        >
          <span
            className="message-card__sender"
            data-unread={message.unread || undefined}
            data-draft={isDraft || undefined}
          >
            {name}
          </span>
          <span className="message-card__snippet">{message.snippet}</span>
          {when && (
            <time className="message-card__date" dateTime={when.toISOString()}>
              {formatListDate(message.date)}
            </time>
          )}
        </button>
      </article>
    );
  }

  /** A click on the header's empty space collapses the card, like the summary row expands
   *  it; the chevron stays the keyboard route. Its text keeps selecting (double-click a
   *  word), and a press that drags (selecting text) is left alone. */
  const collapseFromHeader = (e: MouseEvent) => {
    const from = pressedAt.current;
    if (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > 4) return;
    if ((e.target as Element).closest("button, a, .selectable")) return;
    onToggle(message.id);
  };

  const recipientGroups = [
    { prefix: "to", people: message.to },
    { prefix: "cc", people: message.cc },
  ].filter((g) => g.people.length);
  return (
    <article
      className="message-card"
      aria-label={`Message from ${name}`}
      // The speed reader reads the message on screen; drafts aren't read.
      data-message-id={isDraft ? undefined : message.id}
    >
      <header
        className="message-card__header"
        onMouseDown={(e) => (pressedAt.current = { x: e.clientX, y: e.clientY })}
        onClick={collapseFromHeader}
      >
        <div className="message-card__from">
          <div className="message-card__identity">
            {!isDraft && message.fromAddress ? (
              <button
                type="button"
                className="message-card__name person-link"
                aria-label={`View contact ${name}`}
                onClick={() =>
                  showPerson(accountId, { address: message.fromAddress!, name: message.fromName })
                }
              >
                {name}
              </button>
            ) : (
              <span className="message-card__name selectable" data-draft={isDraft || undefined}>
                {name}
              </span>
            )}
            {message.fromName && message.fromAddress && (
              <span className="message-card__address selectable">{message.fromAddress}</span>
            )}
            {message.unsubscribe !== "none" &&
              !isDraft &&
              message.fromAddress?.toLowerCase() !== myAddress && (
                <button
                  type="button"
                  className="message-card__unsubscribe"
                  data-command={UNSUBSCRIBE_COMMAND}
                  aria-label={
                    unsubscribeState === "done"
                      ? `Unsubscribed from ${name}`
                      : `Unsubscribe from ${name}`
                  }
                  title={`Unsubscribe from ${name}`}
                  // "Opened" can be asked again: the page or the message may have been closed unfinished.
                  disabled={unsubscribeState === "busy" || unsubscribeState === "done"}
                  onClick={() => confirmUnsubscribe(accountId, message)}
                >
                  <span>{UNSUBSCRIBE_LABEL[unsubscribeState ?? "idle"]}</span>
                  <span data-hidden="" aria-hidden="true">
                    Unsubscribed
                  </span>
                </button>
              )}
          </div>
          {recipientGroups.length > 0 && (
            <div className="message-card__to selectable">
              {recipientGroups.map((group, gi) => (
                <span key={group.prefix}>
                  {gi > 0 ? " · " : ""}
                  {group.prefix}{" "}
                  {group.people.map((p, i) => (
                    <span key={`${p.address}:${i}`}>
                      {i > 0 ? ", " : ""}
                      {p.address.toLowerCase() === myAddress ? (
                        "me"
                      ) : (
                        <button
                          type="button"
                          className="person-link"
                          aria-label={`View contact ${p.name || p.address}`}
                          onClick={() => showPerson(accountId, p)}
                        >
                          {p.name || p.address}
                        </button>
                      )}
                    </span>
                  ))}
                </span>
              ))}
            </div>
          )}
        </div>
        {when && (
          <time className="message-card__date selectable" dateTime={when.toISOString()}>
            {formatFullDate(message.date)}
          </time>
        )}
        <div className="message-card__actions">
          {respondHere && !isDraft && (
            <>
              <IconButton
                size="sm"
                label="Reply to this message"
                icon={<Reply />}
                onClick={() =>
                  void useComposeStore.getState().respond(accountId, message.id, "reply")
                }
              />
              <IconButton
                size="sm"
                label="Reply all to this message"
                icon={<ReplyAll />}
                onClick={() =>
                  void useComposeStore.getState().respond(accountId, message.id, "replyAll")
                }
              />
              <IconButton
                size="sm"
                label="Forward this message"
                icon={<Forward />}
                onClick={() =>
                  void useComposeStore.getState().respond(accountId, message.id, "forward")
                }
              />
            </>
          )}
          <IconButton
            size="sm"
            label="Print this message"
            icon={<Printer />}
            onClick={() => void printMessage(threadKey(accountId, message.threadId), message.id)}
          />
          <IconButton
            size="sm"
            label="More options for this message"
            icon={<MoreVertical />}
            onClick={(e: MouseEvent<HTMLButtonElement>) => {
              const r = e.currentTarget.getBoundingClientRect();
              void showContextMenu(
                [
                  {
                    id: "forward-attachment",
                    label: "Forward as attachment",
                    disabled: isDraft,
                    onSelect: () => void forwardMessageAsAttachment(accountId, message.id),
                  },
                  {
                    id: "open-in-gmail",
                    label: "Open in Gmail",
                    onSelect: () =>
                      void openInGmail(accountId, message.threadId, [message.labelIds]),
                  },
                  {
                    id: "original",
                    label: "Show original",
                    onSelect: () => showOriginal(accountId, message.id),
                  },
                ],
                { x: r.left, y: r.bottom },
              );
            }}
          />
        </div>
        <button
          type="button"
          className="message-card__toggle"
          aria-expanded="true"
          aria-label="Collapse message"
          onClick={() => onToggle(message.id)}
        >
          <ChevronUp aria-hidden="true" />
        </button>
      </header>
      <EmailBody
        message={message}
        bodyError={bodyError}
        loading={loading}
        onRetry={() => void useThreadStore.getState().load(threadKey(accountId, message.threadId))}
      />
      <AttachmentList
        accountId={accountId}
        threadId={message.threadId}
        messageId={message.id}
        attachments={message.attachments}
      />
      {isDraft && <DraftActions accountId={accountId} messageId={message.id} />}
    </article>
  );
});

/** A saved draft's Send (as it is, with the usual Undo) and Edit draft. */
function DraftActions({ accountId, messageId }: { accountId: string; messageId: string }) {
  // Disabled while the draft is read and queued (Undo brings it back in a panel); the labels stay, so the
  // buttons never change width.
  const sending = useComposeStore((s) => s.sendingDrafts.includes(`${accountId}/${messageId}`));
  return (
    <div className="message-card__draft-actions">
      <Button
        size="sm"
        variant="primary"
        icon={<Send />}
        disabled={sending}
        onClick={() => void useComposeStore.getState().sendDraft(accountId, messageId)}
      >
        Send
      </Button>
      <Button
        size="sm"
        icon={<Pencil />}
        disabled={sending}
        onClick={() => void useComposeStore.getState().editDraft(accountId, messageId)}
      >
        Edit draft
      </Button>
    </div>
  );
}
