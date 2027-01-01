// Calendar from inside Mail: Open … in Calendar (the day of an invitation, with its email pinned
// beside the grid), Back to Mail, and Create event from email (the editor, filled in from the email).
import { toast } from "../components/ui/Toast";
import { useSendAs } from "../compose/sendAs";
import { registry } from "../keyboard/registry";
import { revealLabels } from "../labels/reveal";
import type { CalendarEvent, MainWindowAction } from "../lib/tauri";
import { parseThreadKey, threadKey } from "../mail/mailboxes";
import { inMainWindow } from "../mail/window";
import { useModStore } from "../mods/store";
import { useSettingsStore } from "../settings/settingsStore";
import { useAccountStore } from "../store/accountStore";
import { useThreadStore } from "../store/threadStore";
import { useUiStore } from "../store/uiStore";
import { revealEvent, writableCalendars } from "./actions";
import { displayZone, type PinnedEmail, useCalendarStore } from "./calendarStore";
import { wallClock } from "./dates";
import { useEditStore } from "./editStore";
import { newForm } from "./eventForm";
import { startDay } from "./invite";

const calendar = () => useCalendarStore.getState();

/** The email-reading rules and chrono-node come with them, the first time an event is made from mail. */
const loadFromEmail = () => import("./fromEmail");

export const CREATE_EVENT_COMMAND = "conversation.create-event";
/** Shift+E: E archives, and Calendar's own E (edit) only runs in Calendar mode. */
export const CREATE_EVENT_SHORTCUT = "shift+e";

/**
 * Calendar mode on the event's day (keeping the view), scrolled to its time, with the email pinned.
 * The accounts are read first, for their Calendar zone and so their first load can't move the day.
 */
export async function openInCalendar(pinned: PinnedEmail, event: CalendarEvent) {
  if (inMainWindow({ kind: "open-in-calendar", pinned, event })) return;
  if (calendar().accounts === null) await calendar().loadAccounts();
  const tz = displayZone(calendar().accounts);
  const reveal = event.start.ms != null ? wallClock(event.start.ms, tz).minutes : null;
  calendar().pin(pinned, reveal);
  calendar().setMode("calendar");
  await calendar().goTo(startDay(event, tz));
}

/** Calendar mode on an event's day with its popover open. */
export async function showEvent(event: CalendarEvent) {
  if (inMainWindow({ kind: "reveal-event", event })) return;
  // Finish the calendar's initial load before revealing an event's day.
  if (calendar().accounts === null) await calendar().loadAccounts();
  calendar().setMode("calendar");
  await revealEvent(event);
}

/** The main window's side of `inMainWindow`. */
export function runMainWindowAction(action: MainWindowAction): Promise<void> {
  switch (action.kind) {
    case "open-in-calendar":
      return openInCalendar(action.pinned, action.event);
    case "reveal-event":
      return showEvent(action.event);
    case "open-settings":
      // Like the shortcut, it leaves another open dialog alone. Settings itself can change page.
      if (registry.suspended() && !useSettingsStore.getState().open) return Promise.resolve();
      useSettingsStore.getState().openSettings(action.page);
      return Promise.resolve();
    case "new-event-with":
      // An event being made or edited here stays: the new one would replace its form.
      if (useEditStore.getState().editor || useEditStore.getState().draft) {
        toast({ title: "Finish the event you're editing first" });
        return Promise.resolve();
      }
      return newEventWith(action.accountId, action.person);
    case "reveal-labels": {
      useSettingsStore.getState().close();
      useModStore.getState().openPanel(null);
      calendar().setMode("mail");
      const { accounts, loaded } = useAccountStore.getState();
      const accountId =
        action.accountId && (!loaded || accounts.some((a) => a.id === action.accountId))
          ? action.accountId
          : undefined;
      revealLabels(accountId);
      return Promise.resolve();
    }
  }
}

/** Mail in front again, on the pinned conversation. */
export function backToMail() {
  const pinned = calendar().pinned;
  calendar().setMode("mail");
  if (pinned) useUiStore.getState().setOpenThread(threadKey(pinned.accountId, pinned.threadId));
}

/** The open conversation's detail, loading it if it isn't cached. */
async function openDetail() {
  const key = useUiStore.getState().openThread;
  if (!key) return null;
  const threads = useThreadStore.getState();
  if (!threads.details.has(key)) await threads.load(key);
  const detail = useThreadStore.getState().details.get(key);
  return detail ? { key, detail } : null;
}

/** The account's calendar new events go on, or `null` (said in a toast) when it has none to write to. */
async function calendarOf(accountId: string) {
  if (calendar().accounts === null) await calendar().loadAccounts();
  const accounts = calendar().accounts;
  const target = writableCalendars(accounts).find((w) => w.account.accountId === accountId);
  if (!target) {
    const email = accounts?.find((a) => a.accountId === accountId)?.email;
    toast({
      title: "No calendar to add this event to",
      description: `Allow calendar access for ${email ?? "this account"} first.`,
    });
    calendar().setMode("calendar");
  }
  return target ?? null;
}

/** New event with a person: the editor over Calendar mode, at the next half hour, with them invited. */
export async function newEventWith(
  accountId: string,
  person: { address: string; name: string | null },
) {
  if (inMainWindow({ kind: "new-event-with", accountId, person })) return;
  const target = await calendarOf(accountId);
  if (!target) return;
  const { nextHalfHour } = await loadFromEmail();
  const tz = displayZone(calendar().accounts);
  const form = newForm({
    accountId,
    calendarId: target.calendar.id,
    zone: tz,
    allDay: false,
    ...nextHalfHour(Date.now(), tz),
  });
  calendar().setMode("calendar");
  void calendar().goTo(form.startDate);
  useEditStore.setState({
    draft: null,
    editor: {
      form: { ...form, guests: [{ name: person.name, address: person.address, optional: false }] },
      initial: null,
      event: null,
      detail: null,
    },
  });
}

/** Counts the events asked for from mail: only the newest opens. */
let asked = 0;

/**
 * Create event from email: the editor over Calendar mode, filled in from the open conversation (title,
 * guests, a link back, the time it mentions), on the receiving account's calendar, with the email pinned.
 */
export async function createEventFromEmail() {
  const mine = ++asked;
  const open = await openDetail();
  if (!open) {
    toast({ title: "Open a conversation first" });
    return;
  }
  const { accountId } = parseThreadKey(open.key);
  // Saved to the calendar of the account that received the email (design §2.9).
  const target = await calendarOf(accountId);
  if (!target) return;
  // A reply not sent yet is the user's own notes: neither its words nor its recipients are used.
  const sent = open.detail.messages.filter((m) => !m.labelIds.includes("DRAFT"));
  const messages = sent.length ? sent : open.detail.messages;
  const message = messages[messages.length - 1];
  if (!message) return;
  const { formFromEmail } = await loadFromEmail();
  // Waits for the first fetch of the account's addresses, never a refresh of ones already known.
  const { editor, draft } = useEditStore.getState();
  const fetching = useSendAs.getState().refreshOnce(accountId);
  if (!useSendAs.getState().lists[accountId]) await fetching;
  // An event started or asked for meanwhile stays: this one would replace its form.
  const now = useEditStore.getState();
  if (mine !== asked || now.editor !== editor || now.draft !== draft || now.quickAdd) return;
  const email = target.account.email;
  const tz = displayZone(calendar().accounts);
  const { form } = formFromEmail({ ...open.detail, messages }, message, {
    email,
    aliases: useSendAs.getState().lists[accountId]?.map((a) => a.email),
    accountId: target.account.accountId,
    calendarId: target.calendar.id,
    tz,
    now: Date.now(),
  });
  calendar().pin(
    { accountId, threadId: open.detail.thread.id, messageId: message.id },
    form.allDay ? null : form.startMinutes,
  );
  calendar().setMode("calendar");
  void calendar().goTo(form.startDate);
  useEditStore.setState({
    draft: null,
    editor: { form, initial: null, event: null, detail: null },
  });
}
