// The quick-create popover: a new event's title, time and calendar, beside the slot picked on the
// grid (or in the middle when that isn't on screen). Enter saves; More options opens the editor.
// With people picked in Meet with, they are its guests, and a line says whether they're free then.
import { Users, X } from "lucide-react";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../components/ui/Button";
import { IconButton } from "../components/ui/IconButton";
import { placeBeside } from "../components/ui/placement";
import { inPicker } from "../components/ui/Picker";
import { TextInput } from "../components/ui/TextInput";
import { useDismiss } from "../components/ui/usePopover";
import { cancelDraft, openDraftInEditor, saveDraft, updateDraft } from "./actions";
import { noteDismiss } from "./drag";
import { DRAFT_ID, useEditStore } from "./editStore";
import { CalendarSelect, TimeFields } from "./EventFields";
import { type EventForm, formTimes } from "./eventForm";
import { clashNote } from "./meetWith/meetWith";
import { shownAnswer, useMeetWithStore } from "./meetWith/meetWithStore";
import { recipientLabel } from "../compose/recipients";
import "../components/ui/Surface.css";
import "./meetWith/meetWith.css";

/** The draft's block on the grid, if it's drawn. */
function draftBlock(): HTMLElement | null {
  return (
    [...document.querySelectorAll<HTMLElement>("[data-event-key]")].find((el) =>
      el.dataset.eventKey?.endsWith(`\n${DRAFT_ID}`),
    ) ?? null
  );
}

export function QuickCreate() {
  const ready = useEditStore((s) => s.draft?.phase === "ready");
  return ready ? <QuickCreateBody /> : null;
}

function QuickCreateBody() {
  const form = useEditStore((s) => s.draft!.form);
  const ref = useRef<HTMLFormElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [saving, setSaving] = useState(false);

  // Beside the new event's block, like the event popover; centred when it isn't on screen.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const at = draftBlock()?.getBoundingClientRect() ?? null;
    const { left, top } = placeBeside(at, box, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    setPos((p) => (p && p.left === left && p.top === top ? p : { left, top }));
  }, [form]);

  useDismiss(ref, {
    onOutside: (e) => {
      noteDismiss(e);
      cancelDraft();
    },
    // Its own date, time and calendar pickers open outside it.
    ignore: (target) =>
      (target as Element).closest?.('[role="dialog"]') != null || inPicker(target),
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    await saveDraft();
    setSaving(false);
  };

  return (
    <form
      ref={ref}
      className="cal-pop cal-quick popover-surface"
      role="dialog"
      aria-label="New event"
      data-owns-keys=""
      style={pos ? { left: pos.left, top: pos.top } : { visibility: "hidden" }}
      onSubmit={(e) => void submit(e)}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        cancelDraft();
      }}
    >
      <div className="cal-pop__head">
        <TextInput
          className="cal-quick__title"
          placeholder="Add title"
          aria-label="Title"
          autoFocus
          value={form.summary}
          onChange={(e) => updateDraft({ ...form, summary: e.currentTarget.value })}
        />
        <IconButton size="sm" label="Close" icon={<X />} onClick={cancelDraft} />
      </div>
      <TimeFields compact form={form} onChange={updateDraft} />
      <CalendarSelect form={form} onChange={updateDraft} />
      {form.guests.length > 0 && <MeetingGuests form={form} />}
      <div className="cal-quick__actions">
        <Button size="sm" variant="ghost" onClick={openDraftInEditor} disabled={saving}>
          More options
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}

/**
 * Who the event is with (Meet with's people), and whether they're free at its time: a line each,
 * the second kept when empty, so moving the time never resizes the popover.
 */
function MeetingGuests({ form }: { form: EventForm }) {
  const answer = useMeetWithStore((s) => shownAnswer(s.load));
  const { start, end } = formTimes(form);
  const note =
    start?.ms != null && end?.ms != null ? clashNote(form.guests, answer, start.ms, end.ms) : null;
  return (
    <div className="cal-quick__guests">
      <Users aria-hidden="true" />
      <div className="cal-quick__guests-text">
        <span
          className="cal-quick__guests-names"
          title={form.guests.map((g) => g.address).join(", ")}
        >
          With {form.guests.map((g) => recipientLabel(g)).join(", ")}
        </span>
        <span className="cal-quick__guests-note" role="status">
          {note ?? "\u00a0"}
        </span>
      </div>
    </div>
  );
}
