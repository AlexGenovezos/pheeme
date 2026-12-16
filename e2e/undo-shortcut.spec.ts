import { expect, test } from "@playwright/test";

// On a Mac, Cmd+Z and Ctrl+Z both take back an archive, as the toast's Undo does.
test.use({
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
});

for (const key of ["Control+z", "Meta+z"]) {
  test(`${key} brings back an archived conversation`, async ({ page }, testInfo) => {
    const list = page.getByRole("listbox", { name: /conversations$/ });
    const rows = list.getByRole("option");
    await page.goto("/");
    await expect(rows.first()).toBeVisible();

    const id = await rows.first().getAttribute("id");
    const row = list.locator(`[id="${id}"]`);
    await row.click();
    await page.keyboard.press("e");
    const toast = page.getByRole("status").filter({ hasText: "Archived" });
    await expect(toast).toBeVisible();
    await expect(row).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("archived.png") });

    await page.keyboard.press(key);
    await expect(toast).toHaveCount(0);
    await expect(row).toHaveCount(1);
    await page.screenshot({ path: testInfo.outputPath("undone.png") });
  });
}
