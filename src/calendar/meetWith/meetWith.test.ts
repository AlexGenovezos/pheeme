import { describe, expect, test } from "vitest";
import type { AvailabilityResult, CalendarAccount } from "../../lib/tauri";
import { zonedMs } from "../dates";
import { daysRange } from "../views";
import { addPeople, clashNote, dayOverlay, MAX_PEOPLE, personSummary, spanOnDay } from "./meetWith";
import { meetAccountId } from "./meetWithStore";

const NY = "America/New_York";
const at = (date: string, h: number, m = 0, tz = NY) => zonedMs(date, h * 60 + m, tz);
const ana = { name: "Ana Lopez", address: "ana@example.com" };
const ben = { name: null, address: "ben@example.com" };

const result = (guests: AvailabilityResult["guests"]): AvailabilityResult => ({
  you: { email: "me@example.com", status: "known", busy: [] },
  guests,
});

describe("addPeople", () => {
  test("adds new addresses in order, keeping names and dropping repeats in any case", () => {
    const { people, note } = addPeople(
      [ana],
      [
        { name: " Ben ", address: "ben@example.com" },
        { name: null, address: "ANA@example.com" },
      ],
      "me@example.com",
    );
    expect(people).toEqual([ana, { name: "Ben", address: "ben@example.com" }]);
    expect(note).toBeNull();
  });

  test("turns away what isn't an address, the account itself and anyone past the limit", () => {
    expect(addPeople([], [{ name: null, address: "not an address" }], null).note).toBe(
      "“not an address” isn't an email address.",
    );
    const self = addPeople([], [{ name: null, address: "Me@Example.com" }], "me@example.com");
    expect(self.people).toEqual([]);
    expect(self.note).toBe("Your own busy time is already on the calendar.");
    const full = Array.from({ length: MAX_PEOPLE }, (_, i) => ({
      name: null,
      address: `p${i}@x.com`,
    }));
    const over = addPeople(full, [{ name: null, address: "late@x.com" }], null);
    expect(over.people).toHaveLength(MAX_PEOPLE);
    expect(over.note).toBe(`Up to ${MAX_PEOPLE} people at a time.`);
  });
});

describe("spanOnDay", () => {
  test("places a stretch by the calendar's wall clock and clips it at midnight", () => {
    expect(
      spanOnDay(
        { startMs: at("2026-11-16", 9, 30), endMs: at("2026-11-16", 11) },
        "2026-11-16",
        NY,
      ),
    ).toEqual({ start: 570, end: 660 });
    const overnight = { startMs: at("2026-11-16", 22), endMs: at("2026-11-17", 2) };
    expect(spanOnDay(overnight, "2026-11-16", NY)).toEqual({ start: 1320, end: 1440 });
    expect(spanOnDay(overnight, "2026-11-17", NY)).toEqual({ start: 0, end: 120 });
    expect(spanOnDay(overnight, "2026-11-18", NY)).toBeNull();
  });

  test("a colleague's busy hour lands at the calendar's own time, whatever zone it was set in", () => {
    // 15:00–16:00 in London is 10:00–11:00 in New York.
    const london = {
      startMs: at("2026-11-16", 15, 0, "Europe/London"),
      endMs: at("2026-11-16", 16, 0, "Europe/London"),
    };
    expect(spanOnDay(london, "2026-11-16", NY)).toEqual({ start: 600, end: 660 });
  });
});

describe("dayOverlay", () => {
  test("merges everyone's known busy time and gives each person a lane in their colour", () => {
    const answer = result([
      {
        email: "ana@example.com",
        status: "known",
        busy: [{ startMs: at("2026-11-16", 9), endMs: at("2026-11-16", 10) }],
      },
      {
        email: "ben@example.com",
        status: "known",
        busy: [{ startMs: at("2026-11-16", 9, 30), endMs: at("2026-11-16", 11) }],
      },
    ]);
    const overlay = dayOverlay([ana, ben], answer, "2026-11-16", NY);
    expect(overlay.busy).toEqual([{ start: 540, end: 660 }]);
    expect(overlay.lanes.map((l) => [l.address, l.spans])).toEqual([
      ["ana@example.com", [{ start: 540, end: 600 }]],
      ["ben@example.com", [{ start: 570, end: 660 }]],
    ]);
    expect(overlay.lanes[0].color).not.toBe(overlay.lanes[1].color);
  });

  test("someone whose availability isn't shared shades nothing, so nobody looks free by mistake", () => {
    const answer = result([{ email: "ana@example.com", status: "unknown", reason: "notFound" }]);
    const overlay = dayOverlay([ana], answer, "2026-11-16", NY);
    expect(overlay.busy).toEqual([]);
    expect(overlay.lanes[0].spans).toEqual([]);
    expect(dayOverlay([ana], null, "2026-11-16", NY).busy).toEqual([]);
  });
});

test("personSummary counts busy times in the days shown, and says when it isn't shared", () => {
  const { from: fromMs, to: toMs } = daysRange(["2026-11-16", "2026-11-17"], NY);
  const busy = [
    { startMs: at("2026-11-16", 9), endMs: at("2026-11-16", 10) },
    { startMs: at("2026-11-17", 9), endMs: at("2026-11-17", 10) },
    { startMs: at("2026-11-18", 9), endMs: at("2026-11-18", 10) },
  ];
  expect(personSummary(null, fromMs, toMs)).toBeNull();
  expect(personSummary({ email: "a", status: "known", busy }, fromMs, toMs)).toBe("2 busy");
  expect(personSummary({ email: "a", status: "known", busy: busy.slice(0, 1) }, fromMs, toMs)).toBe(
    "1 busy",
  );
  expect(personSummary({ email: "a", status: "known", busy: [] }, fromMs, toMs)).toBe("Free");
  expect(personSummary({ email: "a", status: "unknown", reason: "notFound" }, fromMs, toMs)).toBe(
    "Not shared",
  );
});

describe("clashNote", () => {
  const week = daysRange(["2026-11-16", "2026-11-22"], NY);
  const answer = {
    fromMs: week.from,
    toMs: week.to,
    result: result([
      {
        email: "ana@example.com",
        status: "known",
        busy: [{ startMs: at("2026-11-16", 9), endMs: at("2026-11-16", 10) }],
      },
      { email: "ben@example.com", status: "unknown", reason: "notFound" },
    ]),
  };

  test("names who is busy, then whose availability isn't known, else says they're free", () => {
    expect(clashNote([ana, ben], answer, at("2026-11-16", 9, 30), at("2026-11-16", 10, 30))).toBe(
      "Ana Lopez is busy then.",
    );
    expect(clashNote([ana, ben], answer, at("2026-11-16", 10), at("2026-11-16", 11))).toBe(
      "ben@example.com: availability not shared.",
    );
    expect(clashNote([ana], answer, at("2026-11-16", 10), at("2026-11-16", 11))).toBe(
      "They're free then.",
    );
  });

  test("says nothing without an answer covering the time", () => {
    expect(clashNote([ana], null, at("2026-11-16", 10), at("2026-11-16", 11))).toBeNull();
    expect(clashNote([ana], answer, at("2026-11-23", 10), at("2026-11-23", 11))).toBeNull();
  });
});

test("meetAccountId keeps the chosen account while its calendar is on, else falls back", () => {
  const account = (accountId: string, status: string) =>
    ({ accountId, access: { status } }) as unknown as CalendarAccount;
  const accounts = [account("a", "on"), account("b", "on"), account("c", "missing_scope")];
  expect(meetAccountId(accounts, "b", "a")).toBe("b");
  expect(meetAccountId(accounts, "c", "a")).toBe("a");
  expect(meetAccountId(accounts, null, undefined)).toBeNull();
});
