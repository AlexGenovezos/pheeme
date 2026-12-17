// Standalone window showing a single conversation: its toolbar, messages, reply/forward compose dock,
// and the overlays reachable from a conversation (labels, attachments, show original, print, speed read).
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { lazy, useEffect, useMemo, useRef } from "react";
import { AddFromFileHost } from "../calendar/AddFromFile";
import { LazyDialog, surfaceLoader } from "../components/ui/ErrorBoundary";
import { toast, ToastProvider } from "../components/ui/Toast";
import { ComposeHost } from "../compose/ComposeHost";
import { useComposeStore } from "../compose/composeStore";
import { rereadComposeSettings } from "../compose/composeSettings";
import { releaseSends } from "../compose/sending";
import { FORWARD_AS_ATTACHMENT_COMMAND } from "../compose/respond";
import { useSignatures } from "../compose/signatures";
import { PersonHost } from "../contacts/PersonPanel";
import { useFilterEditorStore } from "../filters/editorStore";
import { FILTER_LIKE_THESE_COMMAND, filterMessagesLikeThese } from "../filters/likeThese";
import { DEFAULT_KEYS } from "../keyboard/defaultKeys";
import type { Command } from "../keyboard/registry";
import { useCommands, useGlobalShortcuts } from "../keyboard/useCommands";
import { ColorPopoverHost } from "../labels/ColorPopover";
import { LabelDialogHost } from "../labels/LabelDialog";
import { LabelPickerHost } from "../labels/LabelPicker";
import { createSubscriptionScope } from "../lib/subscriptions";
import { ACCOUNT_REMOVED_EVENT, listen, SAVE_DRAFTS_EVENT, SAVED_DRAFTS_EVENT } from "../lib/tauri";
import { isTauri } from "../preview/runtime";
import { overlayTitleBar } from "../shell/chrome";
import { ContextMenuHost } from "../shell/ContextMenuHost";
import { ViewPane } from "../shell/ViewPane";
import { SpeedReaderHost } from "../speedread/SpeedReader";
import { speedReadOpenConversation } from "../speedread/open";
import { useAccountStore } from "../store/accountStore";
import { useLabelStore } from "../store/labelStore";
import { useMailStore } from "../store/mailStore";
import { useThreadStore } from "../store/threadStore";
import { useUiStore } from "../store/uiStore";
import { revealThreadWindow } from "../theme/nativeWindow";
import {
  archiveSlotAction,
  forwardConversationsAsAttachment,
  labelMenuAnchor,
  openLabelMenu,
  openMoveMenu,
  reportSpam,
  respond,
  setImportant,
  setRead,
  toggleStar,
  trash,
} from "./actions";
import { apply, readChange } from "./change";
import { CategoryMoveHost } from "./CategoryMoveDialog";
import { COPY_CODE_COMMAND, COPY_CODE_SHORTCUT, copyOpenConversationCode } from "./CodeCard";
import { threadKey } from "./mailboxes";
import { SHOW_ORIGINAL_COMMAND, showOriginalOfOpenConversation } from "./original";
import { OriginalHost } from "./OriginalDialog";
import { usePreviewStore } from "./preview/previewStore";
import { PRINT_COMMAND, printOpenConversation } from "./print";
import { type ThreadWindowTarget, useNativeContextMenuOnly } from "./window";
import { UnsubscribeDialogHost } from "./UnsubscribeDialog";
import { UNSUBSCRIBE_COMMAND, unsubscribeOpenConversation } from "./unsubscribe";
import "../shell/shell.css";

const AttachmentPreview = lazy(
  surfaceLoader(() =>
    import("./preview/AttachmentPreview").then(({ AttachmentPreview }) => ({
      default: AttachmentPreview,
    })),
  ),
);
const FilterEditorHost = lazy(
  surfaceLoader(() =>
    import("../filters/FilterEditor").then(({ FilterEditorHost }) => ({
      default: FilterEditorHost,
    })),
  ),
);

/** Conversation-scoped commands for a detached thread window. */
function useThreadWindowCommands() {
  const commands = useMemo<Command[]>(
    () => [
      {
        id: "conversation.archive",
        title: "Archive",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.archive"],
        run: () => void archiveSlotAction(),
      },
      {
        id: "conversation.delete",
        title: "Delete",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.delete"],
        run: () => void trash(),
      },
      {
        id: "conversation.report-spam",
        title: "Report spam",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.report-spam"],
        run: () => void reportSpam(),
      },
      {
        id: "conversation.star",
        title: "Star or unstar",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.star"],
        run: () => void toggleStar(),
      },
      {
        id: "conversation.mark-unread",
        title: "Mark as unread",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.mark-unread"],
        run: () => void setRead(false),
      },
      {
        id: "conversation.mark-read",
        title: "Mark as read",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.mark-read"],
        run: () => void setRead(true),
      },
      {
        id: "conversation.mark-important",
        title: "Mark as important",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.mark-important"],
        run: () => void setImportant(true),
      },
      {
        id: "conversation.mark-important-alt",
        title: "Mark as important (alternate key)",
        group: "Conversation",
        shortcut: "=",
        hidden: true,
        run: () => void setImportant(true),
      },
      {
        id: "conversation.mark-not-important",
        title: "Mark as not important",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.mark-not-important"],
        run: () => void setImportant(false),
      },
      {
        id: "conversation.labels",
        title: "Label as…",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.labels"],
        run: () => void openLabelMenu(labelMenuAnchor()),
      },
      {
        id: "conversation.move",
        title: "Move to…",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.move"],
        run: () => openMoveMenu(labelMenuAnchor()),
      },
      {
        id: "conversation.reply",
        title: "Reply",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.reply"],
        run: () => void respond("reply"),
      },
      {
        id: "conversation.reply-all",
        title: "Reply all",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.reply-all"],
        run: () => void respond("replyAll"),
      },
      {
        id: "conversation.forward",
        title: "Forward",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.forward"],
        run: () => void respond("forward"),
      },
      {
        id: FORWARD_AS_ATTACHMENT_COMMAND,
        title: "Forward as attachment",
        group: "Conversation",
        run: () => void forwardConversationsAsAttachment(),
      },
      {
        id: COPY_CODE_COMMAND,
        title: "Copy verification code",
        group: "Conversation",
        shortcut: COPY_CODE_SHORTCUT,
        run: () => void copyOpenConversationCode(),
      },
      {
        id: PRINT_COMMAND,
        title: "Print conversation",
        group: "Conversation",
        shortcut: DEFAULT_KEYS[PRINT_COMMAND],
        run: () => void printOpenConversation(),
      },
      {
        id: "conversation.speed-read",
        title: "Speed read",
        group: "Conversation",
        shortcut: DEFAULT_KEYS["conversation.speed-read"],
        run: speedReadOpenConversation,
      },
      {
        id: UNSUBSCRIBE_COMMAND,
        title: "Unsubscribe from sender…",
        group: "Conversation",
        run: () => void unsubscribeOpenConversation(),
      },
      {
        id: SHOW_ORIGINAL_COMMAND,
        title: "Show original",
        group: "Conversation",
        run: () => void showOriginalOfOpenConversation(),
      },
      {
        id: FILTER_LIKE_THESE_COMMAND,
        title: "Filter messages like these",
        group: "Conversation",
        run: () => void filterMessagesLikeThese(),
      },
      {
        id: "window.close",
        title: "Close window",
        group: "General",
        shortcut: "mod+w",
        global: true,
        run: () => {
          if (isTauri()) void getCurrentWindow().close();
          else window.close();
        },
      },
    ],
    [],
  );
  useCommands(commands);
}

/** Overlays reachable from inside a conversation window. */
function ThreadWindowOverlays() {
  const filterEditor = useFilterEditorStore((s) => s.editor !== null);
  const attachment = usePreviewStore((s) => s.session !== null);
  return (
    <>
      {filterEditor && (
        <LazyDialog
          title="Couldn't open the filter editor"
          loadingTitle="Opening the filter editor…"
          onClose={useFilterEditorStore.getState().close}
        >
          <FilterEditorHost />
        </LazyDialog>
      )}
      {attachment && (
        <LazyDialog
          title="Couldn't preview the attachment"
          loadingTitle="Opening the preview…"
          onClose={usePreviewStore.getState().close}
        >
          <AttachmentPreview />
        </LazyDialog>
      )}
    </>
  );
}

/** After a draft couldn't be saved, how long a second close (or quit) leaves without it. */
const CLOSE_PASS_MS = 30_000;

/**
 * Save the messages being written in this window (on close, after files still downloading into them land); when
 * one can't be, say so and keep the window.
 */
async function saveHere(closing = false): Promise<boolean> {
  const saved = await useComposeStore
    .getState()
    .saveAll({ waitForFiles: closing })
    .catch(() => false);
  if (!saved)
    toast({
      title: "A draft couldn't be saved",
      description: "This window stays open. Close it again to leave without saving the draft.",
      tone: "danger",
      duration: 0,
    });
  return saved;
}

export function ThreadWindow({ target }: { target: ThreadWindowTarget }) {
  const key = threadKey(target.accountId, target.threadId);
  const accounts = useAccountStore((s) => s.accounts);
  const loaded = useAccountStore((s) => s.loaded);
  const loadAccounts = useAccountStore((s) => s.load);
  const summary = useThreadStore((s) => s.details.get(key)?.thread);
  const autoMarkedRef = useRef<string | null>(null);

  useGlobalShortcuts();
  useThreadWindowCommands();
  useNativeContextMenuOnly();

  // Load accounts and pin the UI store to this conversation (without persisting to localStorage).
  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    useUiStore.setState({
      openThread: key,
      readingPane: true,
      checked: [],
      cursor: null,
      anchor: null,
      mailbox: { accountId: target.accountId, labelId: "ALL" },
    });
    void useThreadStore.getState().load(key);
  }, [key, target.accountId]);

  // Keep the single-row mailStore mirror and mailbox context (SPAM/TRASH/ALL) synced with the loaded summary
  // so ViewPane's toolbar, archive slot, and mutations all know the conversation's live flags.
  // Depending on `summary` (rather than `detail`) avoids clobbering optimistic row patches when `patchDetail`
  // updates only `detail.messages`.
  useEffect(() => {
    if (!summary) return;
    useMailStore.setState({ threads: [summary] });
    const labelId = summary.systemLabelIds.includes("SPAM")
      ? "SPAM"
      : summary.systemLabelIds.includes("TRASH")
        ? "TRASH"
        : "ALL";
    useUiStore.setState({ mailbox: { accountId: summary.accountId, labelId } });

    const title = summary.subject?.trim() || "(no subject)";
    document.title = title;
    if (isTauri()) {
      void getCurrentWindow()
        .setTitle(title)
        .catch(() => undefined);
    }

    // Opening an unread conversation via "Open in new window" marks it read quietly once its detail is cached.
    if (autoMarkedRef.current !== key) {
      autoMarkedRef.current = key;
      if (summary.unread) void apply([key], readChange(true));
    }
  }, [summary, key]);

  // Load labels and signatures for the connected accounts.
  const accountIds = accounts.map((a) => a.id).join("\n");
  useEffect(() => {
    const ids = accountIds ? accountIds.split("\n") : [];
    if (ids.length === 0) return;
    void useLabelStore.getState().load(ids);
    void useSignatures.getState().loadSaved(ids);
  }, [accountIds]);

  // Subscribe to backend events so changes from either window stay in sync.
  useEffect(() => {
    const scope = createSubscriptionScope();
    const log = (err: unknown) => console.warn("thread window event listener failed", err);
    scope.add((signal) => useAccountStore.getState().subscribe(signal)).catch(log);
    scope.add((signal) => useThreadStore.getState().subscribe(signal)).catch(log);
    scope.add((signal) => useLabelStore.getState().subscribe(signal)).catch(log);
    // Only this window's own sends: the main window tells about the rest, and about rejected changes.
    scope.add(() => useComposeStore.getState().subscribe(false)).catch(log);
    // Quitting, or an update restarting: the main window asks for what's being written here too.
    scope
      .add(() =>
        listen(SAVE_DRAFTS_EVENT, ({ payload: request }) => {
          const window = isTauri() ? getCurrentWindow().label : "";
          void saveHere().then((saved) =>
            emit(SAVED_DRAFTS_EVENT, { request, window, saved }).catch(log),
          );
        }),
      )
      .catch(log);
    return scope.dispose;
  }, []);

  // An account removed in the main window: the From picker forgets it, and this window closes if its
  // conversation was that account's (through the close request, so drafts save and sends are handed back).
  useEffect(() => {
    if (!isTauri()) return;
    const scope = createSubscriptionScope();
    scope
      .add(() =>
        listen(ACCOUNT_REMOVED_EVENT, ({ payload }) => {
          void useAccountStore.getState().load();
          if (payload === target.accountId) void getCurrentWindow().close();
        }),
      )
      .catch((err) => console.warn("account listener failed", err));
    return scope.dispose;
  }, [target.accountId]);

  // Compose choices and signatures changed in Settings (in the main window) apply here from the next
  // time it's used.
  useEffect(() => {
    const reread = () => {
      rereadComposeSettings();
      void useSignatures.getState().loadSaved(useAccountStore.getState().accounts.map((a) => a.id));
    };
    window.addEventListener("focus", reread);
    return () => window.removeEventListener("focus", reread);
  }, []);

  // Save any open reply/forward drafts docked in this window before closing it.
  useEffect(() => {
    if (!isTauri()) return;
    const win = getCurrentWindow();
    let saving = false;
    // After a failed save, a second close within CLOSE_PASS_MS leaves without it (as quitting does).
    let pass = false;
    let passTimer: number | undefined;
    const scope = createSubscriptionScope();
    scope
      .add(() =>
        win.onCloseRequested(async (event) => {
          if (pass || useComposeStore.getState().windows.length === 0) {
            await releaseSends();
            return;
          }
          event.preventDefault();
          if (saving) return;
          saving = true;
          const before = new Set(useComposeStore.getState().windows.map((w) => w.id));
          const saved = await saveHere(true);
          saving = false;
          // A panel that came up meanwhile (a send Gmail refused) wasn't saved: the window stays for
          // it, and the next close saves it too.
          if (useComposeStore.getState().windows.some((w) => !before.has(w.id))) return;
          pass = true;
          if (saved) {
            await releaseSends();
            await win.destroy();
            return;
          }
          window.clearTimeout(passTimer);
          passTimer = window.setTimeout(() => (pass = false), CLOSE_PASS_MS);
        }),
      )
      .catch((err) => console.warn("close listener failed", err));
    return () => {
      window.clearTimeout(passTimer);
      scope.dispose();
    };
  }, []);

  // Show the window once initial accounts have loaded (Rust also has a 3s fallback).
  useEffect(() => {
    if (loaded && isTauri()) revealThreadWindow();
  }, [loaded]);

  return (
    <ToastProvider>
      <div className="thread-window" data-overlay-titlebar={overlayTitleBar || undefined}>
        <ViewPane standalone />
        <LabelPickerHost />
        <CategoryMoveHost />
        <LabelDialogHost />
        <UnsubscribeDialogHost />
        <ColorPopoverHost />
        <OriginalHost />
      </div>
      <ComposeHost />
      <ThreadWindowOverlays />
      <AddFromFileHost />
      <PersonHost />
      <ContextMenuHost />
      <SpeedReaderHost />
    </ToastProvider>
  );
}
