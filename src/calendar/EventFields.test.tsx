import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, test, vi } from "vitest";
import { TimeFields } from "./EventFields";
import type { EventForm } from "./eventForm";

const timed = (patch: Partial<EventForm>) =>
  ({
    allDay: false,
    startDate: "2026-11-13",
    startMinutes: 22 * 60,
    endDate: "2026-11-13",
    endMinutes: 23 * 60,
    startZone: "America/Chicago",
    endZone: "America/Chicago",
    ...patch,
  }) as EventForm;

test("an end picked from the list as a length lands on the right day", () => {
  const onChange = vi.fn();
  // 10 PM to 1 AM the next day.
  render(
    <TimeFields
      compact
      form={timed({ endDate: "2026-11-14", endMinutes: 60 })}
      onChange={onChange}
    />,
  );
  const end = screen.getByRole("combobox", { name: "End time" });
  fireEvent.mouseDown(end);
  // Past midnight: the next day.
  fireEvent.click(screen.getByRole("option", { name: "12:30 AM (2.5 hrs)" }));
  expect(onChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ endDate: "2026-11-14", endMinutes: 30 }),
  );
  // Before midnight: back to the start's day.
  fireEvent.mouseDown(end);
  fireEvent.click(screen.getByRole("option", { name: "11:00 PM (1 hr)" }));
  expect(onChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ endDate: "2026-11-13", endMinutes: 23 * 60 }),
  );
});

test("unticking All day on a day starting at 11 PM ends at midnight the next day", () => {
  const onChange = vi.fn();
  render(
    <TimeFields
      compact
      form={timed({ allDay: true, startMinutes: 23 * 60, endMinutes: 23 * 60 })}
      onChange={onChange}
    />,
  );
  fireEvent.click(screen.getByRole("checkbox", { name: "All day" }));
  expect(onChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ allDay: false, endDate: "2026-11-14", endMinutes: 0 }),
  );
});

test.each([
  ["over two days", { startMinutes: 600, endDate: "2026-11-15", endMinutes: 0 }],
  ["the same evening", { startMinutes: 14 * 60, endDate: "2026-11-14", endMinutes: 0 }],
])("ticking and unticking All day keeps an end at midnight, %s", (_, patch) => {
  const onChange = vi.fn();
  function Fields() {
    const [form, setForm] = useState(timed(patch));
    onChange.mockImplementation(setForm);
    return <TimeFields compact form={form} onChange={onChange} />;
  }
  render(<Fields />);
  fireEvent.click(screen.getByRole("checkbox", { name: "All day" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "All day" }));
  expect(onChange).toHaveBeenLastCalledWith(timed(patch));
});
