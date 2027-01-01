// The messages being written. Each open compose panel is a `ComposeWindow`; sends that left a panel are tracked
// until Gmail confirms them, so Undo and a refused send can bring the message back exactly as it was.
import { create } from "zustand";
import { toast, toastError } from "../components/ui/Toast";
import {
  type ComposeDraft,
  type ComposeMode,
  composeTemplate,
  type EmailAddress,
  deleteDraft,
  forwardAsAttachment,
  openExternal,
  openDraft,
  saveConversationWindowDrafts,
  saveDraft,
  sendEmail,
  type StagedAttachment,
  toCommandError,
} from "../lib/tauri";
import { useAccountStore } from "../store/accountStore";
import { useComposeSettings } from "./composeSettings";
import { emptyDraft, isBlank, sendProblem } from "./draft";
import { claimDraft, releaseDraft, transferDraft, resetDraftOwnersForTests } from "./draftOwners";
import { DraftLedger } from "./draftLedger";
import {
  newContentId,
  outgoingDraft,
  stagedImage,
  stagingImage,
  withoutImages,
} from "./inlineImages";
import {
  checkFailedSends,
  dropStaged,
  listenSendStatus,
  type SendingHost,
  trackSend,
  __resetSendingForTests,
} from "./sending";
import { useSendAs } from "./sendAs";
import { flushAllBodies, flushBody } from "./pendingBody";
import { bodyWithSignature, useSignatures } from "./signatures";
import { type AttachSource, isDownload, PendingStaging, stage } from "./staging";

export type ComposeKind = "new" | ComposeMode | "draft";

export interface ComposeWindow {
  id: number;
  accountId: string;
  kind: ComposeKind;
  draft: ComposeDraft;
  /** Waiting for the reply template or the saved draft. */
  loading: boolean;
  /** Bumped by every edit; equal to `savedVersion` when nothing is unsaved. */
  version: number;
  savedVersion: number;
  saving: boolean;
  /** When the draft last reached Gmail (Unix ms). */
  savedAt: number | null;
  /** Why the last save (autosave included) didn't reach Gmail; `null` once one does. */
  saveError: string | null;
  sending: boolean;
  /** Files being read into staging. */
  attaching: number;
  /** Shown above the footer until the next edit. */
  error: string | null;
  minimized: boolean;
  /** Asking "Save draft or discard?". */
  confirmingClose: boolean;
  /** Asking "Send this message?" (Settings › Compose › Confirm before sending). */
  confirmingSend: boolean;
}

/** Panels side by side before the oldest has to be closed. */
export const MAX_WINDOWS = 3;
export const AUTOSAVE_MS = 30_000;

/**
 * Gmail's Drafts on the web, signed in as `email`, where Send later hands the saved draft (on top, the newest)
 * over to Gmail's own Schedule send. Not a link to the draft itself: Gmail web names drafts in `#drafts?compose=`
 * by its own token, and the API's message id there opens a blank message instead.
 */
export const gmailDraftsUrl = (email: string) =>
  `https://mail.google.com/mail/u/${encodeURIComponent(email)}/#drafts`;

/** The answer: `true` when nothing is left unsaved, `false` when a save failed (the app then stays open). */
export const SAVED_BEFORE_EXIT_EVENT = "compose:saved_before_exit";

/** The palette command (registered by `ComposeHost`) behind the Send menu's Send later. */
export const SEND_LATER_COMMAND = "compose.sendLater";

interface ComposeState {
  windows: ComposeWindow[];
  /**
   * Drafts `sendDraft` is reading or has queued (`account/message`): their card's buttons wait, so a second
   * click doesn't send twice. Undo or a refused send gives the draft back; a sent one stays (it's gone).
   */
  sendingDrafts: string[];
  /** Start a new message from `accountId`. */
  compose(accountId: string, initial?: Partial<ComposeDraft>): number;
  /** Reply, Reply all or Forward `messageId`. */
  respond(accountId: string, messageId: string, mode: ComposeMode): Promise<void>;
  /**
   * Forward as attachment: a new message from `accountId` with every message of `threadIds` and each of
   * `messageIds` attached as an `.eml` file.
   */
  forwardAsAttachment(
    accountId: string,
    sources: { threadIds?: string[]; messageIds?: string[] },
  ): Promise<void>;
  /** Edit a saved draft (the message in Drafts). */
  editDraft(accountId: string, messageId: string): Promise<void>;
  /**
   * Send a saved draft as it is, without opening it: the same send as a panel's (Undo, a refused send coming
   * back in a panel). A draft that can't go yet, or "Confirm before sending", opens it in a panel instead; one
   * already open in a panel sends from there.
   */
  sendDraft(accountId: string, messageId: string): Promise<void>;
  update(id: number, change: Partial<ComposeDraft>): void;
  /**
   * Fill in what the message would have started with had it been known (Gmail's default address, a signature
   * fetched late). Not an edit of the user's: a message nobody has touched stays untouched, with nothing to save.
   */
  fillIn(id: number, change: Partial<ComposeDraft>): void;
  /** Change who a new message is from. A draft already saved in the old account is removed from it. */
  setAccount(id: number, accountId: string): void;
  /** Send from another of the account's addresses (a send-as alias). */
  setFrom(id: number, from: EmailAddress): void;
  /** Attach files: paths the user picked or dropped, files from a paste or drop, or links to download. */
  attachFiles(id: number, sources: AttachSource[]): Promise<void>;
  /**
   * Images pasted into the text: names each with a Content-ID for the editor to put in at once (`contentIds`, in
   * order) and stages their files. A file that can't be staged takes its image back out of the stored text, and
   * `failed` resolves to those ids for the editor to do the same. A save waits for the staging.
   */
  pasteImages(id: number, files: File[]): { contentIds: string[]; failed: Promise<string[]> };
  removeAttachment(id: number, attachmentId: string): void;
  /** Save to Gmail Drafts now (autosave passes `quiet`, which keeps failures off the toasts). */
  save(id: number, opts?: { quiet?: boolean }): Promise<boolean>;
  /**
   * Save every open message before the app quits or restarts. False when a save failed or a draft card
   * send needs attention.
   */
  /** `waitForFiles`: first let files still downloading into a panel land (closing a window; quitting doesn't wait). */
  saveAll(options?: { focusOnFailure?: boolean; waitForFiles?: boolean }): Promise<boolean>;
  send(id: number): Promise<void>;
  /**
   * Send later: save the message to Gmail Drafts now, close the panel and open the draft in Gmail on the web,
   * where Gmail's Schedule send picks the time. Pheeme keeps no schedule of its own.
   */
  sendLater(id: number): Promise<void>;
  /** Send, or ask first when "Confirm before sending" is on. */
  requestSend(id: number): void;
  cancelSend(id: number): void;
  /** Close: quietly when nothing is unsaved, else ask. */
  requestClose(id: number): void;
  cancelClose(id: number): void;
  /** "Save draft" from the close prompt. */
  saveAndClose(id: number): Promise<void>;
  discard(id: number): Promise<void>;
  setMinimized(id: number, minimized: boolean): void;
  /** Bring a panel back up and ask it to take focus. */
  focus(id: number): void;
  /** Bumped by `focus`; panels watch it. */
  focusRequest: { id: number; seq: number } | null;
  /**
   * Once per session per account: tell the user about sends still in the outbox that Gmail refused or never
   * confirmed, which no panel remembers after a restart.
   */
  checkFailedSends(accountId: string): Promise<void>;
  /** Listen for send outcomes. Resolves to the unlisten fn. */
  /** `untracked`: also tell about failed sends no window tracks (the main window only). */
  subscribe(untracked?: boolean): Promise<() => void>;
}

let nextId = 1;
let focusSeq = 0;
/** Each window's pasted images and files being staged: a save waits, so it never keeps a `cid:` without its image. */
const pastes = new PendingStaging();
/**
 * Each window's dropped links being downloaded, which can take a while: closing waits for them (Save and close keeps
 * the file), but other saves don't, so quitting never waits on a download.
 */
const downloads = new PendingStaging();
/** Each window's save in flight, so a send or a second save waits for it. */
const saves = new Map<number, Promise<boolean>>();
/** Sends being handed to the outbox, by panel: quitting waits for them. */
const sends = new Map<number, Promise<void>>();
/** Only until the outbox takes the send. The card stays disabled after that, until Undo or a refusal. */
const draftSends = new Set<Promise<boolean>>();

/** The Gmail drafts each window has been. */
const drafts = new DraftLedger();
/** The Drafts messages each queued send carries (held in `sendingDrafts`), until it comes back to a panel. */
const queuedDrafts = new WeakMap<ComposeWindow, string[]>();

/**
 * A card can still need confirmation or fail to open, with no panel for a close to see yet.
 * A slow read keeps its place even if this close times out: retrying mustn't queue it twice.
 */
export async function finishDraftSends(): Promise<boolean> {
  if (!draftSends.size) return true;
  return withinSaveDeadline(
    Promise.all(draftSends).then((results) => results.every(Boolean) && draftSends.size === 0),
  );
}

export const useComposeStore = create<ComposeState>((set, get) => {
  const find = (id: number) => get().windows.find((w) => w.id === id);
  const patch = (id: number, change: Partial<ComposeWindow>) =>
    set((s) => ({ windows: s.windows.map((w) => (w.id === id ? { ...w, ...change } : w)) }));
  const remove = (id: number, keepClaim = false) => {
    if (!keepClaim) releaseDraft(id);
    saves.delete(id);
    sends.delete(id);
    drafts.close(id);
    set((s) => ({ windows: s.windows.filter((w) => w.id !== id) }));
  };
  /** A user edit. Ignored while sending: the message already went to the outbox as it was. */
  const edit = (id: number, change: (w: ComposeWindow) => Partial<ComposeWindow>) =>
    set((s) => ({
      windows: s.windows.map((w) =>
        w.id === id && !w.sending ? { ...w, ...change(w), version: w.version + 1, error: null } : w,
      ),
    }));

  /** What goes to Gmail: the message as it stands, with its own signature cleaned (the sanitizer loads when one is there). */
  const outgoing = async (d: ComposeDraft) => {
    const out = outgoingDraft(d);
    if (!out.bodyHtml.includes("gmail_signature")) return out;
    const { cleanBodySignature } = await import("./signatureClean");
    return { ...out, bodyHtml: cleanBodySignature(out.bodyHtml) };
  };

  /** Stage files into a panel's attachments (with `contentIds`: images pasted into the text). */
  const addStaged = async (
    id: number,
    sources: AttachSource[],
    contentIds: string[] = [],
  ): Promise<StagedAttachment[]> => {
    if (sources.length === 0 || find(id)?.sending) return [];
    set((s) => ({
      windows: s.windows.map((w) =>
        w.id === id ? { ...w, attaching: w.attaching + sources.length } : w,
      ),
    }));
    const results = await Promise.allSettled(
      sources.map((source, i) => stage(source, contentIds[i] ?? null)),
    );
    const staged = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (!find(id)) {
      dropStaged(staged);
      return [];
    }
    set((s) => ({
      windows: s.windows.map((w) =>
        w.id === id
          ? {
              ...w,
              attaching: Math.max(0, w.attaching - sources.length),
              draft: { ...w.draft, attachments: [...w.draft.attachments, ...staged] },
              version: staged.length > 0 ? w.version + 1 : w.version,
            }
          : w,
      ),
    }));
    if (failed) toastError(failed.reason);
    return staged;
  };

  /** Make room and add a panel; returns its id, or `null` when the limit says no. */
  const open = (win: Omit<ComposeWindow, "id">, force = false): number | null => {
    if (!force && get().windows.length >= MAX_WINDOWS) {
      toast({
        title: "Too many messages open",
        description: "Send or close one first.",
      });
      return null;
    }
    const id = nextId++;
    set((s) => ({
      windows: [...s.windows.map((w) => ({ ...w, minimized: true })), { ...win, id }],
      focusRequest: { id, seq: ++focusSeq },
    }));
    return id;
  };

  const blank = (accountId: string, kind: ComposeKind, draft: ComposeDraft, loading: boolean) => ({
    accountId,
    kind,
    draft,
    loading,
    version: 0,
    savedVersion: 0,
    saving: false,
    savedAt: null,
    saveError: null,
    sending: false,
    attaching: 0,
    error: null,
    minimized: false,
    confirmingClose: false,
    confirmingSend: false,
  });

  /** A panel already open for this conversation or draft. */
  const existing = (accountId: string, test: (d: ComposeDraft) => boolean) =>
    get().windows.find((w) => w.accountId === accountId && !w.loading && test(w.draft));

  /** Put a message back into a panel (after Undo or a refused send); returns the panel's id. */
  const reopen = (win: ComposeWindow, error: string | null, ask = false): number => {
    // Past the panel limit if need be: this message exists nowhere else.
    const id = open(
      {
        ...win,
        sending: false,
        saving: false,
        error,
        confirmingClose: false,
        confirmingSend: ask,
      },
      true,
    )!;
    transferDraft(win.id, id);
    return id;
  };

  const draftKeys = (accountId: string, messageIds: string[]) =>
    messageIds.map((m) => `${accountId}/${m}`);
  const holdDrafts = (keys: string[]) =>
    set((s) => ({ sendingDrafts: [...new Set([...s.sendingDrafts, ...keys])] }));
  const releaseDrafts = (keys: string[]) =>
    set((s) => ({ sendingDrafts: s.sendingDrafts.filter((k) => !keys.includes(k)) }));
  /** A queued send's drafts: their cards wait until it comes back. */
  const queuedFrom = (win: ComposeWindow, messageIds: string[]) => {
    queuedDrafts.set(win, messageIds);
    holdDrafts(draftKeys(win.accountId, messageIds));
  };
  /** Bring a send back into a panel, which its drafts' cards then send or edit. */
  const host: SendingHost = {
    reopen: (win, error) => {
      const messageIds = queuedDrafts.get(win) ?? [];
      releaseDrafts(draftKeys(win.accountId, messageIds));
      const id = reopen(win, error);
      for (const m of messageIds) drafts.noteMessage(id, m);
    },
    editDraft: (accountId, messageId) => get().editDraft(accountId, messageId),
  };

  /** Close a panel for good and drop the staged files nothing will read again. */
  const dispose = (id: number, attachments: ComposeDraft["attachments"]) => {
    remove(id);
    dropStaged(attachments);
  };

  /** The reason the panel's message can't be sent yet: files still being read, else `sendProblem`. */
  const attachingProblem = (w: ComposeWindow) =>
    w.attaching > 0 ? "Wait for the attachments to finish." : null;
  /** Show why the message can't be sent yet in its panel and say so; `false` when it can go. */
  const refuseUnready = (w: ComposeWindow, extra: Partial<ComposeWindow> = {}): boolean => {
    const problem = attachingProblem(w) ?? sendProblem(w.draft);
    if (problem) patch(w.id, { error: problem, ...extra });
    return problem !== null;
  };

  /**
   * Save until nothing is unsaved: edits made while a save is out need a save of their own. Resolves to the panel
   * afterwards (`null` if it closed), or `false` when a save failed. Only panels `saveable` says yes to are saved.
   */
  const saveUntilClean = async (
    id: number,
    saveable: (w: ComposeWindow) => boolean = () => true,
  ): Promise<ComposeWindow | null | false> => {
    // A file being staged changes the message only once it's in (quick: no downloads here).
    await pastes.settled(id);
    flushBody(id);
    let win = find(id);
    while (win && saveable(win) && win.version !== win.savedVersion) {
      if (!(await get().save(id))) return false;
      // Typed or attached while that save was out: hand it over before judging whether anything is left to save.
      await pastes.settled(id);
      flushBody(id);
      win = find(id);
    }
    return win ?? null;
  };

  return {
    windows: [],
    sendingDrafts: [],
    focusRequest: null,

    compose(accountId, initial) {
      const from = initial?.from ?? useSendAs.getState().defaultFrom(accountId);
      const bodyHtml = bodyWithSignature(
        useSignatures.getState().signatureFor(accountId, "new", from?.address),
      );
      return (
        open(blank(accountId, "new", { ...emptyDraft(), from, bodyHtml, ...initial }, false)) ?? -1
      );
    },

    async respond(accountId, messageId, mode) {
      const id = open(blank(accountId, mode, emptyDraft(), true));
      if (id === null) return;
      try {
        const signatures = useSignatures.getState();
        const sendAs = useSendAs.getState();
        // Wait for a first fetch of the Gmail signature and the account's addresses (an alias has its own
        // signature), never a refresh of ones already known.
        const fetching = signatures.refreshGmailOnce(accountId);
        const known = signatures.gmail[accountId]?.html !== undefined;
        const fetchingAddresses = sendAs.refreshOnce(accountId);
        const knownAddresses = sendAs.lists[accountId] !== undefined;
        const [draft] = await Promise.all([
          composeTemplate(accountId, messageId, mode),
          known ? null : fetching,
          knownAddresses ? null : fetchingAddresses,
        ]);
        if (!find(id)) return dropStaged(draft.attachments); // closed while loading
        draft.bodyHtml = bodyWithSignature(
          useSignatures.getState().signatureFor(accountId, "reply", draft.from?.address),
        );
        patch(id, { draft, loading: false });
        get().focus(id);
      } catch (e) {
        remove(id);
        toastError(e);
      }
    },

    async forwardAsAttachment(accountId, sources) {
      const id = open(blank(accountId, "new", emptyDraft(), true));
      if (id === null) return;
      try {
        const draft = await forwardAsAttachment(accountId, sources);
        const win = find(id);
        if (!win) return dropStaged(draft.attachments); // closed while loading
        // A new message like any other: Gmail's default address and the new-message signature.
        const from = win.draft.from ?? useSendAs.getState().defaultFrom(win.accountId);
        draft.from = from;
        draft.bodyHtml = bodyWithSignature(
          useSignatures.getState().signatureFor(win.accountId, "new", from?.address),
        );
        patch(id, { draft, loading: false });
        get().focus(id);
      } catch (e) {
        remove(id);
        toastError(e);
      }
    },

    async editDraft(accountId, messageId) {
      // Already open (or opening): show that panel, whether or not there's room for another.
      const opened = get().windows.find(
        (w) => w.accountId === accountId && drafts.hasMessage(w.id, messageId),
      );
      if (opened) return get().focus(opened.id);
      const id = open(blank(accountId, "draft", emptyDraft(), true));
      if (id === null) return;
      drafts.noteMessage(id, messageId);
      try {
        const draft = await openDraft(accountId, messageId);
        if (!find(id)) return dropStaged(draft.attachments);
        const already = existing(accountId, (d) => d.draftId === draft.draftId);
        if (already) {
          dispose(id, draft.attachments);
          get().focus(already.id);
          return;
        }
        try {
          await claimDraft(id, accountId, draft.draftId);
        } catch (error) {
          dropStaged(draft.attachments);
          throw error;
        }
        if (!find(id)) {
          releaseDraft(id);
          return dropStaged(draft.attachments);
        }
        patch(id, { draft, loading: false, savedAt: Date.now() });
        get().focus(id);
      } catch (e) {
        remove(id);
        const err = toCommandError(e);
        toast({
          title: err.code === "not_found" ? "That draft isn't in Gmail any more." : err.message,
          tone: "danger",
        });
      }
    },

    async sendDraft(accountId, messageId) {
      const opened = get().windows.find(
        (w) => w.accountId === accountId && drafts.hasMessage(w.id, messageId),
      );
      // From the panel it's open in; one already asking to confirm keeps asking.
      const sendFrom = (win: ComposeWindow) => {
        get().focus(win.id);
        if (!win.confirmingSend) get().requestSend(win.id);
      };
      if (opened) return sendFrom(opened);
      const key = `${accountId}/${messageId}`;
      if (get().sendingDrafts.includes(key)) return;
      holdDrafts([key]);
      const queue = async (): Promise<boolean> => {
        const draft = await openDraft(accountId, messageId);
        const already = existing(accountId, (d) => d.draftId === draft.draftId);
        if (already) {
          dropStaged(draft.attachments);
          drafts.noteMessage(already.id, messageId);
          sendFrom(already);
          await sends.get(already.id);
          return !find(already.id);
        }
        // The panel it would have been sent from: Undo and a refused send bring it back in one.
        const win: ComposeWindow = {
          ...blank(accountId, "draft", draft, false),
          id: nextId++,
          savedAt: Date.now(),
        };
        try {
          await claimDraft(win.id, accountId, draft.draftId);
        } catch (error) {
          dropStaged(draft.attachments);
          throw error;
        }
        const show = (error: string | null, ask = false) => {
          drafts.noteMessage(reopen(win, error, ask), messageId);
          return false;
        };
        const problem = sendProblem(draft);
        if (problem) return show(problem);
        if (useComposeSettings.getState().confirmSend) return show(null, true);
        const undoMs = useComposeSettings.getState().undoSendSeconds * 1000;
        try {
          trackSend(win, await sendEmail(accountId, outgoingDraft(draft), undoMs), undoMs, host);
          queuedFrom(win, [messageId]);
          return true;
        } catch (e) {
          return show(toCommandError(e).message);
        }
      };
      const sending = queue().catch((e) => {
        const err = toCommandError(e);
        toast({
          title: err.code === "not_found" ? "That draft isn't in Gmail any more." : err.message,
          tone: "danger",
        });
        return false;
      });
      draftSends.add(sending);
      const queued = await sending;
      draftSends.delete(sending);
      if (!queued) releaseDrafts([key]);
    },

    update(id, change) {
      edit(id, (w) => ({ draft: { ...w.draft, ...change } }));
    },

    fillIn(id, change) {
      set((s) => ({
        windows: s.windows.map((w) =>
          w.id === id && !w.sending
            ? {
                ...w,
                draft: { ...w.draft, ...change },
                version: w.version === 0 ? 0 : w.version + 1,
              }
            : w,
        ),
      }));
    },

    setAccount(id, accountId) {
      const win = find(id);
      // A queued send owns the message (and its draft) now.
      if (!win || win.sending || win.accountId === accountId || win.kind !== "new") return;
      const old = win.draft.draftId;
      if (old) void deleteDraft(win.accountId, old).catch(() => {});
      releaseDraft(id);
      drafts.switchedAccount(id);
      edit(id, (w) => ({
        accountId,
        draft: { ...w.draft, from: useSendAs.getState().defaultFrom(accountId), draftId: null },
        savedAt: null,
        saveError: null,
      }));
    },

    setFrom(id, from) {
      edit(id, (w) => ({ draft: { ...w.draft, from } }));
    },

    async attachFiles(id, sources) {
      const staged = addStaged(id, sources);
      (sources.some(isDownload) ? downloads : pastes).track(id, staged);
      await staged;
    },

    pasteImages(id, files) {
      const contentIds = files.map((file) => {
        const contentId = newContentId();
        stagingImage(contentId, file);
        return contentId;
      });
      const failed = addStaged(id, files, contentIds).then((staged) => {
        const kept = new Map(staged.map((a) => [a.contentId, a]));
        for (const contentId of contentIds) stagedImage(contentId, kept.get(contentId) ?? null);
        const lost = contentIds.filter((contentId) => !kept.has(contentId));
        if (lost.length > 0)
          set((s) => ({
            windows: s.windows.map((w) =>
              w.id === id
                ? { ...w, draft: { ...w.draft, bodyHtml: withoutImages(w.draft.bodyHtml, lost) } }
                : w,
            ),
          }));
        return lost;
      });
      pastes.track(id, failed);
      return { contentIds, failed };
    },

    removeAttachment(id, attachmentId) {
      const win = find(id);
      const att = win?.draft.attachments.find((a) => a.id === attachmentId);
      if (!win || !att || win.sending) return;
      edit(id, (w) => ({
        draft: {
          ...w.draft,
          attachments: w.draft.attachments.filter((a) => a.id !== attachmentId),
        },
      }));
      dropStaged([att]);
    },

    save(id, opts) {
      flushBody(id);
      const run = async (): Promise<boolean> => {
        await pastes.settled(id);
        flushBody(id);
        const win = find(id);
        // A queued send owns the message (and its draft id) now.
        if (!win || win.loading || win.sending) return false;
        // Nothing new since the last save, or nothing worth keeping yet.
        if (win.version === win.savedVersion) return true;
        if (isBlank(win.draft) && !win.draft.draftId) {
          patch(id, { savedVersion: win.version });
          return true;
        }
        const version = win.version;
        const accountId = win.accountId;
        const switched = drafts.switchCount(id);
        patch(id, { saving: true });
        try {
          const saved = await saveDraft(accountId, await outgoing(win.draft));
          if (find(id) && drafts.switchCount(id) === switched) {
            await claimDraft(id, accountId, saved.draftId);
            if (!find(id) || drafts.switchCount(id) !== switched) releaseDraft(id);
          }
          // Moved to another account while saving (even if back again): that draft is no one's now.
          if (find(id) && drafts.switchCount(id) !== switched) {
            void deleteDraft(accountId, saved.draftId).catch(() => {});
            patch(id, { saving: false });
            return true;
          }
          // Kept even when the panel closed meanwhile: a discard that raced this save takes it.
          drafts.noteSaved(id, { accountId, draftId: saved.draftId, messageId: saved.messageId });
          set((s) => ({
            windows: s.windows.map((w) =>
              w.id === id
                ? {
                    ...w,
                    saving: false,
                    savedVersion: Math.max(w.savedVersion, version),
                    savedAt: Date.now(),
                    saveError: null,
                    draft: { ...w.draft, draftId: saved.draftId },
                  }
                : w,
            ),
          }));
          return true;
        } catch (e) {
          // Moved to another account while saving: the old account's failure doesn't belong to the new one.
          if (find(id) && drafts.switchCount(id) !== switched) {
            patch(id, { saving: false });
            return true;
          }
          const message = toCommandError(e).message;
          // Always kept for the footer's "Not saved"; only a save the user asked for interrupts with it.
          patch(id, {
            saving: false,
            saveError: message,
            ...(opts?.quiet ? {} : { error: message }),
          });
          return false;
        }
      };
      const previous = saves.get(id) ?? Promise.resolve(true);
      const next = previous.then(run, run);
      saves.set(id, next);
      void next.finally(() => {
        if (saves.get(id) === next) saves.delete(id);
      });
      return next;
    },

    async saveAll({ focusOnFailure = true, waitForFiles = false } = {}) {
      flushAllBodies();
      // A slow draft read shouldn't cost the other panels their chance to save before quit.
      const cards = finishDraftSends();
      let allSaved = true;
      // A send on its way to the outbox lands there first; one that fails leaves its panel to save.
      await Promise.all(sends.values());
      for (const { id } of get().windows) {
        let saved: Awaited<ReturnType<typeof saveUntilClean>>;
        // Waiting for files: again if another started staging while saving (as saveAndClose).
        do {
          if (waitForFiles) await downloads.settled(id);
          // A message still loading has nothing typed.
          saved = await saveUntilClean(id, (w) => !w.loading && !w.sending);
        } while (waitForFiles && saved && (downloads.has(id) || pastes.has(id)));
        if (saved === false) {
          allSaved = false;
          if (focusOnFailure) get().focus(id);
        }
      }
      return (await cards) && allSaved && draftSends.size === 0;
    },

    requestSend(id) {
      flushBody(id);
      const win = find(id);
      if (!win || win.loading || win.sending) return;
      if (useComposeSettings.getState().confirmSend && !win.confirmingSend) {
        if (refuseUnready(win)) return;
        patch(id, { confirmingSend: true, confirmingClose: false, minimized: false });
        return;
      }
      void get().send(id);
    },

    cancelSend(id) {
      patch(id, { confirmingSend: false });
      get().focus(id);
    },

    async send(id) {
      flushBody(id);
      const win = find(id);
      if (!win || win.loading || win.sending) return;
      patch(id, { confirmingSend: false });
      if (refuseUnready(win)) return;
      patch(id, { sending: true, error: null });
      const queue = async () => {
        // A save in flight may be creating the draft this send replaces.
        await saves.get(id)?.catch(() => {});
        const current = find(id);
        if (!current) return;
        const undoMs = useComposeSettings.getState().undoSendSeconds * 1000;
        try {
          const queued = await sendEmail(current.accountId, await outgoing(current.draft), undoMs);
          const messageIds = drafts.messagesOf(id);
          remove(id, true);
          trackSend(current, queued, undoMs, host);
          queuedFrom(current, messageIds);
        } catch (e) {
          patch(id, { sending: false, error: toCommandError(e).message });
        }
      };
      const queued = queue().finally(() => sends.delete(id));
      sends.set(id, queued);
      await queued;
    },

    async sendLater(id) {
      flushBody(id);
      const win = find(id);
      if (!win || win.loading || win.sending) return;
      if (refuseUnready(win, { confirmingSend: false })) return;
      // Save now, even with nothing new: Gmail web opens the draft's latest message.
      patch(id, { confirmingSend: false, confirmingClose: false, version: win.version + 1 });
      const current = await saveUntilClean(id); // a failed save shows its reason in the panel
      if (!current || !drafts.lastSaved(id)?.messageId) return;
      // A file attached while saving isn't in the draft yet.
      const attaching = attachingProblem(current);
      if (attaching) {
        patch(id, { error: attaching });
        return;
      }
      // The account it was saved in, which may have changed while saving.
      const accountId = current.accountId;
      const email = useAccountStore.getState().accounts.find((a) => a.id === accountId)?.email;
      if (!email) {
        patch(id, { error: "That account isn't connected any more." });
        return;
      }
      dispose(id, current.draft.attachments);
      try {
        await openExternal(gmailDraftsUrl(email));
        toast({
          title: "Draft saved and Gmail opened",
          description: "Open it at the top of Drafts and choose Schedule send to pick a time.",
        });
      } catch (e) {
        toast({
          title: "Saved in Drafts",
          description: `Couldn't open Gmail: ${toCommandError(e).message}`,
          tone: "danger",
        });
      }
    },

    requestClose(id) {
      flushBody(id);
      const win = find(id);
      if (!win || win.sending) return;
      // A file still downloading isn't saved yet.
      const staging = pastes.has(id) || downloads.has(id);
      if ((win.loading || win.version === win.savedVersion) && !staging) {
        dispose(id, win.draft.attachments);
        if (win.version > 0 && win.draft.draftId) toast({ title: "Draft saved" });
        return;
      }
      // An image still being staged isn't in what would be saved yet, but it is something to keep.
      if (isBlank(win.draft) && !win.draft.draftId && !staging) {
        dispose(id, win.draft.attachments);
        return;
      }
      patch(id, { confirmingClose: true, confirmingSend: false, minimized: false });
    },

    cancelClose(id) {
      patch(id, { confirmingClose: false });
      get().focus(id);
    },

    async saveAndClose(id) {
      patch(id, { confirmingClose: false });
      let win: Awaited<ReturnType<typeof saveUntilClean>>;
      // Again if another file started staging while saving.
      do {
        await downloads.settled(id);
        win = await saveUntilClean(id);
      } while (win && (downloads.has(id) || pastes.has(id)));
      if (!win) return;
      dispose(id, win.draft.attachments);
      toast({ title: "Draft saved" });
    },

    async discard(id) {
      const win = find(id);
      if (!win || win.sending) return;
      // Wait for a save in flight, which may be what creates the draft (removing the panel forgets it).
      const saving = saves.get(id);
      dispose(id, win.draft.attachments);
      await saving?.catch(() => {});
      const saved = drafts.lastSaved(id);
      const draftId = saved?.draftId ?? win.draft.draftId ?? null;
      // The save may have put back what removing the panel cleared.
      drafts.forget(id);
      if (draftId) {
        try {
          await deleteDraft(saved?.accountId ?? win.accountId, draftId);
        } catch (e) {
          toastError(e);
          return;
        }
      }
      if (!isBlank(win.draft) || draftId) toast({ title: "Draft discarded" });
    },

    setMinimized(id, minimized) {
      flushBody(id);
      patch(id, { minimized });
      if (!minimized) get().focus(id);
    },

    focus(id) {
      set((s) => ({
        windows: s.windows.map((w) => (w.id === id ? { ...w, minimized: false } : w)),
        focusRequest: { id, seq: ++focusSeq },
      }));
    },

    async checkFailedSends(accountId) {
      await checkFailedSends(accountId, host);
    },

    async subscribe(untracked = true) {
      return listenSendStatus(host, untracked);
    },
  };
});

/** Test helper. */
export function __resetComposeStoreForTests() {
  __resetSendingForTests();
  saves.clear();
  sends.clear();
  draftSends.clear();
  pastes.clear();
  downloads.clear();
  drafts.clear();
  resetDraftOwnersForTests();
  nextId = 1;
  useComposeStore.setState({ windows: [], sendingDrafts: [], focusRequest: null });
}

/**
 * Before a quit or an update's restart: this window's messages and every conversation window's, saved side by
 * side (each window says if one couldn't be), so a failure in one never leaves the others unasked.
 */
export async function saveEveryWindow(): Promise<boolean> {
  const both = Promise.all([
    useComposeStore
      .getState()
      .saveAll()
      .catch(() => false),
    saveConversationWindowDrafts().catch(() => false),
  ]).then(([here, elsewhere]) => here && elsewhere);
  return withinSaveDeadline(both);
}

/** A close can be retried if a read or upload stalls. On quit, answer before Rust's own wait runs out. */
async function withinSaveDeadline(work: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>(
    (resolve) => (timer = setTimeout(() => resolve(false), SAVE_EVERY_WINDOW_MS)),
  );
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** How long a quit or restart waits for every window's save: short of Rust's 10 s quit wait (`EXIT_WAIT`). */
const SAVE_EVERY_WINDOW_MS = 9_000;
