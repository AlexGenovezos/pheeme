const formatters = new Map<string, Intl.DateTimeFormat>();
/** When `formatters` was last emptied. */
let clearedAt = 0;
/** A formatter fixes the computer's time zone and language when it is made, so the cache is rebuilt now and then. */
const KEEP_MS = 60_000;

/**
 * One `Intl.DateTimeFormat` per locale and options. Building one is the slow part of `toLocaleTimeString` and its
 * kin (they make a fresh formatter on every call), and a list formats a date for every row it draws. The cache is
 * emptied each minute, so a computer that changes zone or language shows it soon after, as the originals did.
 */
function formatter(locale: string | undefined, options: Intl.DateTimeFormatOptions) {
  const at = Date.now();
  if (at - clearedAt > KEEP_MS || at < clearedAt) {
    formatters.clear();
    clearedAt = at;
  }
  const key = `${locale ?? ""}|${JSON.stringify(options)}`;
  let format = formatters.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, format);
  }
  return format;
}

const TIME = { hour: "numeric", minute: "2-digit" } as const;
const WEEKDAY = { weekday: "short" } as const;
const DAY = { month: "short", day: "numeric" } as const;
const DATE = { year: "numeric", month: "short", day: "numeric" } as const;
const FULL = {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
} as const;

/**
 * List timestamps the way mail clients do: time today, weekday this week,
 * day and month this year, full date before that. Locale-aware.
 */
export function formatListDate(ts: number, now: number = Date.now(), locale?: string): string {
  const d = new Date(ts);
  const n = new Date(now);
  const startOfToday = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  if (ts >= startOfToday) return formatter(locale, TIME).format(d);
  // Counted in calendar days: a day the clocks change on isn't 24 hours.
  const sixDaysBack = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 6).getTime();
  if (ts >= sixDaysBack) return formatter(locale, WEEKDAY).format(d);
  if (d.getFullYear() === n.getFullYear()) return formatter(locale, DAY).format(d);
  return formatter(locale, DATE).format(d);
}

/** Header timestamp in the reading pane. */
export function formatFullDate(ts: number, locale?: string): string {
  return formatter(locale, FULL).format(new Date(ts));
}
