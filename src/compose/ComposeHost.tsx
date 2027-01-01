import { emit } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { lazy, Suspense, useEffect, useState } from "react";
import { useCommands } from "../keyboard/useCommands";
import { toast, toastError } from "../components/ui/Toast";
import { createSubscriptionScope } from "../lib/subscriptions";
import { listen, SAVE_BEFORE_EXIT_EVENT, stopQuietly } from "../lib/tauri";
import { installBeforeQuit } from "../lib/updater";
import { isTauri } from "../preview/runtime";
import { useAccountStore } from "../store/accountStore";
import {
  type ComposeWindow,
  SAVED_BEFORE_EXIT_EVENT,
  SEND_LATER_COMMAND,
  saveEveryWindow,
  useComposeStore,
} from "./composeStore";
import { carriesAttachment, droppedSources } from "./drop";
import { useSignatures } from "./signatures";
import "./compose.css";

// The editor is the heaviest part of the app; it loads the first time a message is written.
const ComposePanel = lazy(() =>
  import("./ComposePanel").then((m) => ({ default: m.ComposePanel })),
);

/** The compose panel an event happened in, if any. */
function panelOf(target: EventTarget | null): number | null {
  const el = target instanceof Element ? target.closest<HTMLElement>("[data-compose-id]") : null;
  const id = Number(el?.dataset.composeId);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/** The compose panel under a viewport point, if any. */
function panelAt(x: number, y: number): number | null {
  return panelOf(document.elementFromPoint(x, y));
}

/**
 * Files dropped from outside the window. On Linux, Tauri's own drop handler hands them over as paths
 * (`dragDropEnabled` stays on in `tauri.linux.conf.json`: WebKitGTK gives the page no file); elsewhere it's off and
 * the page gets them ([`useDomDrops`]).
 */
function useNativeDrops(enabled: boolean, setOver: (id: number | null) => void) {
  useEffect(() => {
    if (!enabled || !isTauri()) return;
    const scope = createSubscriptionScope();
    scope
      .add(() =>
        getCurrentWebview().onDragDropEvent(({ payload }) => {
          if (payload.type === "leave") {
            setOver(null);
            return;
          }
          // Typed as physical pixels, but on Linux, the one place these come, they are the page's own.
          const id = panelAt(payload.position.x, payload.position.y);
          if (payload.type === "over" || payload.type === "enter") setOver(id);
          else if (payload.type === "drop") {
            setOver(null);
            if (id !== null) void useComposeStore.getState().attachFiles(id, payload.paths);
          }
        }),
      )
      .catch((err) => console.warn("file drop listener failed", err));
    return scope.dispose;
  }, [enabled, setOver]);
}

/**
 * Files, images and links dragged in from outside the window (Finder, Explorer, a web browser) and dropped on a panel
 * are attached: a browser hands over an image or link as an address, not a path. Listened in the capture phase, so
 * the editor doesn't paste a dropped link or image into the text (ProseMirror skips a prevented drop); a drag that started
 * in the window (moving text or an image in the editor) is left alone, and so is dragged text.
 */
function useDomDrops(enabled: boolean, setOver: (id: number | null) => void) {
  useEffect(() => {
    if (!enabled) return;
    let inside = false;
    // Entered minus left: back to 0 once the drag has left the window (WebKit sends `dragover` only as the pointer
    // moves, so a timer can't tell).
    let depth = 0;
    const ours = (e: DragEvent) => !inside && carriesAttachment(e.dataTransfer);
    const accept = (e: DragEvent) => {
      const id = panelOf(e.target);
      setOver(id);
      if (id === null) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragStart = () => (inside = true);
    const onDragEnd = () => (inside = false);
    const onDragEnter = (e: DragEvent) => {
      if (!ours(e)) return;
      depth += 1;
      accept(e);
    };
    const onDragOver = (e: DragEvent) => {
      if (ours(e)) accept(e);
    };
    const onDragLeave = (e: DragEvent) => {
      if (!ours(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setOver(null);
    };
    const onDrop = (e: DragEvent) => {
      // Moving an image in the text replaces the element the drag began on, and then no dragend comes.
      if (inside) {
        inside = false;
        return;
      }
      depth = 0;
      setOver(null);
      const id = panelOf(e.target);
      if (id === null) return;
      const { files, urls } = droppedSources(e.dataTransfer);
      // Text: the editor's.
      if (files.length === 0 && urls.length === 0 && !carriesAttachment(e.dataTransfer)) return;
      // Not stopped: the editor's drop cursor still hears it and goes; ProseMirror skips a prevented drop.
      e.preventDefault();
      const store = useComposeStore.getState();
      if (files.length > 0) void store.attachFiles(id, files);
      else if (urls.length > 0) void store.attachFiles(id, [{ urls }]);
      else
        toastError({
          code: "invalid_input",
          message: "Pheeme couldn't attach that. Save it from your browser, then attach the file.",
        });
    };
    const listeners = {
      dragstart: onDragStart,
      dragend: onDragEnd,
      dragenter: onDragEnter,
      dragover: onDragOver,
      dragleave: onDragLeave,
      drop: onDrop,
    } as const;
    for (const [type, fn] of Object.entries(listeners))
      window.addEventListener(type, fn as EventListener, true);
    return () => {
      for (const [type, fn] of Object.entries(listeners))
        window.removeEventListener(type, fn as EventListener, true);
    };
  }, [enabled, setOver]);
}

/** The panel a file is being dragged over, for its outline. */
function useFileDrops(enabled: boolean): number | null {
  const [over, setOver] = useState<number | null>(null);
  useNativeDrops(enabled, setOver);
  useDomDrops(enabled, setOver);
  return over;
}

/** The message a compose command acts on: the panel with focus, else the newest one open, else the newest. */
function activeWindow(windows: ComposeWindow[]): ComposeWindow | undefined {
  const focused = Number(
    document.activeElement?.closest<HTMLElement>("[data-compose-id]")?.dataset.composeId,
  );
  return (
    windows.find((w) => w.id === focused) ??
    [...windows].reverse().find((w) => !w.minimized) ??
    windows[windows.length - 1]
  );
}

/** Docks the open compose panels along the bottom of the window, newest on the right. */
export function ComposeHost() {
  const windows = useComposeStore((s) => s.windows);
  const dropTarget = useFileDrops(windows.length > 0);
  // Gmail's API has no scheduled send, so Send later hands the draft to Gmail on the web (see `sendLater`).
  useCommands(
    windows.length > 0
      ? [
          {
            id: SEND_LATER_COMMAND,
            title: "Send later in Gmail",
            group: "General",
            keywords: ["schedule send", "scheduled", "later", "compose"],
            run: () => {
              const target = activeWindow(useComposeStore.getState().windows);
              if (target) void useComposeStore.getState().sendLater(target.id);
            },
          },
        ]
      : [],
  );
  if (windows.length === 0) return null;
  return (
    <div className="compose-dock" data-open="true">
      <Suspense fallback={null}>
        {windows.map((win) => (
          <div
            key={win.id}
            className="compose-dock__slot"
            data-drop-target={dropTarget === win.id || undefined}
          >
            <ComposePanel win={win} />
          </div>
        ))}
      </Suspense>
    </div>
  );
}

// Rust exits after 10 s (EXIT_WAIT). Leave about 7 s for the installer and the reply, or defer the update.
const INSTALL_ON_QUIT_SAVE_BUDGET_MS = 3_000;

/**
 * The app is about to quit: save what's being written to Gmail Drafts, then tell Rust how it went.
 * Rust holds the quit for the answer; on `false` the app stays open, and quitting again goes through.
 */
export async function saveBeforeExit(): Promise<void> {
  const started = performance.now();
  const saved = await saveEveryWindow();
  if (saved) {
    if (performance.now() - started <= INSTALL_ON_QUIT_SAVE_BUDGET_MS) await installBeforeQuit();
  } else
    toast({
      title: "Pheeme didn't quit",
      description: "A draft couldn't be saved. Quit again to leave without saving it.",
      tone: "danger",
      duration: 0,
    });
  await emit(SAVED_BEFORE_EXIT_EVENT, saved);
}

/**
 * Follow send outcomes for the whole session (a panel is gone by the time its send is confirmed), save open
 * messages when the app is about to quit, fetch each account's Gmail signature once, so a new message
 * starts with the current one, and say which sends from before a restart didn't go through.
 */
export function useComposeEvents() {
  useEffect(() => {
    const scope = createSubscriptionScope();
    scope
      .add(() => useComposeStore.getState().subscribe())
      .catch((err) => console.warn("send status listener failed", err));
    scope
      .add(() =>
        listen(SAVE_BEFORE_EXIT_EVENT, () => void saveBeforeExit().catch(() => {})).then(
          (stop) => () => stopQuietly(stop),
        ),
      )
      .catch((err) => console.warn("save-before-exit listener failed", err));
    return scope.dispose;
  }, []);
  const accounts = useAccountStore((s) => s.accounts);
  useEffect(() => {
    const signatures = useSignatures.getState();
    void signatures.loadSaved(accounts.map((a) => a.id)).then(() => {
      for (const a of accounts) void useSignatures.getState().refreshGmailOnce(a.id);
    });
    for (const a of accounts) {
      // Sends from before a restart that didn't go through: no panel is left to say so.
      void useComposeStore.getState().checkFailedSends(a.id);
    }
  }, [accounts]);
}
