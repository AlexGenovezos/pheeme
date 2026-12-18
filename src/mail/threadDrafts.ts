import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";
import { toast } from "../components/ui/Toast";
import { useComposeStore } from "../compose/composeStore";
import { createSubscriptionScope } from "../lib/subscriptions";
import { listen, SAVE_DRAFTS_EVENT, SAVED_DRAFTS_EVENT } from "../lib/tauri";

/**
 * Save the messages being written in this window (on close, after files still downloading into them land); when
 * one can't be, say so and keep the window.
 */
export async function saveHere(closing = false): Promise<boolean> {
  const saved = await useComposeStore
    .getState()
    .saveAll({ waitForFiles: closing })
    .catch(() => false);
  if (!saved)
    toast({
      title: "A draft couldn't be saved",
      description: closing
        ? "This window stays open. Close it again to leave without saving the draft."
        : "If you were quitting, quit again to leave without saving. To update, save or discard the draft first.",
      tone: "danger",
      duration: 0,
    });
  return saved;
}

/**
 * Listen above the lazy conversation and its error boundary. The compose store outlives both,
 * so even on the error screen a quit or restart must save any draft still in it.
 */
export function useThreadDraftSaves(isThreadWindow: boolean) {
  useEffect(() => {
    if (!isThreadWindow) return;
    const scope = createSubscriptionScope();
    const log = (err: unknown) => console.warn("thread window draft save failed", err);
    scope
      .add((signal) =>
        listen(SAVE_DRAFTS_EVENT, ({ payload: request }) => {
          if (signal.aborted) return;
          const window = getCurrentWindow().label;
          void saveHere().then((saved) =>
            emit(SAVED_DRAFTS_EVENT, { request, window, saved }).catch(log),
          );
        }),
      )
      .catch(log);
    return scope.dispose;
  }, [isThreadWindow]);
}
