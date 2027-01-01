import { useEffect } from "react";
import { toastError } from "../components/ui/Toast";
import { findConflicts } from "../keyboard/bindings";
import { parseShortcut } from "../keyboard/registry";
import { useCommandList, useCommands } from "../keyboard/useCommands";
import { createSubscriptionScope } from "../lib/subscriptions";
import { listen } from "../lib/tauri";
import { useCalendarStore } from "../calendar/calendarStore";
import { parseThreadKey } from "../mail/mailboxes";
import { useUiStore } from "../store/uiStore";
import { modAction, setModMailContext } from "./api";
import { applyComposeInsert } from "./composeBridge";
import { useModStore } from "./store";

/** Context updates go one at a time, so an older one can't land after a newer one. */
let contextSent: Promise<unknown> = Promise.resolve();

/** Tells Rust which conversation is open, for mods' `read.current`. Used by a leaf, not the app. */
export function useModMailContext() {
  // Calendar mode hides the conversation but keeps `openThread`; mods see none while it's hidden.
  const openThread = useUiStore((s) => s.openThread);
  const mailShown = useCalendarStore((s) => s.mode === "mail");
  useEffect(() => {
    const parsed = openThread && mailShown ? parseThreadKey(openThread) : null;
    contextSent = contextSent
      .then(() => setModMailContext(parsed?.accountId ?? null, parsed?.threadId ?? null))
      .catch(() => {});
  }, [openThread, mailShown]);
}

export function useModEvents() {
  useEffect(() => {
    const load = () => void useModStore.getState().load();
    const scope = createSubscriptionScope();
    // Subscribe before taking the initial snapshot so startup updates are retained.
    scope
      .add(async (signal) => {
        try {
          return await listen("mods:changed", load);
        } finally {
          if (!signal.aborted) load();
        }
      })
      .catch(() => {});
    scope
      .add(() => listen("mods:compose_insert", ({ payload }) => applyComposeInsert(payload)))
      .catch(() => {});
    return scope.dispose;
  }, []);
}

export function useModCommands() {
  const mods = useModStore((s) => s.mods);
  const registered = useCommandList();
  const occupied = registered.filter((c) => !c.id.startsWith("mod:"));
  const commands = mods
    .filter((m) => m.running)
    .flatMap((mod) =>
      mod.manifest.commands.map((command) => {
        const id = `mod:${mod.manifest.id}:${command.id}`;
        let shortcut = command.shortcut ?? undefined;
        try {
          if (
            shortcut &&
            (!parseShortcut(shortcut).length || findConflicts(shortcut, occupied, id).length)
          )
            shortcut = undefined;
        } catch {
          shortcut = undefined;
        }
        const entry = {
          id,
          title: command.title,
          group: mod.manifest.name,
          shortcut,
          run: () => {
            void modAction(mod.manifest.id, command.id)
              .then(() => useModStore.getState().load())
              .catch(toastError);
          },
        };
        occupied.push(entry);
        return entry;
      }),
    );
  useCommands(commands);
}
