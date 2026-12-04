import { useEffect } from "react";
import { toastError } from "../components/ui/Toast";
import { findConflicts } from "../keyboard/bindings";
import { parseShortcut } from "../keyboard/registry";
import { useCommandList, useCommands } from "../keyboard/useCommands";
import { listen, stopQuietly } from "../lib/tauri";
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
    let stopped = false;
    let stop: (() => void) | undefined;
    let stopCompose: (() => void) | undefined;
    // Subscribe before taking the initial snapshot so startup updates are retained.
    void listen("mods:changed", () => {
      void useModStore.getState().load();
    }).then(
      (off) => {
        if (stopped) stopQuietly(off);
        else {
          stop = off;
          void useModStore.getState().load();
        }
      },
      () => {
        if (!stopped) void useModStore.getState().load();
      },
    );
    void listen("mods:compose_insert", ({ payload }) => {
      applyComposeInsert(payload);
    }).then(
      (off) => {
        if (stopped) stopQuietly(off);
        else stopCompose = off;
      },
      () => {},
    );
    return () => {
      stopped = true;
      if (stop) stopQuietly(stop);
      if (stopCompose) stopQuietly(stopCompose);
    };
  }, []);
}

export function reportModError(error: unknown) {
  toastError(error);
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
              .catch(reportModError);
          },
        };
        occupied.push(entry);
        return entry;
      }),
    );
  useCommands(commands);
}
