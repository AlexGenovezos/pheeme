import type { ReactNode } from "react";
import { create } from "zustand";
import { toCommandError } from "../../lib/tauri";
import { CornerCard } from "./CornerCard";
import "./Toast.css";

export interface ToastOptions {
  title: string;
  description?: string;
  tone?: "neutral" | "danger";
  action?: { label: string; run(): void };
  /** Runs when the user closes the toast with its dismiss button (not on timeout or action). */
  onDismiss?(): void;
  /** ms before auto-dismiss; 0 keeps it until dismissed. */
  duration?: number;
}

interface ToastItem extends ToastOptions {
  id: number;
}

interface ToastState {
  toasts: ToastItem[];
}

const DEFAULT_DURATION = 4000;
const MAX_VISIBLE = 3;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let nextId = 1;

export const useToastStore = create<ToastState>(() => ({ toasts: [] }));

export function dismissToast(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  useToastStore.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

/** Show a non-blocking toast. Returns its id. */
export function toast(options: ToastOptions): number {
  const id = nextId++;
  useToastStore.setState(({ toasts }) => {
    // Over the limit, the oldest that would time out makes room; one that stays until dismissed stays.
    const oldest = toasts.length >= MAX_VISIBLE && toasts.find((t) => t.duration !== 0);
    return { toasts: [...toasts.filter((t) => t !== oldest), { ...options, id }] };
  });
  const duration = options.duration ?? DEFAULT_DURATION;
  if (duration > 0)
    timers.set(
      id,
      setTimeout(() => dismissToast(id), duration),
    );
  return id;
}

/** The action label of a toast that can take back what was just done (archive, send, delete, …). */
export const UNDO_LABEL = "Undo";

/**
 * Takes back the latest change, as the newest toast's Undo button would (the Undo shortcut). Returns whether
 * a toast offered one: Undo is there only while its toast is.
 */
export function undoLatest(): boolean {
  const latest = [...useToastStore.getState().toasts]
    .reverse()
    .find((t) => t.action?.label === UNDO_LABEL);
  if (!latest) return false;
  latest.action!.run();
  dismissToast(latest.id);
  return true;
}

/** Show a command's failure as a danger toast, in the plain-language message it rejected with. */
export function toastError(error: unknown): number {
  return toast({ title: toCommandError(error).message, tone: "danger" });
}

/** Say what failed in `title`, with the command's message under it. */
export function toastFailure(title: string, error: unknown): number {
  return toast({ title, description: toCommandError(error).message, tone: "danger" });
}

function ToastViewport({ pinned }: { pinned?: ReactNode }) {
  const toasts = useToastStore((s) => s.toasts);
  return (
    <div className="ui-toast-viewport" role="region" aria-label="Notifications">
      {toasts.map((t) => (
        <CornerCard
          key={t.id}
          title={t.title}
          description={t.description}
          tone={t.tone}
          role={t.tone === "danger" ? "alert" : "status"}
          // An offer that stays until answered (not an error): it waits behind a dialog.
          waits={t.duration === 0 && t.tone !== "danger"}
          action={
            t.action && (
              <button
                type="button"
                className="ui-toast__action"
                onClick={() => {
                  t.action!.run();
                  dismissToast(t.id);
                }}
              >
                {t.action.label}
              </button>
            )
          }
          onDismiss={() => {
            t.onDismiss?.();
            dismissToast(t.id);
          }}
        />
      ))}
      {pinned}
    </div>
  );
}

/**
 * Renders its children plus the toast stack. Mount once near the root.
 * `pinned` sits at the bottom of the stack and doesn't time out (e.g. the update notice).
 */
export function ToastProvider({ children, pinned }: { children?: ReactNode; pinned?: ReactNode }) {
  return (
    <>
      {children}
      <ToastViewport pinned={pinned} />
    </>
  );
}
