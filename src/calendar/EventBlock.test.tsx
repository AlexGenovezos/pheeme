import { render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { CalendarEvent } from "../lib/tauri";
import { TimedEventBlock } from "./EventBlock";

const event: CalendarEvent = {
  accountId: "acc",
  calendarId: "cal",
  id: "standup",
  masterId: null,
  summary: "Stand-up",
  start: { ms: Date.UTC(2026, 10, 11, 14), date: null, timeZone: "UTC" },
  end: { ms: Date.UTC(2026, 10, 11, 15), date: null, timeZone: "UTC" },
  allDay: false,
  status: "confirmed",
  selfResponse: null,
  location: null,
  hasConference: false,
  meeting: null,
  colorId: null,
  transparency: null,
  recurring: false,
  canEdit: false,
  taskLink: null,
};

const block = (clearHeight?: number) =>
  render(
    <TimedEventBlock
      event={event}
      calendar={undefined}
      tz="UTC"
      style={{}}
      compact={false}
      clearHeight={clearHeight}
    />,
  );

afterEach(() => vi.restoreAllMocks());

test("an event nothing overlaps is measured without laying the page out for its text width", () => {
  const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
  block();
  const button = screen.getByRole("button", { name: /Stand-up/ });
  // The text takes the card's whole width; nothing was written to the content to measure it.
  expect(button.style.getPropertyValue("--cal-event-text-width")).toBe("100%");
  expect(rects).not.toHaveBeenCalled();
  expect(button.querySelector<HTMLElement>(".cal-event__content")!.style.maxWidth).toBe("");
});

test("an overlapped event still measures its text against the card in front", () => {
  const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
  block(10);
  const button = screen.getByRole("button", { name: /Stand-up/ });
  expect(rects).toHaveBeenCalled();
  // jsdom has no layout (every box is 0 high), so the text is clear of the card in front.
  expect(button.style.getPropertyValue("--cal-event-text-width")).toBe("100%");
  expect(button.querySelector<HTMLElement>(".cal-event__content")!.style.maxWidth).toBe("");
});

test("a text taller than the room above the card in front keeps to the narrower column", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const bottom = this.classList.contains("cal-event__content") ? 40 : 0;
    return { top: 0, bottom, left: 0, right: 0, width: 0, height: bottom, x: 0, y: 0 } as DOMRect;
  });
  block(10);
  expect(
    screen
      .getByRole("button", { name: /Stand-up/ })
      .style.getPropertyValue("--cal-event-text-width"),
  ).toBe("var(--cal-event-content-width)");
});
