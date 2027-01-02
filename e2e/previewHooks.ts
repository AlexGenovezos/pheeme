import type { Page } from "@playwright/test";
import type { CalendarEvent, EventDetail, MessageDetail, ThreadDetail } from "../src/lib/tauri";
import type { PreviewInvoke } from "../src/preview/install";

type PreviewWindow = { __PHEEME_PREVIEW_INVOKE__: PreviewInvoke };

/** Opens every conversation as its last message alone, with `fields` (its body) in place. */
export async function replaceOpenMessage(page: Page, fields: Partial<MessageDetail>) {
  await page.addInitScript((fields) => {
    const win = window as unknown as PreviewWindow;
    win.__PHEEME_PREVIEW_INVOKE__ = async (cmd, args, next) => {
      const result = await next(cmd, args);
      if (cmd !== "get_thread") return result;
      const detail = result as ThreadDetail;
      return {
        ...detail,
        messages: [{ ...detail.messages[detail.messages.length - 1], ...fields }],
      };
    };
  }, fields);
}

/** `start` and `end` without an offset ("2026-11-11T09:00") are in the page's time zone. */
type EventFields = Partial<Omit<CalendarEvent, "start" | "end">> & {
  start: string;
  end: string;
  timeZone?: string;
};

/** Shows only `events`: each is the preview's first timed event with these fields in place. */
export async function replaceCalendarEvents(page: Page, events: EventFields[]) {
  await page.addInitScript((events) => {
    const win = window as unknown as PreviewWindow;
    let templateId = "";
    let shown: CalendarEvent[] = [];
    win.__PHEEME_PREVIEW_INVOKE__ = async (cmd, args, next) => {
      if (cmd === "calendar_events") {
        const template = ((await next(cmd, args)) as CalendarEvent[]).find((e) => !e.allDay)!;
        templateId = template.id;
        shown = events.map(({ start, end, timeZone = null, ...fields }, i) => ({
          ...template,
          selfResponse: null,
          ...fields,
          id: `event-${i}`,
          start: { ms: Date.parse(start), date: null, timeZone },
          end: { ms: Date.parse(end), date: null, timeZone },
        }));
        return shown;
      }
      const event = cmd === "calendar_event_detail" && shown.find((e) => e.id === args?.eventId);
      if (!event) return next(cmd, args);
      return { ...((await next(cmd, { ...args, eventId: templateId })) as EventDetail), ...event };
    };
  }, events);
}
