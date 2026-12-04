import { useModCommands, useModMailContext } from "./lifecycle";
import { useModStore } from "./store";

/** The open conversation for mods, from a leaf so switching conversations re-renders only this. */
export function ModMailContext() {
  useModMailContext();
  return null;
}

/** Where the mod commands are placed, in a component of its own that draws nothing. */
function RunningModCommands() {
  useModCommands();
  return null;
}

/**
 * Mod commands, registered from a leaf of their own. Placing them reads every registered command (to keep a
 * mod's shortcut off the built-in ones), so living in the screen they would re-render the whole app tree each
 * time a command comes or goes (checking a conversation, typing in search, opening compose). With no mod
 * running there is nothing to place, and nothing subscribes to the command list at all.
 */
export function ModCommands() {
  const anyCommands = useModStore((s) =>
    s.mods.some((m) => m.running && m.manifest.commands.length > 0),
  );
  return anyCommands ? <RunningModCommands /> : null;
}
