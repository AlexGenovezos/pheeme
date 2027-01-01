import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import DOMPurify from "dompurify";
import {
  ChevronDown,
  HardDrive,
  Minus,
  MoreHorizontal,
  Paperclip,
  PenLine,
  Trash2,
  X,
} from "lucide-react";
import { DriveDialog } from "../drive/DriveDialog";
import { driveFileUrl } from "../drive/api";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  memo,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "../components/ui/Button";
import { IconButton } from "../components/ui/IconButton";
import { trapTab, useDialogFocus } from "../components/ui/useDialogFocus";
import { describeShortcut } from "../keyboard/format";
import { useKeybinding } from "../keyboard/useCommands";
import { showContextMenu } from "../lib/contextMenu";
import { type SendAsAddress, suggestContacts } from "../lib/tauri";
import { cx } from "../lib/utils";
import { formatSize } from "../mail/AttachmentList";
import { HtmlBody } from "../mail/EmailBody";
import { inMainWindow } from "../mail/window";
import { ModComposeActions } from "../mods/ModSurfaces";
import { useSettingsStore } from "../settings/settingsStore";
import { useAccountStore } from "../store/accountStore";
import {
  AUTOSAVE_MS,
  type ComposeWindow,
  SEND_LATER_COMMAND,
  useComposeStore,
} from "./composeStore";
import { attachmentBytes, MAX_ATTACHMENT_BYTES } from "./draft";
import { EmojiButton } from "./EmojiButton";
import {
  EditorBody,
  type EditorFiles,
  EditorToolbar,
  removeImages,
  replaceSignature,
  signatureOf,
  useComposeEditor,
} from "./Editor";
import { cidSrc, inlineImageUrl, isInlineImageFile, isPastedImage } from "./inlineImages";
import { pastedFiles } from "./paste";
import { RecipientField } from "./RecipientField";
import { asFrom, sameAddress, useSendAs } from "./sendAs";
import { sameSignature } from "./signatureClean";
import { type SignatureUse, useSignatures } from "./signatures";

const SEND_SHORTCUT = "mod+enter";

const TITLES: Record<ComposeWindow["kind"], string> = {
  new: "New message",
  draft: "Draft",
  reply: "Reply",
  replyAll: "Reply all",
  forward: "Forward",
};

/** "Saving…", "Draft saved" or "Not saved" (the last save failed and what's typed is only here), for the footer. */
function saveStatus(win: ComposeWindow): string {
  if (win.saving) return "Saving…";
  if (win.version === win.savedVersion) return win.savedAt ? "Draft saved" : "";
  return win.saveError ? "Not saved" : "";
}

/** One message being written: a panel docked to the bottom of the window. Another panel changing leaves this one be. */
export const ComposePanel = memo(function ComposePanel({ win }: { win: ComposeWindow }) {
  const store = useComposeStore.getState();
  const subject = win.draft.subject.trim();
  const title = win.minimized && subject ? subject : TITLES[win.kind];

  // Autosave while there's something new (minimized too).
  useEffect(() => {
    if (win.loading) return;
    const timer = setInterval(
      () => void useComposeStore.getState().save(win.id, { quiet: true }),
      AUTOSAVE_MS,
    );
    return () => clearInterval(timer);
  }, [win.id, win.loading]);

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      if (!win.confirmingSend && !win.confirmingClose) store.requestSend(win.id);
    } else if (e.key === "Escape" && !e.defaultPrevented) {
      e.preventDefault();
      if (win.confirmingSend) store.cancelSend(win.id);
      else if (win.confirmingClose) store.cancelClose(win.id);
      else {
        // Leaving To, Cc or Bcc adds the address being typed; the key itself doesn't leave the field.
        if (e.target instanceof HTMLInputElement) {
          e.target.blur();
          e.target.focus();
        }
        store.requestClose(win.id);
      }
    }
  };

  // Stays while minimized: the signature can arrive meanwhile. In the same place below either header, so React keeps it.
  const form = !win.loading && (
    <div className="compose__form" hidden={win.minimized}>
      <ComposeForm win={win} />
    </div>
  );

  if (win.minimized) {
    return (
      <section
        className="compose compose--minimized"
        aria-label={title}
        data-compose-id={win.id}
        data-owns-keys=""
      >
        <header className="compose__header">
          <button
            type="button"
            className="compose__title compose__title--button"
            onClick={() => store.setMinimized(win.id, false)}
          >
            {title}
          </button>
          <IconButton
            size="sm"
            label="Close"
            icon={<X />}
            onClick={() => store.requestClose(win.id)}
          />
        </header>
        {form}
      </section>
    );
  }

  return (
    <section
      className="compose"
      aria-label={title}
      data-compose-id={win.id}
      data-owns-keys=""
      onKeyDown={onKeyDown}
      onPaste={(e) => {
        // The editor took it (an image pasted into the text).
        if (e.defaultPrevented) return;
        const files = pastedFiles(e.clipboardData);
        if (files.length === 0) return;
        e.preventDefault();
        void store.attachFiles(win.id, files);
      }}
    >
      <header className="compose__header">
        <span className="compose__title">{title}</span>
        <IconButton
          size="sm"
          label="Minimize"
          icon={<Minus />}
          onClick={() => store.setMinimized(win.id, true)}
        />
        <IconButton
          size="sm"
          label="Close"
          shortcut="escape"
          icon={<X />}
          onClick={() => store.requestClose(win.id)}
        />
      </header>

      {form || (
        <div className="compose__loading" aria-busy="true">
          <span className="compose__loading-text">Loading…</span>
        </div>
      )}

      {win.confirmingSend && (
        <ComposeConfirmation label="Send this message?" title="Send this message?">
          <Button variant="ghost" onClick={() => store.cancelSend(win.id)}>
            Keep editing
          </Button>
          <Button data-autofocus="" variant="primary" onClick={() => void store.send(win.id)}>
            Send
          </Button>
        </ComposeConfirmation>
      )}

      {win.confirmingClose && (
        <ComposeConfirmation label="Save draft or discard?" title="Save this message as a draft?">
          <Button data-autofocus="" variant="ghost" onClick={() => store.cancelClose(win.id)}>
            Keep editing
          </Button>
          <Button variant="danger" onClick={() => void store.discard(win.id)}>
            Discard
          </Button>
          <Button variant="primary" onClick={() => void store.saveAndClose(win.id)}>
            Save draft
          </Button>
        </ComposeConfirmation>
      )}
    </section>
  );
});

function ComposeConfirmation({
  label,
  title,
  children,
}: {
  label: string;
  title: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref);
  return (
    <div
      ref={ref}
      className="compose__confirm"
      role="alertdialog"
      aria-label={label}
      aria-modal="true"
      tabIndex={-1}
      onKeyDown={(e) => trapTab(e, ref.current)}
    >
      <p className="compose__confirm-title">{title}</p>
      <div className="compose__confirm-actions">{children}</div>
    </div>
  );
}

/** Whether a message from the account starts with its Gmail signature, and that or its addresses aren't known yet. */
function awaitsGmail(accountId: string, use: SignatureUse): boolean {
  const { gmail, forAccount } = useSignatures.getState();
  const { newMessages, replies } = forAccount(accountId);
  return (
    (use === "new" ? newMessages : replies) === "gmail" &&
    (gmail[accountId]?.html === undefined || !useSendAs.getState().lists[accountId])
  );
}

/** The fields, body and footer. Mounted once the message has loaded, so the editor starts from the saved body. */
function ComposeForm({ win }: { win: ComposeWindow }) {
  const store = useComposeStore.getState();
  const focusRequest = useComposeStore((s) =>
    s.focusRequest?.id === win.id ? s.focusRequest.seq : 0,
  );
  const accounts = useAccountStore((s) => s.accounts);
  const account = accounts.find((a) => a.id === win.accountId);
  const toRef = useRef<HTMLInputElement>(null);
  const suggest = useCallback(
    (query: string) => suggestContacts(win.accountId, query),
    [win.accountId],
  );
  const [showCc, setShowCc] = useState(win.draft.cc.length > 0);
  const [showBcc, setShowBcc] = useState(win.draft.bcc.length > 0);
  const [showQuote, setShowQuote] = useState(false);
  const [driveOpen, setDriveOpen] = useState(false);
  const [editorFocus, setEditorFocus] = useState(0);
  const { draft } = win;
  const confirming = win.confirmingSend || win.confirmingClose;
  const editorRef = useRef<ReturnType<typeof useComposeEditor>>(null);
  // Images pasted into the text go in where the cursor is, at once, shown from the bytes in hand while their files
  // are staged; other pasted files are attached.
  const files = useMemo<EditorFiles>(
    () => ({
      paste(pasted) {
        const compose = useComposeStore.getState();
        const others = pasted.filter((f) => !isInlineImageFile(f));
        if (others.length > 0) void compose.attachFiles(win.id, others);
        const images = pasted.filter(isInlineImageFile);
        if (images.length === 0) return;
        const { contentIds, failed } = compose.pasteImages(win.id, images);
        editorRef.current
          ?.chain()
          .insertContent(
            images.map((file, i) => ({
              type: "inlineImage",
              attrs: { src: cidSrc(contentIds[i]), alt: file.name || "image" },
            })),
          )
          .run();
        void failed.then((lost) => {
          // The store said why and took them out of the stored text; the open editor drops them too.
          const editor = editorRef.current;
          if (lost.length > 0 && editor && !editor.isDestroyed) removeImages(editor, lost);
        });
      },
      image: (contentId) =>
        inlineImageUrl(
          contentId,
          useComposeStore.getState().windows.find((w) => w.id === win.id)?.draft.attachments ?? [],
        ),
    }),
    [win.id],
  );
  const editor = useComposeEditor(
    draft.bodyHtml,
    (bodyHtml, fillIn) =>
      fillIn ? store.fillIn(win.id, { bodyHtml }) : store.update(win.id, { bodyHtml }),
    undefined,
    files,
    win.id,
  );
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);
  useEffect(() => {
    editor?.setEditable(!win.sending, false); // no update event: not an edit
  }, [editor, win.sending]);

  const fromAddress = draft.from?.address ?? null;
  const use: SignatureUse =
    win.kind === "new" || (win.kind === "draft" && !draft.inReplyTo) ? "new" : "reply";

  // The account's addresses, fetched once a session (every account's, for a new message's picker).
  const sendAsLists = useSendAs((s) => s.lists);
  useEffect(() => {
    const ids = win.kind === "new" ? accounts.map((a) => a.id) : [win.accountId];
    for (const id of ids) void useSendAs.getState().refreshOnce(id);
  }, [accounts, win.accountId, win.kind]);

  // A new message opened before its account's addresses were known starts from Gmail's default once they are.
  const accountDefault = sendAsLists[win.accountId]
    ? useSendAs.getState().defaultFrom(win.accountId)
    : null;
  // The address filled in that way, so the signature it brings is a fill-in too.
  const autoFrom = useRef<string | null>(null);
  useEffect(() => {
    if (win.kind === "new" && !win.draft.from && accountDefault) {
      autoFrom.current = accountDefault.address;
      store.fillIn(win.id, { from: accountDefault });
    }
    // oxlint-disable-next-line react/exhaustive-deps
  }, [accountDefault?.address, win.kind, win.id]);

  // A message opened before the account's Gmail signature or addresses (an alias has its own signature) were ever
  // fetched gets the right one when they arrive. `ComposeHost` fetches it at launch; here one that failed is tried again.
  useEffect(() => {
    const signatures = useSignatures.getState();
    if (signatures.gmail[win.accountId]?.error) void signatures.refreshGmailOnce(win.accountId);
  }, [win.accountId]);
  const gmailHtml = useSignatures((s) => s.gmail[win.accountId]?.html);
  const addresses = sendAsLists[win.accountId];
  const awaitingGmail = useRef(win.kind !== "draft" && awaitsGmail(win.accountId, use));
  // Whether a signature was picked from the menu: what arrives later no longer fills in over it.
  const pickedSignature = useRef(false);
  const filledIn = useRef(useSignatures.getState().signatureFor(win.accountId, use, fromAddress));
  useEffect(() => {
    if (!editor || !awaitingGmail.current || pickedSignature.current) return;
    if (addresses && gmailHtml !== undefined) awaitingGmail.current = false;
    const next = useSignatures.getState().signatureFor(win.accountId, use, fromAddress);
    if (next !== filledIn.current) replaceSignature(editor, next, { fillIn: true });
    filledIn.current = next;
    // oxlint-disable-next-line react/exhaustive-deps
  }, [editor, gmailHtml, addresses, win.accountId]);

  // Sending from another account or alias swaps in that address's signature (Gmail's has one per alias).
  const signedAs = useRef({ accountId: win.accountId, from: fromAddress });
  useEffect(() => {
    const was = signedAs.current;
    if (!editor || (was.accountId === win.accountId && sameAddress(was.from, fromAddress))) return;
    signedAs.current = { accountId: win.accountId, from: fromAddress };
    const signatures = useSignatures.getState();
    const next = signatures.signatureFor(win.accountId, use, fromAddress);
    // Gmail's default address arriving late only fills in its signature; a From the user picks is an edit.
    const filled = autoFrom.current !== null && sameAddress(autoFrom.current, fromAddress);
    autoFrom.current = null;
    if (filled && pickedSignature.current) return;
    const moved = was.accountId !== win.accountId;
    if (moved) {
      pickedSignature.current = false; // the other account's signature never stays
      awaitingGmail.current = awaitsGmail(win.accountId, use);
      filledIn.current = next;
    }
    if (moved || next !== signatures.signatureFor(was.accountId, use, was.from))
      replaceSignature(editor, next, { fillIn: filled });
  }, [editor, win.accountId, fromAddress, use]);

  // Focus: replies start in the body, new messages in To.
  useEffect(() => {
    if (!focusRequest || confirming) return;
    if (win.kind === "new" && draft.to.length === 0) toRef.current?.focus();
    // A counter the editor watches to take focus: an imperative signal, not derived state.
    // oxlint-disable-next-line react/set-state-in-effect
    else setEditorFocus((n) => n + 1);
    // Only a new request moves focus, not every edit.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [focusRequest]);

  // Addresses arriving in Cc or Bcc (a draft loading, Reply All) open their row. Set during
  // render, React's pattern for state that follows props, so the row shows in the same frame.
  if (draft.cc.length > 0 && !showCc) setShowCc(true);
  if (draft.bcc.length > 0 && !showBcc) setShowBcc(true);

  const sendLaterKey = useKeybinding(SEND_LATER_COMMAND);
  const sendOptions = (e: React.MouseEvent) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    void showContextMenu(
      [
        {
          id: "send-later",
          label: "Send later in Gmail…",
          shortcut: sendLaterKey,
          onSelect: () => void store.sendLater(win.id),
        },
      ],
      { x: rect.left, y: rect.bottom },
    );
  };

  const chooseSignature = (e: React.MouseEvent) => {
    if (!editor) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const available = useSignatures.getState().availableFor(win.accountId, fromAddress);
    // Read from the message, so a reopened draft, an undo or a From change shows what it really has.
    const current = signatureOf(editor);
    const inUse = available.find((o) => current !== null && sameSignature(o.html, current))?.key;
    const pick = (html: string | null) => {
      pickedSignature.current = true;
      replaceSignature(editor, html);
    };
    void showContextMenu(
      [
        {
          id: "sig:none",
          label: "No signature",
          checked: current === null,
          onSelect: () => pick(null),
        },
        ...available.map((o) => ({
          id: `sig:${o.key}`,
          label: o.label,
          checked: o.key === inUse,
          onSelect: () => pick(o.html),
        })),
        { type: "separator" },
        {
          id: "sig:manage",
          label: "Manage signatures…",
          onSelect: () => {
            if (!inMainWindow({ kind: "open-settings", page: "signatures" }))
              useSettingsStore.getState().openSettings("signatures");
          },
        },
      ],
      { x: rect.left, y: rect.top },
    );
  };

  const bytes = attachmentBytes(draft);
  // Images pasted into the text show there, not as files.
  const listed = draft.attachments.filter((a) => !isPastedImage(a));
  const overLimit = bytes > MAX_ATTACHMENT_BYTES;

  const pickFiles = async () => {
    const picked = await openFileDialog({ multiple: true, directory: false }).catch(() => null);
    const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
    void store.attachFiles(win.id, paths);
  };

  // Who it can be from: the account's addresses (its own and its send-as aliases), and for a new message every
  // account's. An account whose addresses aren't known yet offers its own.
  const fromChoices = (win.kind === "new" ? accounts : account ? [account] : []).flatMap((a) => {
    const list: SendAsAddress[] = sendAsLists[a.id] ?? [
      {
        email: a.email,
        name: a.displayName ?? null,
        isPrimary: true,
        isDefault: true,
        signature: null,
      },
    ];
    return list.map((address) => ({ accountId: a.id, address }));
  });
  const fromShown = fromAddress ?? accountDefault?.address ?? account?.email;
  const isCurrentFrom = (accountId: string, email: string) =>
    accountId === win.accountId && sameAddress(email, fromShown);

  const chooseFrom = (e: React.MouseEvent) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    void showContextMenu(
      fromChoices.map(({ accountId, address }) => ({
        id: `${accountId}:${address.email}`,
        label: address.name ? `${address.name} <${address.email}>` : address.email,
        checked: isCurrentFrom(accountId, address.email),
        onSelect: () => {
          if (accountId !== win.accountId) store.setAccount(win.id, accountId);
          store.setFrom(win.id, asFrom(address));
        },
      })),
      { x: rect.left, y: rect.bottom },
    );
  };

  // Sanitized when it is shown: most replies are sent without ever opening the quote.
  const quote = useMemo(
    () =>
      showQuote && draft.quoteHtml
        ? DOMPurify.sanitize(draft.quoteHtml, { WHOLE_DOCUMENT: false })
        : "",
    [showQuote, draft.quoteHtml],
  );

  // Keep the picker openable even with a single choice when it isn't the current sender (e.g. the
  // chosen account or alias was removed), so the user can move the message off it explicitly.
  const canChooseFrom =
    fromChoices.length > 1 ||
    fromChoices.some(({ accountId, address }) => !isCurrentFrom(accountId, address.email));
  const status = saveStatus(win);
  return (
    <>
      <div className="compose__fields">
        <div className="compose-field">
          <span className="compose-field__label">From</span>
          {canChooseFrom ? (
            <button
              type="button"
              className="compose-from"
              onClick={chooseFrom}
              disabled={win.sending}
            >
              <span className="compose-from__text">{fromShown ?? "Choose account"}</span>
              <ChevronDown aria-hidden="true" />
            </button>
          ) : (
            <span className="compose-from compose-from--static">
              <span className="compose-from__text">{fromShown}</span>
            </span>
          )}
        </div>
        <RecipientField
          ref={toRef}
          label="To"
          value={draft.to}
          onChange={(to) => store.update(win.id, { to })}
          suggest={suggest}
          trailing={
            <span className="compose-field__toggles">
              {!showCc && (
                <button type="button" className="compose-toggle" onClick={() => setShowCc(true)}>
                  Cc
                </button>
              )}
              {!showBcc && (
                <button type="button" className="compose-toggle" onClick={() => setShowBcc(true)}>
                  Bcc
                </button>
              )}
            </span>
          }
        />
        {showCc && (
          <RecipientField
            label="Cc"
            value={draft.cc}
            onChange={(cc) => store.update(win.id, { cc })}
            suggest={suggest}
          />
        )}
        {showBcc && (
          <RecipientField
            label="Bcc"
            value={draft.bcc}
            onChange={(bcc) => store.update(win.id, { bcc })}
            suggest={suggest}
          />
        )}
        <div className="compose-field">
          <label className="compose-field__label" htmlFor={`subject-${win.id}`}>
            Subject
          </label>
          <input
            id={`subject-${win.id}`}
            className="compose-field__input"
            value={draft.subject}
            onChange={(e) => store.update(win.id, { subject: e.target.value })}
            autoComplete="off"
          />
        </div>
      </div>

      <div className="compose__body">
        <EditorBody editor={editor} focusSeq={editorFocus} inert={confirming} />
        {draft.quoteHtml && (
          <div className="compose-quote">
            <button
              type="button"
              className="compose-quote__toggle"
              aria-expanded={showQuote}
              aria-label={showQuote ? "Hide quoted text" : "Show quoted text"}
              title={showQuote ? "Hide quoted text" : "Show quoted text"}
              onClick={() => setShowQuote((v) => !v)}
            >
              <MoreHorizontal aria-hidden="true" />
            </button>
            {showQuote && <HtmlBody html={quote} declaresDark={false} />}
          </div>
        )}
        {(listed.length > 0 || win.attaching > 0) && (
          <ul className="compose-attachments" aria-label="Attachments">
            {listed.map((a) => (
              <li key={a.id} className="compose-attachment">
                <Paperclip aria-hidden="true" className="compose-attachment__icon" />
                <span className="compose-attachment__name" title={a.filename}>
                  {a.filename}
                </span>
                <span className="compose-attachment__size">{formatSize(a.size)}</span>
                <button
                  type="button"
                  className="compose-attachment__remove"
                  aria-label={`Remove ${a.filename}`}
                  onClick={() => store.removeAttachment(win.id, a.id)}
                >
                  <X aria-hidden="true" />
                </button>
              </li>
            ))}
            {win.attaching > 0 && (
              <li className="compose-attachment compose-attachment--pending">
                Attaching {win.attaching === 1 ? "a file" : `${win.attaching} files`}…
              </li>
            )}
          </ul>
        )}
      </div>

      <EditorToolbar editor={editor} />

      {win.error && (
        <p className="compose__error" role="alert">
          {win.error}
        </p>
      )}

      <footer className="compose__footer">
        <span className="compose__send">
          <Button
            variant="primary"
            disabled={win.sending}
            onClick={() => store.requestSend(win.id)}
            title={`Send (${describeShortcut(SEND_SHORTCUT)})`}
          >
            {win.sending ? "Sending…" : "Send"}
          </Button>
          <Button
            variant="primary"
            disabled={win.sending}
            icon={<ChevronDown aria-hidden="true" />}
            aria-label="Send options"
            title="Send later"
            onClick={sendOptions}
          />
        </span>
        <IconButton label="Attach files" icon={<Paperclip />} onClick={() => void pickFiles()} />
        <IconButton
          label="Attach from Google Drive"
          icon={<HardDrive />}
          disabled={win.sending || !editor}
          onClick={() => setDriveOpen(true)}
        />
        <EmojiButton editor={editor} disabled={win.sending || !editor} />
        <IconButton
          label="Change signature"
          icon={<PenLine />}
          disabled={win.sending || !editor}
          onClick={chooseSignature}
        />
        <ModComposeActions win={win} editor={editor} disabled={win.sending || !editor} />
        {bytes > 0 && (
          <span
            className={cx("compose__size", overLimit && "compose__size--over")}
            title="Gmail allows 25 MB of attachments per message"
          >
            {formatSize(bytes)} of 25 MB
          </span>
        )}
        <span
          className={cx("compose__status", status === "Not saved" && "compose__status--failed")}
          aria-live="polite"
          title={status === "Not saved" ? (win.saveError ?? undefined) : undefined}
        >
          {status}
        </span>
        <IconButton
          label="Discard draft"
          icon={<Trash2 />}
          onClick={() => void store.discard(win.id)}
        />
      </footer>
      {driveOpen && (
        <DriveDialog
          key={win.accountId}
          accountId={win.accountId}
          onClose={() => setDriveOpen(false)}
          onPick={(files) => {
            // TipTap text nodes escape file names, including markup, and preserve the selection.
            editor
              ?.chain()
              .focus()
              .insertContent(
                files.map((file) => ({
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: file.name,
                      marks: [{ type: "link", attrs: { href: driveFileUrl(file) } }],
                    },
                  ],
                })),
              )
              .run();
          }}
        />
      )}
    </>
  );
}
