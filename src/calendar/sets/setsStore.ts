// The saved calendar sets, kept in localStorage (they are this computer's choice of what to show,
// like the sidebar ticks), and the one being named in the sidebar. Applying a set ticks and unticks
// calendars and task lists through their stores, so the grid and event reminders follow it.
import { create } from "zustand";
import { toast, UNDO_LABEL } from "../../components/ui/Toast";
import { readJson, writeJson } from "../../lib/storage";
import { useTasksStore } from "../../tasks/tasksStore";
import { useCalendarStore } from "../calendarStore";
import {
  type CalendarSet,
  capture,
  changesFor,
  MAX_NAME_LENGTH,
  nameProblem,
  parseSets,
  SETS_KEY,
  type Sources,
} from "./sets";

/** The sidebar's name field: a new set, or renaming one. */
export type Naming = { kind: "new" } | { kind: "rename"; id: string };

interface SetsState {
  sets: CalendarSet[];
  naming: Naming | null;
}

export const useSetsStore = create<SetsState>(() => ({
  sets: parseSets(readJson(SETS_KEY)),
  naming: null,
}));

/** What the calendar and tasks stores hold now. */
export const currentSources = (): Sources => ({
  calendars: useCalendarStore.getState().accounts,
  tasks: useTasksStore.getState().accounts,
});

// A partial snapshot would silently forget the calendars or task lists still loading.
function readySources(): Sources | null {
  const sources = currentSources();
  if (sources.calendars !== null && sources.tasks !== null) return sources;
  toast({ title: "Calendars and task lists aren't ready yet. Try again shortly." });
  return null;
}

function save(sets: CalendarSet[]) {
  useSetsStore.setState({ sets });
  writeJson(SETS_KEY, sets);
}

const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export function startNaming(naming: Naming | null) {
  useSetsStore.setState({ naming });
}

/** Save what's shown now as a new set called `name`; `null` if the name or sources are unavailable. */
export function createSet(name: string): CalendarSet | null {
  const { sets } = useSetsStore.getState();
  if (nameProblem(name, sets)) return null;
  const sources = readySources();
  if (!sources) return null;
  const set: CalendarSet = {
    id: newId(),
    name: name.trim().slice(0, MAX_NAME_LENGTH),
    ...capture(sources),
  };
  save([...sets, set]);
  return set;
}

/** Make `id` what's shown now. */
export function updateSet(id: string) {
  const { sets } = useSetsStore.getState();
  const set = sets.find((s) => s.id === id);
  if (!set) return;
  const sources = readySources();
  if (!sources) return;
  save(sets.map((s) => (s.id === id ? { ...s, ...capture(sources) } : s)));
  toast({ title: `Updated “${set.name}” to what's shown` });
}

/** Rename `id`; `false` when the name can't be used. */
export function renameSet(id: string, name: string): boolean {
  const { sets } = useSetsStore.getState();
  if (nameProblem(name, sets, id)) return false;
  save(sets.map((s) => (s.id === id ? { ...s, name: name.trim().slice(0, MAX_NAME_LENGTH) } : s)));
  return true;
}

/** Delete `id`, with Undo on the toast (it goes back where it was). */
export function deleteSet(id: string) {
  const { sets } = useSetsStore.getState();
  const index = sets.findIndex((s) => s.id === id);
  if (index < 0) return;
  const set = sets[index];
  save(sets.filter((s) => s.id !== id));
  toast({
    title: `Deleted “${set.name}”`,
    action: {
      label: UNDO_LABEL,
      run: () => {
        const now = useSetsStore.getState().sets;
        if (now.some((s) => s.id === id)) return;
        const back = [...now];
        back.splice(Math.min(index, back.length), 0, set);
        save(back);
      },
    },
  });
}

/** Show `id`'s calendars and task lists and hide the others it knows. */
export async function applySet(id: string): Promise<void> {
  const set = useSetsStore.getState().sets.find((s) => s.id === id);
  if (!set) return;
  const sources = readySources();
  if (!sources) return;
  const changes = changesFor(set, sources);
  await Promise.all([
    useCalendarStore.getState().setHiddenMany(changes.calendars),
    useTasksStore.getState().setListsHidden(changes.lists),
  ]);
}
