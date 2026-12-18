import { expect, type Locator, type Page, test } from "@playwright/test";

test.use({ timezoneId: "UTC", viewport: { width: 1180, height: 900 } });

const check = (page: Page, name: string) => page.getByRole("checkbox", { name, exact: true });

async function show(page: Page, names: string[], on: boolean) {
  for (const name of names) {
    const box = check(page, name);
    if ((await box.isChecked()) !== on) await box.click({ force: true });
    await expect(box).toBeChecked({ checked: on });
  }
}

/** Where `el` sits in the sidebar's scrolled content: scrolling doesn't change it, layout does. */
const placeOf = (el: Locator) =>
  el.evaluate((node) => {
    const scroller = node.closest(".sidebar__scroll")!;
    return (
      node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    );
  });

const PERSONAL = ["avery@example.com", "Team", "Holidays", "Tasks: My Tasks", "Tasks: Errands"];
const WORK = ["avery@example.org", "Tasks: Work"];

test("calendar sets save, switch by click and key, and never move the sidebar", async ({
  page,
}, testInfo) => {
  await page.clock.setFixedTime(new Date("2026-11-14T10:00:00Z"));
  await page.addInitScript(() => {
    localStorage.setItem("pheeme.calendar", JSON.stringify({ mode: "calendar", view: "week" }));
    localStorage.setItem("pheeme.theme-mode", "light");
  });
  await page.goto("/");
  const sets = page.getByRole("list", { name: "Calendar sets" });
  await expect(check(page, "Tasks: Work")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  // What's below the Sets section: naming a set must not move it.
  const agenda = page.getByRole("region", { name: "Agenda" });
  const top = () => placeOf(agenda);

  // Work: only the work account's calendar and list.
  await show(page, PERSONAL, false);
  await show(page, WORK, true);
  const before = await top();
  await page.getByRole("button", { name: "Save what's shown as a set" }).click();
  const field = page.getByRole("textbox", { name: "New set's name" });
  await expect(field).toBeFocused();
  expect(await top()).toBe(before);
  await page.screenshot({ path: testInfo.outputPath("naming.png") });
  await field.fill("Work");
  await field.press("Enter");
  const work = sets.getByRole("button", { name: /^Work/ });
  await expect(work).toHaveAttribute("aria-pressed", "true");

  // Personal: the rest.
  await show(page, WORK, false);
  await show(page, PERSONAL, true);
  await expect(work).toHaveAttribute("aria-pressed", "false");
  const atAdd = await top();
  await page.getByRole("button", { name: "New set from what's shown" }).click();
  expect(await top()).toBe(atAdd);
  await page.getByRole("textbox", { name: "New set's name" }).fill("Personal");
  await page.keyboard.press("Enter");
  const personal = sets.getByRole("button", { name: /^Personal/ });
  await expect(personal).toHaveAttribute("aria-pressed", "true");

  // One click switches every calendar and list; the set rows stay where they are (the agenda
  // below them follows what's shown, as it does for a tick).
  const atSwitch = await placeOf(personal);
  await work.click();
  await expect(work).toHaveAttribute("aria-pressed", "true");
  await expect(personal).toHaveAttribute("aria-pressed", "false");
  for (const name of WORK) await expect(check(page, name)).toBeChecked();
  for (const name of PERSONAL) await expect(check(page, name)).not.toBeChecked();
  expect(await placeOf(personal)).toBe(atSwitch);
  await work.hover();
  await page.screenshot({ path: testInfo.outputPath("work-active.png") });

  // The key 2 switches to the second set.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("2");
  await expect(personal).toHaveAttribute("aria-pressed", "true");
  for (const name of PERSONAL) await expect(check(page, name)).toBeChecked();
  for (const name of WORK) await expect(check(page, name)).not.toBeChecked();

  // The palette lists them.
  await page.keyboard.press("Control+k");
  const query = page.getByPlaceholder("Type a command");
  await expect(query).toBeFocused();
  await query.fill("show set");
  await expect(page.getByRole("option", { name: /Show set: Work/ })).toBeVisible();
  await page.getByRole("option", { name: /Show set: Work/ }).hover();
  await page.screenshot({ path: testInfo.outputPath("palette.png") });
  await page.getByRole("option", { name: /Show set: Work/ }).click();
  await expect(work).toHaveAttribute("aria-pressed", "true");

  // Kept over a reload (the preview's calendars start over, so neither matches what's shown).
  await page.reload();
  await expect(sets.getByRole("button", { name: /^Work/ })).toBeVisible();
  await expect(sets.getByRole("button", { name: /^Personal/ })).toBeVisible();
});
