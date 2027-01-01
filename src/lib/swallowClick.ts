// A drag's press and release still make a click on what is under the pointer; the drag was the action, so it's dropped.

const swallow = (e: MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
};

/** Called as the button comes up: drops the click this release makes. */
export function swallowClick(): void {
  window.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
}

/** Called when a drag is cancelled with the button still down: drops the click its release will make. */
export function swallowClickOnRelease(): void {
  const over = new AbortController();
  const { signal } = over;
  const end = () => over.abort();
  window.addEventListener(
    "pointerup",
    () => {
      end();
      swallowClick();
    },
    { capture: true, signal },
  );
  window.addEventListener("pointercancel", end, { capture: true, signal });
  window.addEventListener("blur", end, { signal });
}
