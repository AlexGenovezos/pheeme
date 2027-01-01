import { describe, expect, test, vi } from "vitest";
import { formatDateValue } from "./DateField";
import { numericDate, parseDateText } from "./dateText";

describe("parseDateText", () => {
  test.each([
    ["2019-03-01", "2019-03-01"],
    ["2019/03/01", "2019-03-01"],
    ["2019/3/1", "2019-03-01"],
    ["3/1/2019", "2019-03-01"],
    ["3/1/19", "2019-03-01"],
    ["12/31/99", "1999-12-31"],
    ["Mar 1 2019", "2019-03-01"],
    ["mar 1, 2019", "2019-03-01"],
    ["March 1, 2019", "2019-03-01"],
    ["Sept. 3rd, 2019", "2019-09-03"],
    ["1 Mar 2019", "2019-03-01"],
    ["1st March 2019", "2019-03-01"],
    ["Fri, Nov 13, 2026", "2026-11-13"],
    ["Friday November 13 2026", "2026-11-13"],
    ["Mar 2019", "2019-03-01"],
    ["March 2019", "2019-03-01"],
    ["2019", "2019-01-01"],
    ["  2019 ", "2019-01-01"],
    ["Mar 5", "2026-03-05"],
    ["5 march", "2026-03-05"],
    ["Feb 29 2024", "2024-02-29"],
  ])("%j", (text, date) => expect(parseDateText(text, 2026)).toBe(date));

  test.each([
    "",
    "soon",
    "Feb 30 2019",
    "Feb 29 2023",
    "2019-02-30",
    "13/1/2019",
    "3/1/2019x",
    "Mar",
    "Ma 1 2019",
    "Mar 32 2019",
    "Mar 1 19",
    "201",
    "3/1/1",
    "Fri",
    "Mar 1 2019 2020",
    // The grid around these would need years of three or five digits.
    "1000",
    "Dec 31 9999",
  ])("rejects %j", (text) => expect(parseDateText(text, 2026)).toBeNull());
});

describe("in the user's language", () => {
  /** `parseDateText` as it loads for a user whose language is `locale`. */
  const parserIn = async (locale: string) => {
    const { DateTimeFormat } = Intl;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
      return new DateTimeFormat(locales ?? locale, options);
    });
    vi.resetModules();
    return (await import("./dateText")).parseDateText;
  };

  test.each("en-US en-GB de fr es it pt-BR pt-PT ru cs fi hu bg ja zh-CN ko vi lt".split(" "))(
    "the field's own text reads back in %s",
    async (locale) => {
      const parse = await parserIn(locale);
      for (let month = 1; month <= 12; month++)
        for (const day of ["01", "09", "13", "14", "15", "16", "17", "18", "19"]) {
          const date = `2026-${String(month).padStart(2, "0")}-${day}`;
          const shown = formatDateValue(date);
          expect(parse(shown), shown).toBe(date);
        }
    },
  );

  test("with only its day changed, the weekday no longer matters", async () => {
    const parse = await parserIn("fr");
    expect(parse("mar. 20 janv. 2026")).toBe("2026-01-20");
    expect(parse("mar 20 janv 2026")).toBe("2026-01-20");
    // "mar" is also how March starts.
    expect(parse("mar 2026")).toBe("2026-03-01");
  });
});

test("Gmail's dates want four-digit years", () => {
  expect(numericDate("01/31/2026", { fourDigitYear: true })).toBe("2026-01-31");
  expect(numericDate("2026/1/31", { fourDigitYear: true })).toBe("2026-01-31");
  expect(numericDate("01/31/26", { fourDigitYear: true })).toBeNull();
  expect(numericDate("01/31/26")).toBe("2026-01-31");
});
