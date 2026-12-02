import { describe, expect, test } from "vitest";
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

test("Gmail's dates want four-digit years", () => {
  expect(numericDate("01/31/2026", { fourDigitYear: true })).toBe("2026-01-31");
  expect(numericDate("2026/1/31", { fourDigitYear: true })).toBe("2026-01-31");
  expect(numericDate("01/31/26", { fourDigitYear: true })).toBeNull();
  expect(numericDate("01/31/26")).toBe("2026-01-31");
});
