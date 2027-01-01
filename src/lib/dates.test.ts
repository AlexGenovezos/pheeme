import { afterEach, expect, test, vi } from "vitest";
import { formatFullDate, formatListDate } from "./dates";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const NOW = new Date(2026, 11, 3, 15, 30).getTime();
const at = (y: number, m: number, d: number, h = 9, min = 5) => new Date(y, m, d, h, min).getTime();

test("matches toLocale* for each age of date, in any locale", () => {
  const cases: Array<[number, (d: Date, l?: string) => string]> = [
    [at(2026, 11, 3), (d, l) => d.toLocaleTimeString(l, { hour: "numeric", minute: "2-digit" })],
    [at(2026, 11, 1), (d, l) => d.toLocaleDateString(l, { weekday: "short" })],
    [at(2026, 5, 4), (d, l) => d.toLocaleDateString(l, { month: "short", day: "numeric" })],
    [
      at(2024, 5, 4),
      (d, l) => d.toLocaleDateString(l, { year: "numeric", month: "short", day: "numeric" }),
    ],
  ];
  for (const locale of [undefined, "en-US", "de-DE", "ja-JP"])
    for (const [ts, expected] of cases)
      expect(formatListDate(ts, NOW, locale)).toBe(expected(new Date(ts), locale));
});

test("the sixth day back shows its weekday after the clocks go back", () => {
  vi.stubEnv("TZ", "America/New_York");
  try {
    // The clocks went back on November 1, so October 29 began 6 days and an hour before November 4.
    const ts = at(2026, 9, 29, 0, 30);
    // A locale no other test uses: formatters are kept, with the time zone they were made in.
    expect(formatListDate(ts, at(2026, 10, 4), "en-CA")).toBe("Thu");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("the full date matches toLocaleString", () => {
  const ts = at(2026, 5, 4, 14, 7);
  for (const locale of [undefined, "en-GB", "fr-FR"])
    expect(formatFullDate(ts, locale)).toBe(
      new Date(ts).toLocaleString(locale, {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
    );
});

test("builds each formatter once, and again after a minute", () => {
  const Real = Intl.DateTimeFormat;
  let made = 0;
  class Counting extends Real {
    constructor(...args: ConstructorParameters<typeof Real>) {
      super(...args);
      made++;
    }
  }
  vi.stubGlobal("Intl", { ...Intl, DateTimeFormat: Counting });
  // Only the clock: fake timers would also wrap `Intl.DateTimeFormat`.
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  try {
    formatListDate(at(2026, 11, 3), NOW, "en-US");
    const first = made;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 50; i++) formatListDate(at(2026, 11, 3, 8, i), NOW, "en-US");
    expect(made).toBe(first);
    vi.setSystemTime(NOW + 61_000);
    formatListDate(at(2026, 11, 3), NOW, "en-US");
    expect(made).toBe(first + 1);
  } finally {
    vi.unstubAllGlobals();
  }
});
