import { expect, test, vi } from "vitest";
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
