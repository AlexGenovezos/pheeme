/**
 * Run `task` once the browser has nothing more urgent to do (at the latest after `timeout` ms), so work that
 * can wait doesn't hold up a key press or a paint. Where there's no `requestIdleCallback` (WebKit), a timer
 * runs it after `fallbackDelay` ms (default 0, after the current task). Returns a function that cancels it.
 */
export function whenIdle(task: () => void, timeout = 1_000, fallbackDelay = 0): () => void {
  if (typeof requestIdleCallback === "function") {
    const id = requestIdleCallback(() => task(), { timeout });
    return () => cancelIdleCallback(id);
  }
  const id = setTimeout(task, fallbackDelay);
  return () => clearTimeout(id);
}
