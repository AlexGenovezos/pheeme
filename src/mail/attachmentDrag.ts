import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { toast } from "../components/ui/Toast";
import {
  type AttachmentInfo,
  prepareAttachmentDrag,
  startAttachmentDrag,
  toCommandError,
} from "../lib/tauri";

/** How far, in CSS pixels, the pointer moves with the button down before it is a drag, not a click. */
const DRAG_THRESHOLD = 5;
/** A copy that takes longer than this to get ready (a download) says so in the size slot. */
const SLOW_MS = 150;

interface Press {
  fileId: string;
  x: number;
  y: number;
  /** Past the threshold: a drag, so the click that may follow doesn't open the preview. */
  dragging: boolean;
  released: boolean;
}

/**
 * Dragging an attachment out of the window into a folder or another app. Pressing on the
 * file and moving makes a copy under its own name (downloading it first if it isn't cached),
 * then hands it to the system's drag; a button let go before the copy is ready drops the
 * drag. `preparing` holds the files whose copy is taking a while, for the size slot.
 */
export function useAttachmentDrag(accountId: string, messageId: string) {
  const press = useRef<Press | null>(null);
  const [preparing, setPreparing] = useState<ReadonlySet<string>>(new Set());

  const setSlow = (fileId: string, slow: boolean) =>
    setPreparing((s) => {
      if (s.has(fileId) === slow) return s;
      const next = new Set(s);
      if (slow) next.add(fileId);
      else next.delete(fileId);
      return next;
    });

  const drag = async (file: AttachmentInfo, current: Press) => {
    const slow = setTimeout(() => setSlow(file.id, true), SLOW_MS);
    try {
      const path = await prepareAttachmentDrag(accountId, messageId, file.id);
      // On Windows the drag call returns only at the drop, so the slot is cleared first.
      clearTimeout(slow);
      setSlow(file.id, false);
      if (current.released) return;
      // From here the system's drag has the mouse: the page never hears this button's
      // release (WebKitGTK sees the next click without its press), so no click is
      // waiting to be swallowed.
      if (press.current === current) press.current = null;
      await startAttachmentDrag(path);
    } catch (error) {
      toast({
        title: "Couldn't drag the file",
        description: toCommandError(error).message,
        tone: "danger",
      });
    } finally {
      clearTimeout(slow);
      setSlow(file.id, false);
    }
  };

  const release = () => {
    if (press.current) press.current.released = true;
  };

  const handlers = (file: AttachmentInfo) => ({
    draggable: false,
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0 || e.pointerType === "touch") return;
      // Captured, so moves and the release still come here once the pointer leaves the file.
      e.currentTarget.setPointerCapture?.(e.pointerId);
      press.current = {
        fileId: file.id,
        x: e.clientX,
        y: e.clientY,
        dragging: false,
        released: false,
      };
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const current = press.current;
      if (!current || current.fileId !== file.id || current.dragging || current.released) return;
      if ((e.buttons & 1) === 0) {
        press.current = null;
        return;
      }
      if (Math.hypot(e.clientX - current.x, e.clientY - current.y) < DRAG_THRESHOLD) return;
      current.dragging = true;
      void drag(file, current);
    },
    // A cancelled press, or one whose capture was lost (the window lost focus), ends like a
    // release: a copy still downloading isn't dragged.
    onPointerUp: release,
    onPointerCancel: release,
    onLostPointerCapture: release,
    /** True when this click ends a drag rather than asking for the preview. */
    endsDrag: () => {
      const ended = press.current?.fileId === file.id && press.current.dragging;
      press.current = null;
      return ended;
    },
  });

  return { preparing, handlers };
}
