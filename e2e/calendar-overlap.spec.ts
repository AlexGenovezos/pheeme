import { expect, test } from "@playwright/test";
import { replaceCalendarEvents } from "./previewHooks";

test.use({ timezoneId: "America/New_York" });

test("overlapping events stay wider, readable and reachable as the week resizes", async ({
  page,
}, testInfo) => {
  await page.clock.setFixedTime(new Date("2026-11-11T16:00:00Z"));
  await page.setViewportSize({ width: 1600, height: 1000 });
  await replaceCalendarEvents(
    page,
    [
      { summary: "Morning", start: "2026-11-11T06:00", end: "2026-11-11T11:30" },
      { summary: "Byzantine Chant Workshop", start: "2026-11-11T10:00", end: "2026-11-11T17:00" },
      { summary: "LEGOS of Learning", start: "2026-11-11T13:00", end: "2026-11-11T21:00" },
      { summary: "Wedding Tyler Bethke", start: "2026-11-11T15:00", end: "2026-11-11T16:00" },
      { summary: "Great Vespers", start: "2026-11-11T17:00", end: "2026-11-11T18:00" },
    ].map((e) => ({ ...e, canEdit: true })),
  );
  await page.goto("/");
  await page.getByRole("radio", { name: "Calendar" }).click();
  const chant = page.getByRole("button", { name: /^Byzantine Chant Workshop,/ });
  const legos = page.getByRole("button", { name: /^LEGOS of Learning,/ });
  const wedding = page.getByRole("button", { name: /^Wedding Tyler Bethke,/ });
  const column = page.locator('.cal-grid__column[data-date="2026-11-11"]');
  await expect(chant).toBeVisible();
  await page.locator(".cal-grid__scroll").evaluate((el) => (el.scrollTop = 288));

  for (const width of [1600, 1040]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.mouse.move(0, 0);
    await legos.evaluate((el) => el.blur());
    const day = (await column.boundingBox())!;
    for (const card of [chant, legos, wedding]) {
      const bounds = (await card.boundingBox())!;
      expect(bounds.width).toBeGreaterThan(day.width / 3);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(day.x + day.width);
    }
    const title = chant.locator(".cal-event__title");
    await expect(title).toHaveCSS("white-space", "normal");
    expect((await title.boundingBox())!.height).toBeGreaterThan(
      await title.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight)),
    );
    const content = legos.locator(".cal-event__content");
    const chantLeft = (await chant.boundingBox())!.x;
    expect((await content.boundingBox())!.x + (await content.boundingBox())!.width).toBeLessThan(
      chantLeft,
    );
    await page.screenshot({ path: testInfo.outputPath(`overlap-${width}.png`) });

    // Hover raises the background event and exposes the rest of its title, without a reflow.
    const before = await legos.boundingBox();
    await legos.hover({ position: { x: 8, y: 8 } });
    expect(await legos.boundingBox()).toEqual(before);
    expect(await legos.evaluate((el) => Number(getComputedStyle(el).zIndex))).toBeGreaterThan(
      await chant.evaluate((el) => Number(getComputedStyle(el).zIndex)),
    );
    expect((await content.boundingBox())!.x + (await content.boundingBox())!.width).toBeGreaterThan(
      chantLeft,
    );
    await page.screenshot({ path: testInfo.outputPath(`overlap-hover-${width}.png`) });

    // Keyboard focus reveals the same area, and the event remains a normal accessible button.
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    await legos.focus();
    await expect(legos).toBeFocused();
    expect(await legos.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
    expect((await content.boundingBox())!.x + (await content.boundingBox())!.width).toBeGreaterThan(
      chantLeft,
    );
  }

  await wedding.click({ position: { x: 8, y: 8 } });
  await expect(page.getByRole("dialog", { name: "Wedding Tyler Bethke" })).toBeVisible();
});

test("a later event cannot cover the bottom lines of a wrapped tall-card title", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-11-11T16:00:00Z"));
  await page.setViewportSize({ width: 1200, height: 1000 });
  await page.addInitScript(() => {
    localStorage.setItem("pheeme.calendar", JSON.stringify({ mode: "calendar", view: "week" }));
  });
  await replaceCalendarEvents(
    page,
    [
      { summary: "Byzantine Chant Workshop", start: "2026-11-11T09:00", end: "2026-11-11T16:00" },
      { summary: "Later event", start: "2026-11-11T10:00", end: "2026-11-11T11:00" },
    ].map((e) => ({ ...e, meeting: null })),
  );
  await page.goto("/");
  await page.addStyleTag({
    content:
      ".cal-grid__head, .cal-grid__band, .cal-grid__body { grid-template-columns: var(--calendar-gutter-width) repeat(7, 110px); }",
  });
  const event = page.getByRole("button", { name: /^Byzantine Chant Workshop,/ });
  await expect(event).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.locator(".cal-grid__scroll").evaluate((el) => (el.scrollTop = 384));
  await page.mouse.move(0, 0);
  const foreground = (await page.getByRole("button", { name: /^Later event,/ }).boundingBox())!;
  const titleClear = await event.locator(".cal-event__title").evaluate((el, front) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return [...range.getClientRects()].every((r) => r.bottom <= front.y || r.right <= front.x);
  }, foreground);
  expect(titleClear).toBe(true);
});

test("a card whose strip is narrow beside a later event still wraps its title and shows its time", async ({
  page,
}, testInfo) => {
  await page.clock.setFixedTime(new Date("2026-11-11T16:00:00Z"));
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.addInitScript(() => {
    localStorage.setItem("pheeme.calendar", JSON.stringify({ mode: "calendar", view: "week" }));
  });
  await replaceCalendarEvents(
    page,
    [
      { summary: "Homeschool Co-op Meeting", start: "2026-11-11T09:00", end: "2026-11-11T12:30" },
      { summary: "Byzantine Chant Workshop", start: "2026-11-11T11:00", end: "2026-11-11T19:00" },
    ].map((e) => ({ ...e, location: null, meeting: null })),
  );
  await page.goto("/");
  // Days as slim as a Week view on a laptop, so the earlier card's uncovered strip is under 64px.
  await page.addStyleTag({
    content:
      ".cal-grid__head, .cal-grid__band, .cal-grid__body { grid-template-columns: var(--calendar-gutter-width) repeat(7, 180px); }",
  });
  const event = page.getByRole("button", { name: /^Homeschool Co-op Meeting,/ });
  await expect(event).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.locator(".cal-grid__scroll").evaluate((el) => (el.scrollTop = 384));
  await page.mouse.move(0, 0);
  await page.screenshot({ path: testInfo.outputPath("strip.png") });

  await expect(event.locator(".cal-event__time")).toHaveText("9:00 AM – 12:30 PM");
  const layout = await event.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    const inside = (node: Element) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].every(
        (r) => r.right <= bounds.right + 0.5 && r.bottom <= bounds.bottom + 0.5,
      );
    };
    const title = el.querySelector<HTMLElement>(".cal-event__title")!;
    const time = el.querySelector<HTMLElement>(".cal-event__time")!;
    return {
      wrapped: title.clientHeight > parseFloat(getComputedStyle(title).lineHeight),
      titleInside: inside(title),
      timeInside: inside(time) && time.scrollWidth <= time.clientWidth,
    };
  });
  expect(layout).toEqual({ wrapped: true, titleInside: true, timeInside: true });
});
