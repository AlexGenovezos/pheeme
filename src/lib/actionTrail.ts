/**
 * The last things the user did in the window, for the diagnostics log: commands (with how they ran),
 * screens opened, clicks named by the component they landed on, and copy, cut and paste. Each entry
 * notes how long the window took to draw its next frame. A freeze report (`windowProblems.ts`)
 * carries the trail, so it says what set the freeze off; an action whose next frame took
 * `SLOW_DRAW_MS` or more is reported by itself. Only fixed names: no email text, no addresses.
 */

/** Entries kept. */
export const TRAIL_SIZE = 10;
/** An action whose next frame took this long is reported on its own: lag the user can feel. */
export const SLOW_DRAW_MS = 500;

export interface TrailDeps {
  now(): number;
  /** Calls `fn` once the window has drawn the frame after this moment. */
  afterPaint(fn: () => void): void;
  visible(): boolean;
  /** An action whose next frame took `SLOW_DRAW_MS` or more. */
  slow(action: string, drawMs: number): void;
}

export interface ActionTrail {
  note(action: string): void;
  /** Newest first, e.g. `screen settings.about 1.9s ago drew 1840ms; click thread-row 4.0s ago drew 12ms`. */
  describe(): string | null;
}

interface Entry {
  action: string;
  at: number;
  /** Time to the next frame; `pending` until it's drawn, `hidden` when the window wasn't showing. */
  draw: number | "pending" | "hidden";
}

export function createActionTrail(deps: TrailDeps): ActionTrail {
  const entries: Entry[] = [];
  return {
    note(action) {
      const entry: Entry = { action, at: deps.now(), draw: "pending" };
      entries.push(entry);
      if (entries.length > TRAIL_SIZE) entries.shift();
      // A hidden window draws nothing until it shows again, so its next frame says nothing.
      if (!deps.visible()) {
        entry.draw = "hidden";
        return;
      }
      deps.afterPaint(() => {
        const ms = Math.round(deps.now() - entry.at);
        entry.draw = ms;
        if (ms >= SLOW_DRAW_MS && deps.visible()) deps.slow(action, ms);
      });
    },
    describe() {
      if (entries.length === 0) return null;
      const now = deps.now();
      return [...entries]
        .reverse()
        .map((e) => {
          const ago = `${((now - e.at) / 1000).toFixed(1)}s ago`;
          const draw =
            e.draw === "pending"
              ? "not drawn yet"
              : e.draw === "hidden"
                ? "hidden"
                : `drew ${e.draw}ms`;
          return `${e.action} ${ago} ${draw}`;
        })
        .join("; ");
    },
  };
}

/** A BEM block or element class: `thread-row`, `thread-row__stamp`, `sidebar__update--ready`. */
const BEM_CLASS = /^([a-z][a-z0-9-]*)(?:__[a-z0-9-]+)?(?:--[a-z0-9-]+)?$/;
/** Ancestors looked at for a named one. */
const CLICK_DEPTH = 6;

/** HTML that isn't ours (a signature, the compose editor's text): its classes can be anything. */
const FOREIGN = "[data-user-html], [contenteditable]";

/**
 * What a press landed on, as the component's class block (`thread-row`), or null for a press on a
 * `data-command` button (its command is noted instead) or on nothing named. Our own class names only:
 * a press in foreign HTML is named from the outermost element holding it, which is ours.
 */
export function pressTarget(target: EventTarget | null): string | null {
  let el = target instanceof Element ? target : null;
  if (el?.closest("[data-command]")) return null;
  for (let outer = el?.closest(FOREIGN); outer; outer = outer.parentElement?.closest(FOREIGN))
    el = outer;
  for (let depth = 0; el && depth < CLICK_DEPTH; depth++, el = el.parentElement) {
    for (const name of el.classList) {
      const block = BEM_CLASS.exec(name)?.[1];
      if (block) return block;
    }
  }
  return null;
}

function nextPaint(fn: () => void) {
  // The animation frame runs just before the frame is drawn; a task queued from it runs after.
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(fn, 0));
  else setTimeout(fn, 0);
}

let slowListener: (action: string, drawMs: number) => void = () => {};

/** The window's trail. */
export const actionTrail = createActionTrail({
  now: () => performance.now(),
  afterPaint: nextPaint,
  visible: () => typeof document !== "undefined" && document.visibilityState === "visible",
  slow: (action, drawMs) => slowListener(action, drawMs),
});

/** Note something the user did. `action` is a fixed name, never user content. */
export function noteAction(action: string) {
  actionTrail.note(action);
}

/** Where slow actions go (the window problem log). */
export function onSlowAction(listener: (action: string, drawMs: number) => void) {
  slowListener = listener;
}

/** Note presses and clipboard use in the main window; once per window. */
export function watchActions() {
  window.addEventListener(
    "pointerdown",
    (e) => {
      const target = pressTarget(e.target);
      if (target) noteAction(`click ${target}`);
    },
    { capture: true, passive: true },
  );
  for (const type of ["copy", "cut", "paste"] as const)
    document.addEventListener(type, () => noteAction(type), true);
}
