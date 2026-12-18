// The palette's calendar-set commands, registered while Calendar mode is in front: "Show set: Work"
// for each set (the first nine on the keys 1 to 9, which nothing else in Pheeme uses; ⌘1 and ⌘2
// already switch between Mail and Calendar), and one to save what's shown as a new set.
import { useCommands } from "../../keyboard/useCommands";
import { sidebarLayout, useUiStore } from "../../store/uiStore";
import { setShortcut } from "./sets";
import { applySet, startNaming, useSetsStore } from "./setsStore";

/** A set's command, by its place in the list, so a rebound key stays with the place. */
export const setCommandId = (index: number) => `calendar.set.${index + 1}`;

/** Open the sidebar if it's hidden, and start naming a new set there. */
export function newSetFromShown() {
  const ui = useUiStore.getState();
  if (sidebarLayout(ui) === "collapsed") ui.toggleSidebar();
  startNaming({ kind: "new" });
}

export function useSetCommands() {
  const sets = useSetsStore((s) => s.sets);
  useCommands([
    ...sets.map((set, i) => ({
      id: setCommandId(i),
      title: `Show set: ${set.name}`,
      group: "Calendar",
      shortcut: setShortcut(i),
      keywords: ["calendar set", "switch", "calendars", "show", "hide"],
      run: () => void applySet(set.id),
    })),
    {
      id: "calendar.sets.new",
      title: "Save shown calendars as a set…",
      group: "Calendar",
      keywords: ["calendar set", "new set", "group", "work", "personal"],
      run: newSetFromShown,
    },
  ]);
}
