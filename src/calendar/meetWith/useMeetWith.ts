// Asking Google about the people in Meet with: one freeBusy query for the days on screen whenever
// the people, the account or the days change, and again every few minutes while anyone is picked
// (their calendars change where sync never sees). Mounted once, by the calendar screen, so the
// overlay keeps up with the grid even while the sidebar is hidden.
import { useEffect } from "react";
import { calendarAvailability, toCommandError } from "../../lib/tauri";
import { defaultCalendar } from "../actions";
import { screenDays, useCalendarStore } from "../calendarStore";
import { daysRange } from "../views";
import { askAgain, meetAccountId, type MeetLoad, useMeetWithStore } from "./meetWithStore";

/** How often the people's busy time is asked again while they're shown. */
const REFRESH_MS = 5 * 60_000;

/** The account Meet with asks about, as the sidebar, the grid and new events see it. */
export function useMeetAccountId(): string | null {
  const accounts = useCalendarStore((s) => s.accounts);
  const chosen = useMeetWithStore((s) => s.accountId);
  return meetAccountId(accounts, chosen, defaultCalendar()?.account.accountId);
}

export function useMeetWithSync() {
  const accountId = useMeetAccountId();
  const view = useCalendarStore((s) => s.view);
  const anchor = useCalendarStore((s) => s.anchor);
  const accounts = useCalendarStore((s) => s.accounts);
  const people = useMeetWithStore((s) => s.people);
  const reload = useMeetWithStore((s) => s.reload);
  const { tz, days } = screenDays({ view, anchor, accounts });
  const { from: fromMs, to: toMs } = daysRange(days, tz);
  const emails = people.map((p) => p.address);
  // Who it's about: an answer about them is kept on screen while the next days load.
  const who = `${accountId}|${emails.join(",")}`;
  const key = `${who}|${fromMs}|${toMs}|${reload}`;

  useEffect(() => {
    if (!accountId || emails.length === 0) {
      useMeetWithStore.setState({ load: null });
      return;
    }
    let live = true;
    const set = (load: MeetLoad) => live && useMeetWithStore.setState({ load });
    const before = useMeetWithStore.getState().load;
    set({
      key,
      phase: "loading",
      answer:
        before?.phase !== "failed" && before?.key.startsWith(`${who}|`) ? before.answer : null,
    });
    calendarAvailability(accountId, emails, fromMs, toMs).then(
      (result) => set({ key, phase: "loaded", answer: { result, fromMs, toMs } }),
      (e) => set({ key, phase: "failed", error: toCommandError(e) }),
    );
    return () => {
      live = false;
    };
    // `key` names everything the query depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const anyone = emails.length > 0;
  useEffect(() => {
    if (!anyone) return;
    const timer = window.setInterval(askAgain, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [anyone]);
}
