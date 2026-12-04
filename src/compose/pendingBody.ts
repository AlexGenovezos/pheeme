// The editor reports its text to the compose store a moment after the last key, not on every key
// (serializing the whole document per keystroke is the cost). So a panel's text can be ahead of the
// store's by that moment; anything that reads the stored text (save, send, close, quitting) calls
// `flushBody` first, which hands the editor's current text over at once. Nothing typed is ever missed.

const flushers = new Map<number, () => void>();

/** Quiet time after the last key before the editor tells the store its text. */
export const BODY_REPORT_MS = 400;

/** Panel `id`'s editor registers how to hand its text over now. Returns the way to unregister. */
export function registerBodyFlush(id: number, flush: () => void): () => void {
  flushers.set(id, flush);
  return () => {
    if (flushers.get(id) === flush) flushers.delete(id);
  };
}

/** Bring the store up to date with what is typed in panel `id`. */
export function flushBody(id: number) {
  flushers.get(id)?.();
}

/** The same for every open panel. */
export function flushAllBodies() {
  for (const flush of [...flushers.values()]) flush();
}
