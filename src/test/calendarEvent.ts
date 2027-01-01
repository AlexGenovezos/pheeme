import type { CalendarEvent } from "../lib/tauri";

/** A confirmed event you can't edit, with no time set, in account "acc"'s calendar "cal". */
export const calendarEvent = (fields: Partial<CalendarEvent>): CalendarEvent => ({
  accountId: "acc",
  calendarId: "cal",
  id: "event",
  masterId: null,
  summary: null,
  start: { ms: null, date: null, timeZone: null },
  end: { ms: null, date: null, timeZone: null },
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
  ...fields,
});
