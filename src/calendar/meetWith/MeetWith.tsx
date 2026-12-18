// The calendar sidebar's "Meet with": pick people from contacts and their busy time (Google's
// free/busy, never their events) shades the Day and Week grid; a click on a free time, or Find a
// time, starts an event with them as guests. Every part is drawn from the first frame, at its
// final size: the people list keeps room for MAX_PEOPLE, the buttons stay (disabled until they
// apply), and the status line holds one message or action at a time.
import { X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { Select } from "../../components/ui/Select";
import { Skeleton } from "../../components/ui/Skeleton";
import { RecipientField } from "../../compose/RecipientField";
import { recipientLabel } from "../../compose/recipients";
import {
  calendarAvailability,
  type EmailAddress,
  openExternal,
  suggestContacts,
  toCommandError,
} from "../../lib/tauri";
import { useSignIn } from "../../onboarding/useSignIn";
import { startDraft, writableCalendars } from "../actions";
import { useEditStore } from "../editStore";
import {
  knownBusy,
  nextFreeSlot,
  roundUpToSlot,
  SEARCH_DAYS,
  searchRange,
  unknownNote,
} from "../availability";
import { screenDays, useCalendarStore } from "../calendarStore";
import { dateOf, formatDay, formatTime } from "../dates";
import {
  addPeople,
  daysRange,
  FIND_MINUTES,
  MAX_PEOPLE,
  personColor,
  personIn,
  personSummary,
} from "./meetWith";
import { askAgain, shownAnswer, useMeetWithStore } from "./meetWithStore";
import { useMeetAccountId } from "./useMeetWith";
import "../../compose/compose.css";
import "./meetWith.css";

/** Google Cloud's page for turning the Calendar API on. */
const CALENDAR_API_URL =
  "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com";

export function MeetWith() {
  const headingId = useId();
  const accounts = useCalendarStore((s) => s.accounts);
  const view = useCalendarStore((s) => s.view);
  const anchor = useCalendarStore((s) => s.anchor);
  const people = useMeetWithStore((s) => s.people);
  const load = useMeetWithStore((s) => s.load);
  const note = useMeetWithStore((s) => s.note);
  const accountId = useMeetAccountId();
  const account = accounts?.find((a) => a.accountId === accountId) ?? null;
  const [searching, setSearching] = useState(false);
  const { state: signIn, start, cancel } = useSignIn();
  // Changing the query or leaving the calendar cancels the result, including late failures.
  const query = useRef<AbortSignal | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    query.current = controller.signal;
    return () => controller.abort();
  }, [accountId, people]);

  // Allowing access is a sign-in: ask again once it's done (an outside event).
  useEffect(() => {
    if (signIn.phase === "connected") askAgain();
  }, [signIn.phase]);

  const options = useMemo(
    () =>
      (accounts ?? [])
        .filter((a) => a.access.status === "on")
        .map((a) => ({ value: a.accountId, label: a.email })),
    [accounts],
  );
  const suggest = useCallback(
    (query: string) => (accountId ? suggestContacts(accountId, query) : Promise.resolve([])),
    [accountId],
  );

  const { tz, days } = screenDays({ view, anchor, accounts });
  const range = daysRange(days, tz);
  const answer = shownAnswer(load);
  const result =
    answer && answer.fromMs <= range.fromMs && answer.toMs >= range.toMs ? answer.result : null;
  const loading = load?.phase === "loading" && !result;
  const error = load?.phase === "failed" ? load.error : null;
  const anyone = people.length > 0;
  const canCreate = writableCalendars(accounts).some((w) => w.account.accountId === accountId);

  const add = (more: EmailAddress[]) => {
    const next = addPeople(people, more, account?.email ?? null);
    useMeetWithStore.setState({ people: next.people, note: next.note });
  };
  const remove = (address: string) =>
    useMeetWithStore.setState({
      people: people.filter((p) => p.address !== address),
      note: null,
    });

  // The first half hour, from now, in working hours, when you and everyone whose availability is
  // known are free; the calendar goes there with the new event open.
  const findTime = async () => {
    if (!accountId) return;
    const signal = query.current;
    const current = () => {
      const { draft, editor, quickAdd } = useEditStore.getState();
      return (
        !signal?.aborted &&
        !draft &&
        !editor &&
        !quickAdd &&
        useCalendarStore.getState().mode === "calendar"
      );
    };
    setSearching(true);
    useMeetWithStore.setState({ note: null });
    try {
      const from = roundUpToSlot(Date.now());
      const { fromMs, toMs } = searchRange(from, tz);
      const emails = people.map((p) => p.address);
      const found = await calendarAvailability(accountId, emails, fromMs, toMs);
      if (!current()) return;
      const slot = nextFreeSlot(knownBusy(found), FIND_MINUTES * 60_000, from, tz);
      const unknown =
        found.you.status === "unknown"
          ? "Your availability is unknown"
          : unknownNote(found, emails);
      if (slot === null) {
        useMeetWithStore.setState({
          note: [`No time in the next ${SEARCH_DAYS} days works for everyone.`, unknown]
            .filter(Boolean)
            .join(" "),
        });
        return;
      }
      const day = dateOf(slot, tz);
      const when = `${formatDay(day, { weekday: "short", month: "short", day: "numeric" })} at ${formatTime(slot, tz)}`;
      await useCalendarStore
        .getState()
        .goTo(day, useCalendarStore.getState().view === "month" ? "week" : undefined);
      if (!current() || useCalendarStore.getState().anchor !== day) return;
      if (!startDraft({ allDay: false, start: slot, end: slot + FIND_MINUTES * 60_000 })) return;
      useMeetWithStore.setState({
        note: unknown ? `${unknown}. Suggested time: ${when}.` : `Free ${when}.`,
      });
    } catch (e) {
      if (!current()) return;
      const err = toCommandError(e);
      if (err.code === "missing_scope") askAgain();
      useMeetWithStore.setState({ note: err.message });
    } finally {
      setSearching(false);
    }
  };

  const authorizing = signIn.phase === "authorizing";
  const status = (() => {
    if (error?.code === "missing_scope")
      return {
        text: "Allow Pheeme to see other people's availability.",
        action: authorizing ? (
          <Button size="sm" variant="ghost" onClick={cancel}>
            Cancel
          </Button>
        ) : (
          <Button
            size="sm"
            disabled={!accountId}
            onClick={() => accountId && void start({ kind: "availability", accountId })}
          >
            Allow
          </Button>
        ),
      };
    if (signIn.phase === "failed") return { text: signIn.error.message, action: null };
    if (error)
      return {
        text: error.message,
        action:
          error.code === "api_disabled" ? (
            <Button size="sm" onClick={() => void openExternal(CALENDAR_API_URL).catch(() => {})}>
              Turn on
            </Button>
          ) : (
            <Button size="sm" onClick={askAgain}>
              Try again
            </Button>
          ),
      };
    if (note) return { text: note, action: null };
    if (!anyone) return { text: "Their busy times show on your calendar.", action: null };
    if (!canCreate)
      return {
        text: "Choose an account with a writable calendar to create an event.",
        action: null,
      };
    if (view === "month") return { text: "Busy times show in Day and Week.", action: null };
    return { text: "Click a free time to invite them.", action: null };
  })();

  return (
    <section className="sidebar__section meet-with" aria-labelledby={headingId}>
      <h2 id={headingId} className="sidebar__heading">
        Meet with
      </h2>
      {options.length > 1 && (
        <Select
          className="meet-with__account"
          aria-label="Account to check availability with"
          value={accountId ?? ""}
          options={options}
          onChange={(id) => useMeetWithStore.setState({ accountId: id, note: null })}
        />
      )}
      <div className="meet-with__field">
        <RecipientField
          label="Add people"
          value={[]}
          onChange={add}
          suggest={accountId ? suggest : undefined}
        />
      </div>
      <ul className="meet-with__people" aria-label="People to meet with">
        {anyone ? (
          people.map((p, i) => {
            const person = personIn(result, p.address);
            const summary = personSummary(person, range.fromMs, range.toMs);
            return (
              <li key={p.address} className="meet-with__person" title={p.address}>
                <span
                  className="meet-with__dot"
                  style={{ background: personColor(i) }}
                  aria-hidden="true"
                />
                <span className="meet-with__name">{recipientLabel(p)}</span>
                <span
                  className="meet-with__summary"
                  title={
                    person?.status === "unknown" && person.reason !== "notFound"
                      ? `Google said: ${person.reason}`
                      : undefined
                  }
                >
                  {loading ? <Skeleton width="4em" /> : (summary ?? "")}
                </span>
                <IconButton
                  size="sm"
                  label={`Remove ${recipientLabel(p)}`}
                  icon={<X />}
                  onClick={() => remove(p.address)}
                />
              </li>
            );
          })
        ) : (
          <li className="meet-with__empty">
            Pick up to {MAX_PEOPLE} people to see when they're busy.
          </li>
        )}
      </ul>
      <div className="meet-with__actions">
        <Button
          size="sm"
          disabled={!anyone || !canCreate || searching || error?.code === "missing_scope"}
          onClick={() => void findTime()}
        >
          {searching ? "Finding…" : "Find a time"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!anyone}
          onClick={() => useMeetWithStore.setState({ people: [], note: null })}
        >
          Clear
        </Button>
      </div>
      <div className="meet-with__status" role="status">
        <span className="meet-with__status-text" title={status.text}>
          {status.text}
        </span>
        {status.action}
      </div>
    </section>
  );
}
