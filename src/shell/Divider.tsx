import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { cx } from "../lib/utils";

export interface DividerProps {
  label: string;
  value: number;
  min: number;
  max: number;
  /**
   * Called with the proposed width; the owner clamps and stores it. A drag calls it at most once per frame with
   * `settled` false, then once more with `settled` true when it ends (the moment to save); keys are always settled.
   */
  onResize(width: number, settled: boolean): void;
  onReset(): void;
  className?: string;
}

const KEY_STEP = 16;

/**
 * A draggable pane edge. Pointer drag, arrow keys (Shift for bigger steps),
 * Home/End for min/max, double-click or Enter to reset.
 */
export function Divider({ label, value, min, max, onResize, onReset, className }: DividerProps) {
  const drag = useRef<{ startX: number; startValue: number; latest: number | null } | null>(null);
  const frame = useRef(0);
  const resize = useRef(onResize);
  useLayoutEffect(() => {
    resize.current = onResize;
  });
  /** Ends the drag, once: pointer-up, cancel, lost capture, or the divider leaving mid-drag (the sidebar collapsing). */
  const finish = () => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    if (current.latest !== null) resize.current(current.latest, true);
    delete document.body.dataset.resizing;
  };
  useEffect(() => finish, []);

  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    finish();
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? KEY_STEP * 4 : KEY_STEP;
    if (e.key === "ArrowLeft") onResize(value - step, true);
    else if (e.key === "ArrowRight") onResize(value + step, true);
    else if (e.key === "Home") onResize(min, true);
    else if (e.key === "End") onResize(max, true);
    else if (e.key === "Enter") onReset();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      className={cx("shell__divider", className)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { startX: e.clientX, startValue: value, latest: null };
        document.body.dataset.resizing = "";
      }}
      onPointerMove={(e) => {
        const current = drag.current;
        if (!current) return;
        current.latest = current.startValue + e.clientX - current.startX;
        // Pointer events come faster than frames on a high-rate mouse: lay out once per frame, with the latest.
        if (frame.current) return;
        frame.current = requestAnimationFrame(() => {
          frame.current = 0;
          if (drag.current?.latest != null) resize.current(drag.current.latest, false);
        });
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}
