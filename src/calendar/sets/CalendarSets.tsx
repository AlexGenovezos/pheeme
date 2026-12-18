// The calendar sidebar's Sets section: each saved set as a row that shows its calendars and task
// lists in one click (the one matching what's shown is marked), with its key 1 to 9 and a ⋮ menu
// (update to what's shown, rename, delete). The last row saves what's shown as a new set; it and a
// set being renamed turn into a name field in place, so naming never moves the rows around it.
import { EllipsisVertical, Layers, Plus } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "../../components/ui/IconButton";
import { Kbd } from "../../components/ui/Kbd";
import { useKeybinding } from "../../keyboard/useCommands";
import { type ContextMenuItem, isContextMenuKey, showContextMenu } from "../../lib/contextMenu";
import { cx } from "../../lib/utils";
import { below } from "../../shell/sidebar/keys";
import { Section } from "../../shell/sidebar/Section";
import { useTasksStore } from "../../tasks/tasksStore";
import { useCalendarStore } from "../calendarStore";
import { type CalendarSet, activeSet, liveCount, MAX_NAME_LENGTH, nameProblem } from "./sets";
import {
  applySet,
  createSet,
  deleteSet,
  type Naming,
  renameSet,
  startNaming,
  updateSet,
  useSetsStore,
} from "./setsStore";
import { setCommandId } from "./useSetCommands";
import "./sets.css";

function setMenu(set: CalendarSet): ContextMenuItem[] {
  return [
    {
      id: "set-update",
      label: "Update to what's shown",
      onSelect: () => updateSet(set.id),
    },
    {
      id: "set-rename",
      label: "Rename…",
      onSelect: () => startNaming({ kind: "rename", id: set.id }),
    },
    { type: "separator" },
    { id: "set-delete", label: "Delete set", danger: true, onSelect: () => deleteSet(set.id) },
  ];
}

/** The name field a new or renamed set is typed into, in the row it will take. */
function NameField({ naming, initial }: { naming: Naming; initial: string }) {
  const sets = useSetsStore((s) => s.sets);
  const [name, setName] = useState(initial);
  const [tried, setTried] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const exceptId = naming.kind === "rename" ? naming.id : null;
  const problem = nameProblem(name, sets, exceptId);
  const taken = problem === "taken";
  // Enter or Escape settles it; the blur that follows as the field goes must not settle it again.
  const settled = useRef(false);
  const done = () => {
    settled.current = true;
    startNaming(null);
  };
  const commit = () => {
    if (problem === "empty") return done();
    if (problem) {
      setTried(true);
      return;
    }
    if (naming.kind === "new") createSet(name);
    else renameSet(naming.id, name);
    done();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      done();
    }
  };
  return (
    <li className="cal-sets__row">
      <span className="cal-sets__item cal-sets__item--field">
        <Layers className="cal-sets__icon" aria-hidden="true" />
        <input
          ref={ref}
          className={cx("cal-sets__name-input", taken && tried && "cal-sets__name-input--invalid")}
          aria-label={naming.kind === "new" ? "New set's name" : "Set's new name"}
          aria-invalid={(taken && tried) || undefined}
          aria-description={taken ? "Another set has this name" : undefined}
          title={taken ? "Another set has this name" : undefined}
          placeholder="Name, like Work"
          maxLength={MAX_NAME_LENGTH}
          value={name}
          onChange={(e) => {
            setName(e.currentTarget.value);
            setTried(false);
          }}
          onKeyDown={onKeyDown}
          // Leaving the field keeps a usable name, and drops an empty or taken one.
          onBlur={() => {
            if (settled.current) return;
            if (problem) done();
            else commit();
          }}
        />
      </span>
    </li>
  );
}

function SetRow({
  set,
  index,
  active,
  stale,
}: {
  set: CalendarSet;
  index: number;
  active: boolean;
  stale: boolean;
}) {
  const shortcut = useKeybinding(setCommandId(index));
  const rowRef = useRef<HTMLButtonElement>(null);
  const menu = (at: { x: number; y: number }) => void showContextMenu(setMenu(set), at);
  const description = stale
    ? "None of its calendars are connected now"
    : active
      ? "Shown now"
      : undefined;
  return (
    <li
      className="cal-sets__row"
      onContextMenu={(e) => {
        e.preventDefault();
        menu({ x: e.clientX, y: e.clientY });
      }}
    >
      <button
        ref={rowRef}
        type="button"
        className={cx(
          "cal-sets__item",
          active && "cal-sets__item--active",
          stale && "cal-sets__item--stale",
        )}
        aria-pressed={active}
        aria-description={description}
        title={stale ? `${set.name}: none of its calendars are connected now` : set.name}
        data-command={setCommandId(index)}
        onClick={() => void applySet(set.id)}
        onKeyDown={(e) => {
          if (!isContextMenuKey(e)) return;
          e.preventDefault();
          menu(below(e.currentTarget));
        }}
      >
        <Layers className="cal-sets__icon" aria-hidden="true" />
        <span className="cal-sets__name">{set.name}</span>
        <span className="cal-sets__key">{shortcut && <Kbd shortcut={shortcut} />}</span>
      </button>
      <IconButton
        size="sm"
        className="cal-sets__menu"
        label={`Options for ${set.name}`}
        icon={<EllipsisVertical />}
        onClick={(e) => menu(below(e.currentTarget))}
      />
    </li>
  );
}

export function CalendarSets() {
  const sets = useSetsStore((s) => s.sets);
  const naming = useSetsStore((s) => s.naming);
  const calendars = useCalendarStore((s) => s.accounts);
  const tasks = useTasksStore((s) => s.accounts);
  const sources = useMemo(() => ({ calendars, tasks }), [calendars, tasks]);
  const active = useMemo(() => activeSet(sets, sources), [sets, sources]);
  return (
    <Section title="Sets">
      <ul className="cal-sets" aria-label="Calendar sets">
        {sets.map((set, i) =>
          naming?.kind === "rename" && naming.id === set.id ? (
            <NameField key={set.id} naming={naming} initial={set.name} />
          ) : (
            <SetRow
              key={set.id}
              set={set}
              index={i}
              active={active?.id === set.id}
              stale={calendars !== null && liveCount(set, sources) === 0}
            />
          ),
        )}
        {naming?.kind === "new" ? (
          <NameField key="new" naming={naming} initial="" />
        ) : (
          <li className="cal-sets__row">
            <button
              type="button"
              className="cal-sets__item cal-sets__item--new"
              data-command="calendar.sets.new"
              onClick={() => startNaming({ kind: "new" })}
            >
              <Plus className="cal-sets__icon" aria-hidden="true" />
              <span className="cal-sets__name">
                {sets.length === 0 ? "Save what's shown as a set" : "New set from what's shown"}
              </span>
            </button>
          </li>
        )}
      </ul>
    </Section>
  );
}
