// The Undo shortcuts, for every window that shows Undo toasts: the main one and the conversation windows.
import { toast, undoLatest } from "../components/ui/Toast";
import { platform } from "../lib/platform";
import { DEFAULT_KEYS } from "./defaultKeys";
import type { Command } from "./registry";

/** Takes back the latest change that offered Undo, else says there is nothing to take back. */
function undo() {
  if (!undoLatest()) toast({ title: "Nothing to undo" });
}

export function undoCommands(): Command[] {
  return [
    {
      // Not `global`: in a text field Cmd+Z stays the field's own undo.
      id: "edit.undo",
      title: "Undo",
      group: "General",
      shortcut: DEFAULT_KEYS["edit.undo"],
      keywords: ["take back", "unarchive", "undo send"],
      run: undo,
    },
    {
      // Gmail's key for Undo.
      id: "edit.undo-alt",
      title: "Undo (alternate key)",
      group: "General",
      shortcut: "z",
      hidden: true,
      run: undo,
    },
    // On a Mac Undo is Cmd+Z, but Ctrl+Z (Undo on Windows and Linux) means nothing else there, so it undoes too.
    ...(platform === "macos"
      ? [
          {
            id: "edit.undo-ctrl",
            title: "Undo (Control key)",
            group: "General",
            shortcut: "ctrl+z",
            hidden: true,
            run: undo,
          },
        ]
      : []),
  ];
}
