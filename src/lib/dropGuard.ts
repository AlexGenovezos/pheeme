/**
 * With Tauri's drop handler off (`dragDropEnabled` in `tauri.conf.json`, so the window itself gets files, images and
 * links dragged in), the webview's own default would open a file dropped where nothing takes it, replacing the app
 * with it. Drops nothing handled are turned away, with the no-drop cursor; text and links dropped in a text field
 * still go in, as usual. While something is dragged in from outside, `data-dragging` on the root takes pointer events
 * off frames (an email's), whose drops this window never hears and which would open what's dropped on them.
 */
export function guardDrops(target: Window = window): void {
  const root = target.document.documentElement;
  // A drag that started in the window, and how many elements an outside drag has entered but not left.
  let inside = false;
  let depth = 0;
  const done = () => {
    depth = 0;
    delete root.dataset.dragging;
  };
  const turnedAway = (e: DragEvent) => {
    if (e.defaultPrevented) return false;
    const files = [...(e.dataTransfer?.types ?? [])].includes("Files");
    const editable =
      e.target instanceof HTMLElement &&
      (e.target.isContentEditable || e.target.closest("input, textarea") !== null);
    return files || !editable;
  };
  target.addEventListener("dragstart", () => (inside = true), true);
  target.addEventListener("dragend", () => (inside = false), true);
  target.addEventListener(
    "dragenter",
    () => {
      if (inside) return;
      depth += 1;
      root.dataset.dragging = "";
    },
    true,
  );
  target.addEventListener(
    "dragleave",
    () => {
      if (inside) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) done();
    },
    true,
  );
  // In the capture phase: a drop target may stop the drop there. It ends a drag from inside too: when the drop
  // replaced the element that drag began on, no dragend comes.
  target.addEventListener(
    "drop",
    () => {
      inside = false;
      done();
    },
    true,
  );
  // No pointer moves during a drag: one means it's over, even if its end never reached the page (on Linux, Tauri
  // takes the drop).
  target.addEventListener("pointermove", () => root.dataset.dragging !== undefined && done(), {
    passive: true,
  });
  target.addEventListener("dragover", (e) => {
    if (!turnedAway(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
  });
  target.addEventListener("drop", (e) => {
    if (turnedAway(e)) e.preventDefault();
  });
}
