// Dates as people type them into a date field, read as `YYYY-MM-DD`: numbers (`2019-03-01`,
// `2019/03/01`, and month first as in Gmail's US form: `3/1/2019`, `3/1/19`), month names
// (`Mar 1 2019`, `March 1, 2019`, `1 Mar 2019`, the field's own `Fri, Nov 13, 2026`), a month
// (`March 2019`, its 1st), a day this year (`Mar 1`) or a year (`2019`, Jan 1). Month and weekday
// names are English or the user's language, and the field's own text reads back in any language
// that writes Gregorian dates in 0-9 ("2026年1月13日(火)"). A day that doesn't exist (Feb 30) isn't a date.

const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM-DD` when the day exists; null otherwise. */
function ymd(year: number, month: number, day: number): string | null {
  // 1001–9998, so the grid around the date (a week either side) still has four-digit years.
  if (year < 1001 || year > 9998 || month < 1 || month > 12 || day < 1) return null;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day > last ? null : `${year}-${pad(month)}-${pad(day)}`;
}

/** A two-digit year as POSIX reads one: 69–99 are 1969–1999, the rest 2000–2068. */
const fullYear = (yy: string) =>
  yy.length === 2 ? Number(yy) + (Number(yy) >= 69 ? 1900 : 2000) : Number(yy);

/**
 * A date written in numbers: `2026/01/31`, `2026-01-31`, or month first `1/31/2026` (and `1/31/26`
 * unless `fourDigitYear`, as Gmail's operators want).
 */
export function numericDate(text: string, { fourDigitYear = false } = {}): string | null {
  const t = text.trim();
  const iso = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(t);
  if (iso) return ymd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = (
    fourDigitYear ? /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/ : /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/
  ).exec(t);
  return us ? ymd(fullYear(us[3]), Number(us[1]), Number(us[2])) : null;
}

let names: { months: string[][]; weekdays: string[] } | undefined;
/** Month names (each month's spellings) and weekday names, in English and the user's language. */
function nameLists() {
  if (names) return names;
  const spell = (locale: string | undefined, options: Intl.DateTimeFormatOptions, date: Date) =>
    new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" })
      .format(date)
      .toLowerCase()
      .replace(/\.$/, "");
  const locales = ["en-US", undefined];
  const months = Array.from({ length: 12 }, (_, m) => {
    const date = new Date(Date.UTC(2000, m, 1));
    return [
      ...new Set(
        locales.flatMap((l) => [
          spell(l, { month: "long" }, date),
          spell(l, { month: "short" }, date),
        ]),
      ),
    ];
  });
  // Jan 2 2000 was a Sunday.
  const weekdays = Array.from({ length: 7 }, (_, d) => {
    const date = new Date(Date.UTC(2000, 0, 2 + d));
    return locales.flatMap((l) => [
      spell(l, { weekday: "long" }, date),
      spell(l, { weekday: "short" }, date),
    ]);
  }).flat();
  names = { months, weekdays };
  return names;
}

/** The month (1–12) a word names: a spelling, or the start (3 letters or more) of only one. */
function monthOf(word: string): number | null {
  const { months } = nameLists();
  const exact = months.findIndex((spellings) => spellings.includes(word));
  if (exact >= 0) return exact + 1;
  if (word.length < 3) return null;
  const starts = months.flatMap((spellings, m) =>
    spellings.some((s) => s.startsWith(word)) ? [m] : [],
  );
  return starts.length === 1 ? starts[0] + 1 : null;
}

const isWeekday = (word: string) => {
  const { weekdays } = nameLists();
  return weekdays.includes(word) || (word.length >= 3 && weekdays.some((w) => w.startsWith(word)));
};

/** How the date field writes its date: "Fri, Nov 13, 2026". */
export const SHOWN_DATE: Intl.DateTimeFormatOptions = {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
};

let shown: RegExp[] | undefined;
/** The date field's own text, one pattern a month, with any weekday, day and year. */
function shownPatterns() {
  if (shown) return shown;
  const format = new Intl.DateTimeFormat(undefined, { ...SHOWN_DATE, timeZone: "UTC" });
  // Another calendar's years and months aren't the ones `ymd` counts.
  if (format.resolvedOptions().calendar !== "gregory") return (shown = []);
  const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const partsOf = (month: number, day: number) =>
    format.formatToParts(new Date(Date.UTC(2000, month, day)));
  const weekdays = Array.from({ length: 7 }, (_, d) =>
    literal(partsOf(0, d + 1).find((p) => p.type === "weekday")?.value ?? ""),
  ).join("|");
  shown = Array.from({ length: 12 }, (_, m) => {
    const pattern = partsOf(m, 1).map(({ type, value }) => {
      if (type === "weekday") return `(?:${weekdays})`;
      if (type === "day") return "(?<day>\\d{1,2})";
      if (type === "year") return "(?<year>\\d{4})";
      return literal(value);
    });
    return new RegExp(`^${pattern.join("")}$`, "i");
  });
  return shown;
}

function shownDate(text: string): string | null {
  for (const [m, pattern] of shownPatterns().entries()) {
    const found = pattern.exec(text.trim())?.groups;
    if (found) return ymd(Number(found.year), m + 1, Number(found.day));
  }
  return null;
}

/** What someone typed as a date, as `YYYY-MM-DD`; null when it isn't one. */
export function parseDateText(text: string, thisYear = new Date().getFullYear()): string | null {
  const exact = numericDate(text) ?? shownDate(text);
  if (exact) return exact;
  const words = text
    .toLowerCase()
    .replace(/[,.]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/^(\d{1,2})(st|nd|rd|th)$/, "$1"));
  // A weekday in front ("Fri, Nov 13, 2026") says nothing the date doesn't. It can also be how a
  // month starts (French "mar."), so it's read as one first.
  return (
    dateOfWords(words, thisYear) ??
    (words.length > 1 && isWeekday(words[0]) ? dateOfWords(words.slice(1), thisYear) : null)
  );
}

function dateOfWords(words: string[], thisYear: number): string | null {
  const shape = words
    .map((w) => (/^\d{4}$/.test(w) ? "y" : /^\d{1,2}$/.test(w) ? "d" : monthOf(w) ? "m" : "?"))
    .join("");
  const n = (i: number) => Number(words[i]);
  const m = (i: number) => monthOf(words[i])!;
  switch (shape) {
    case "y":
      return ymd(n(0), 1, 1);
    case "my":
      return ymd(n(1), m(0), 1);
    case "mdy":
      return ymd(n(2), m(0), n(1));
    case "dmy":
      return ymd(n(2), m(1), n(0));
    case "md":
      return ymd(thisYear, m(0), n(1));
    case "dm":
      return ymd(thisYear, m(1), n(0));
    default:
      return null;
  }
}
