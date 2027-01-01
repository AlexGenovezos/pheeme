import { expect, test, vi } from "vitest";
import { decodeText } from "./decodeText";
import { readSheets } from "./SheetView";

const at = vi.hoisted(() => new Date(Date.UTC(2026, 2, 5, 14, 30)));
vi.mock("read-excel-file/browser", () => ({
  default: async () => [{ sheet: "Shifts", data: [[at]] }],
}));

test("a cell's time shows as the sheet has it, in any time zone", async () => {
  // Read as UTC by the library; a worker can't change its time zone, so check what's asked for.
  const shown = at.toLocaleString(undefined, { timeZone: "UTC" });
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  const [sheet] = await readSheets(new ArrayBuffer(0), "xlsx", "shifts.xlsx");
  expect(format).toHaveBeenCalledWith(undefined, { timeZone: "UTC" });
  expect(sheet.rows[0][0]).toBe(shown);
});

test.each([
  ["UTF-16 with its mark", [0xff, 0xfe, 0x5a, 0, 0xfc, 0], "Zü"],
  ["UTF-8", [0x5a, 0xc3, 0xbc], "Zü"],
  ["Windows-1252, which isn't valid UTF-8", [0x5a, 0xfc], "Zü"],
])("a CSV saved as %s keeps its letters", async (_, bytes, text) => {
  const [sheet] = await readSheets(new Uint8Array(bytes).buffer, "csv", "names.csv");
  expect(sheet.rows).toEqual([[text]]);
});

test("text cut in the middle of a UTF-8 character is still UTF-8", () => {
  expect(decodeText(new Uint8Array([0xc3, 0xbc, 0xc3]).buffer, true)).toBe("ü");
});
