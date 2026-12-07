import type { ViewShown } from "./tauri";

/**
 * Times what the user waits for after bringing a view to the front (Calendar mode, the Tasks panel): the first frame
 * after the switch, the view's code arriving (both load on first use), and the view drawn with its data rather than
 * placeholders. The action trail times only the next frame, which a lazily loaded view fills with its fallback, so a
 * "slow to switch" report needs this. Each opening is reported once, to the diagnostics log (`log_view_shown`).
 */

/** One view, as the timer finds it on the page. */
export interface ViewSpec {
  view: ViewShown["view"];
  /** The calendar's day/week/month, read when the view is reported. */
  detail(): string | null;
  /** The view's element, once its code has arrived and it is mounted. */
  root(): Element | null;
  /** It still shows placeholders for data that hasn't been read. */
  loading(root: Element): boolean;
  /** Events or rows drawn. */
  items(root: Element): number;
}

export interface ViewTimerDeps {
  now(): number;
  /** Run `fn` before the next paint. */
  frame(fn: () => void): void;
  /** Run `fn` as a task; queued from a frame callback, it runs once that frame has painted. */
  task(fn: () => void): void;
  /** Run `fn` after `ms`; returns a cancel. */
  after(ms: number, fn: () => void): () => void;
  visible(): boolean;
  report(timing: ViewShown): void;
}

/** Past this the opening is reported as `timed_out` (or `hidden`), whatever is still loading. */
export const VIEW_TIMEOUT_MS = 30_000;

export interface ViewTimer {
  /** The view came to the front. A hidden window draws nothing, so its openings aren't timed. */
  opened(): void;
  /** It went away again; an opening still being timed is reported as `left`. */
  closed(): void;
}

interface Pending {
  start: number;
  firstPaintMs: number | null;
  codeMs: number | null;
  dataMs: number | null;
  cancel: () => void;
}

export function createViewTimer(spec: ViewSpec, deps: ViewTimerDeps): ViewTimer {
  let pending: Pending | null = null;

  const elapsed = (p: Pending) => Math.round(deps.now() - p.start);

  const finish = (p: Pending, outcome: ViewShown["outcome"]) => {
    if (pending !== p) return;
    pending = null;
    p.cancel();
    const root = outcome === "shown" ? spec.root() : null;
    deps.report({
      view: spec.view,
      detail: spec.detail(),
      outcome,
      firstPaintMs: p.firstPaintMs,
      codeMs: p.codeMs,
      dataMs: p.dataMs,
      items: root ? spec.items(root) : null,
      totalMs: elapsed(p),
    });
  };

  // Looked at in each frame before it paints: the view's own markers say when it has its data, and the task after
  // that frame is when it was painted with it.
  const watch = (p: Pending) => {
    if (pending !== p) return;
    const root = spec.root();
    if (root) p.codeMs ??= elapsed(p);
    if (root && !spec.loading(root)) {
      deps.task(() => {
        if (pending !== p) return;
        p.dataMs = elapsed(p);
        p.firstPaintMs ??= p.dataMs;
        finish(p, "shown");
      });
      return;
    }
    deps.frame(() => watch(p));
  };

  return {
    opened() {
      if (pending) finish(pending, "left");
      if (!deps.visible()) return;
      const p: Pending = {
        start: deps.now(),
        firstPaintMs: null,
        codeMs: null,
        dataMs: null,
        cancel: () => {},
      };
      pending = p;
      p.cancel = deps.after(VIEW_TIMEOUT_MS, () =>
        finish(p, deps.visible() ? "timed_out" : "hidden"),
      );
      // Queued ahead of the first look, so its task runs first when that frame already has the data.
      deps.frame(() =>
        deps.task(() => {
          if (pending === p) p.firstPaintMs ??= elapsed(p);
        }),
      );
      deps.frame(() => watch(p));
    },
    closed() {
      if (pending) finish(pending, "left");
    },
  };
}
