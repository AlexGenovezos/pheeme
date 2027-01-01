// Getting an account's calendar going: allow access (an incremental Google sign-in), turn the
// Calendar API on in the user's own Google Cloud project, or retry after an error.
import { Button } from "../components/ui/Button";
import { formatListDate } from "../lib/dates";
import { type CalendarAccount, calendarSyncNow, openExternal, toCommandError } from "../lib/tauri";
import { useSignIn } from "../onboarding/useSignIn";
import { useEffect, useState } from "react";
import { useCalendarStore } from "./calendarStore";

export const CALENDAR_API_URL =
  "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com";
export const TASKS_API_URL = "https://console.cloud.google.com/apis/library/tasks.googleapis.com";

/** The account hasn't allowed calendar access yet (or Google no longer has it). */
export const needsAllow = (a: CalendarAccount) =>
  a.access.status === "unknown" || a.access.status === "missing_scope";

/**
 * **Allow calendar access**: Google's consent screen in the browser, for this account only. `sync`
 * then checks what the screen is for (the calendar, unless given): signing in works with the boxes
 * left unticked too, and the button comes back.
 */
export function AllowButton({
  account: { accountId },
  size = "sm",
  sync = calendarSyncNow,
}: {
  account: Pick<CalendarAccount, "accountId">;
  size?: "sm" | "md";
  sync?: (accountId: string) => Promise<{ status: string }>;
}) {
  const { state, start, cancel } = useSignIn();
  const [problem, setProblem] = useState<string | null>(null);
  const connected = state.phase === "connected";
  useEffect(() => {
    if (!connected) return;
    let stale = false;
    const check = async () => {
      let found: string | null = null;
      try {
        if ((await sync(accountId)).status === "missing_scope")
          found = "Pheeme still doesn't have access. Try again and tick every box at Google.";
      } catch (e) {
        found = toCommandError(e).message;
      }
      await useCalendarStore.getState().loadAccounts();
      if (stale || !found) return;
      setProblem(found);
      cancel();
    };
    void check();
    return () => {
      stale = true;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once per sign-in
  }, [connected]);
  // Allowed: the first sync runs now, and the sidebar fills in when it reports back.
  if (connected)
    return (
      <span className="cal-access__waiting" role="status">
        Downloading your calendars…
      </span>
    );
  if (state.phase === "authorizing")
    return (
      <span className="cal-access__waiting" role="status">
        Finish in your browser…{" "}
        <Button size="sm" variant="ghost" onClick={cancel}>
          Cancel
        </Button>
      </span>
    );
  const error = state.phase === "failed" ? state.error.message : problem;
  return (
    <span className="cal-access__allow">
      <Button
        size={size}
        variant="primary"
        onClick={() => {
          setProblem(null);
          void start({ kind: "calendar", accountId });
        }}
      >
        Allow calendar access
      </Button>
      {error && (
        <span className="cal-access__error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

/**
 * "Check again" after turning an API on, or "Try again" after an error: runs `sync` for the account, then `reload`
 * refreshes what the screen shows. Calendar and Tasks each pass their own sync call and their own classes.
 */
export function CheckAgain({
  sync,
  reload,
  label,
  className = "cal-access__allow",
  errorClassName = "cal-access__error",
}: {
  sync: () => Promise<unknown>;
  reload: () => void;
  label: string;
  className?: string;
  errorClassName?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = async () => {
    setBusy(true);
    setError(null);
    try {
      await sync();
    } catch (e) {
      setError(toCommandError(e).message);
    } finally {
      setBusy(false);
      reload();
    }
  };
  return (
    <span className={className}>
      <Button size="sm" disabled={busy} onClick={() => void check()}>
        {busy ? "Checking…" : label}
      </Button>
      {error && (
        <span className={errorClassName} role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

/** `CheckAgain` for an account's calendar. */
export function CheckAgainButton({ account, label }: { account: CalendarAccount; label: string }) {
  return (
    <CheckAgain
      label={label}
      sync={() => calendarSyncNow(account.accountId)}
      reload={() => void useCalendarStore.getState().loadAccounts()}
    />
  );
}

export const openApiPage = (url: string) => void openExternal(url).catch(() => {});

/** One line on how the account's calendar sync is going. */
export function syncLine(account: CalendarAccount): string {
  const { access } = account;
  switch (access.status) {
    case "on":
      return access.syncedAt ? `Updated ${formatListDate(access.syncedAt)}` : "Downloading…";
    case "api_disabled":
      return "The Google Calendar API is off in your Google Cloud project.";
    case "error":
      return `Couldn't update: ${access.message ?? "unknown error"}`;
    default:
      return "Calendar access not allowed yet.";
  }
}

/** What an account not yet showing its calendars needs, as a compact block (sidebar). */
export function AccountAccess({ account }: { account: CalendarAccount }) {
  if (needsAllow(account)) return <AllowButton account={account} />;
  if (account.access.status === "api_disabled")
    return (
      <span className="cal-access__allow">
        <Button size="sm" onClick={() => openApiPage(account.access.enableUrl ?? CALENDAR_API_URL)}>
          Turn on the Calendar API
        </Button>
        <CheckAgainButton account={account} label="Check again" />
      </span>
    );
  if (account.access.status === "error")
    return <CheckAgainButton account={account} label="Try again" />;
  return null;
}
