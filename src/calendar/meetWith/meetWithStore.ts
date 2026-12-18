// The people picked in "Meet with", the account asked about them, and Google's last answer. Kept in
// memory only: who you looked up isn't written anywhere, and a restart starts with nobody.
import { create } from "zustand";
import type {
  AvailabilityResult,
  CalendarAccount,
  CommandError,
  EmailAddress,
} from "../../lib/tauri";
import type { Guest } from "../eventForm";

/** Google's answer and the time it covers (`[fromMs, toMs)`): outside it, nothing is known. */
export interface MeetAnswer {
  result: AvailabilityResult;
  fromMs: number;
  toMs: number;
}

export type MeetLoad =
  | { key: string; phase: "loading"; answer: MeetAnswer | null }
  | { key: string; phase: "loaded"; answer: MeetAnswer }
  | { key: string; phase: "failed"; error: CommandError };

interface MeetWithState {
  people: EmailAddress[];
  /** The account chosen in the sidebar; null: the one new events go on. */
  accountId: string | null;
  /** Bumped to ask Google again (Try again, after allowing access, now and then while open). */
  reload: number;
  /** The query for the current people, account and days; null with nobody picked. */
  load: MeetLoad | null;
  /** The sidebar's last word (someone left out, the time found). */
  note: string | null;
}

export const useMeetWithStore = create<MeetWithState>(() => ({
  people: [],
  accountId: null,
  reload: 0,
  load: null,
  note: null,
}));

export const askAgain = () => useMeetWithStore.setState((s) => ({ reload: s.reload + 1 }));

/**
 * The account free/busy is asked of: the one chosen while its calendar access is on, else
 * `fallback` (where new events go).
 */
export function meetAccountId(
  accounts: CalendarAccount[] | null,
  chosen: string | null,
  fallback: string | undefined,
): string | null {
  const on = (accounts ?? []).filter((a) => a.access.status === "on");
  return on.find((a) => a.accountId === chosen)?.accountId ?? fallback ?? null;
}

/** The answer to draw: the last one for these people and account, kept while the next loads. */
export function shownAnswer(load: MeetLoad | null): MeetAnswer | null {
  return load?.phase === "failed" ? null : (load?.answer ?? null);
}

/** The people as guests of a new event (empty with nobody picked). */
export const meetingGuests = (): Guest[] =>
  useMeetWithStore
    .getState()
    .people.map((p) => ({ name: p.name, address: p.address, optional: false }));
