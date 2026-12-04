// Typing in the search box shouldn't start a full-text search on every key. The box marks keystrokes
// (`markTyping`); the list asks, when the text it searches changed, whether a keystroke made it
// (`consumeTyping`) and then waits a moment for the next one (`afterTyping`). Anything else (Enter, Clear,
// a paste, a chosen suggestion or option) searches at once, and Enter also cuts a wait short (`flushTyping`).

/** Quiet time after the last key before the search runs. */
export const TYPING_PAUSE_MS = 120;
/** The list reacts to the text within this long of the key, or the change wasn't typed. */
const TYPED_WINDOW_MS = 100;

let typedAt = -Infinity;
const waiting = new Set<() => void>();

/** Call just before storing text the user typed. */
export function markTyping() {
  typedAt = performance.now();
}

/** Whether the change being reacted to was typed. Reading it clears it. */
export function consumeTyping(): boolean {
  const typed = performance.now() - typedAt < TYPED_WINDOW_MS;
  typedAt = -Infinity;
  return typed;
}

/** Run `run` after a pause in typing, unless it's cancelled (the returned function) or flushed first. */
export function afterTyping(run: () => void): () => void {
  const finish = () => {
    clearTimeout(timer);
    waiting.delete(finish);
    run();
  };
  const timer = setTimeout(finish, TYPING_PAUSE_MS);
  waiting.add(finish);
  return () => {
    clearTimeout(timer);
    waiting.delete(finish);
  };
}

/** Run whatever is waiting for a pause in typing now (Enter). */
export function flushTyping() {
  for (const run of [...waiting]) run();
}
