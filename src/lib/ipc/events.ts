import { type Event, listen as listenRaw, type UnlistenFn } from "@tauri-apps/api/event";
import type { CalendarAccess } from "./calendar";
import type { CalendarEvent } from "./calendar";
import type { TasksAccess } from "./tasks";

/** Emitted after each assistant tool call. */
export const ASSISTANT_ACTIVITY_EVENT = "assistant:activity";

/** Google stopped or started answering this device. Offline, syncing pauses and changes wait. */
export const NETWORK_EVENT = "network:status";

export const SYNC_EVENTS = {
  started: "sync:started",
  messagesUpdated: "sync:messages_updated",
  labelsUpdated: "sync:labels_updated",
  completed: "sync:completed",
  error: "sync:error",
  rateLimited: "sync:rate_limited",
  outboxRejected: "outbox:rejected",
  outboxSendStatus: "outbox:send_status",
} as const;

/** Emitted while an opened thread's bodies are fetched from Gmail; cached opens emit nothing. */
export const THREAD_LOADING_EVENT = "mail:thread_loading";

export const CALENDAR_EVENTS = {
  /** `{ accountId }`: cached calendars or events changed. */
  updated: "calendar:updated",
  /** `{ accountId, status }`: the account's calendar access changed. */
  access: "calendar:access",
} as const;

export const TASKS_EVENTS = {
  /** `{ accountId }`: cached task lists or tasks changed. */
  updated: "tasks:updated",
  /** `{ accountId, status }`: the account's tasks access changed. */
  access: "tasks:access",
} as const;

/** Emitted by the macOS app menu's "Check for Updates…" item (src-tauri/src/app_menu.rs). */
export const CHECK_FOR_UPDATES_EVENT = "check-for-updates";

/** Rust asks for every open message to be saved before the app quits (`commands/quit.rs`). */
export const SAVE_BEFORE_EXIT_EVENT = "compose:save_before_exit";
/** Rust asks the conversation windows to save their open messages (before a quit or restart); a request number. */
export const SAVE_DRAFTS_EVENT = "compose:save_drafts";
/** A conversation window's answer to `SAVE_DRAFTS_EVENT`: `{ request, window, saved }` (`commands/quit.rs`). */
export const SAVED_DRAFTS_EVENT = "compose:saved_drafts";
/** A window took charge of a send (its op id): the other windows leave its outcome to that one. */
export const SEND_TRACKED_EVENT = "compose:send_tracked";
/** A window closing hands back the sends it tracked (op ids): the main window tells about them again. */
export const SEND_RELEASED_EVENT = "compose:send_released";
/** An account was removed (its id): its conversation windows close (`commands/accounts.rs`). */
export const ACCOUNT_REMOVED_EVENT = "account:removed";
/** A conversation window asks the main window to do something only it can (`run_in_main_window`). */
export const MAIN_ACTION_EVENT = "window:main_action";

/** What a conversation window or the macOS app menu hands the main window (calendar, Settings, sidebar). */
export type MainWindowAction =
  | {
      kind: "open-in-calendar";
      pinned: { accountId: string; threadId: string; messageId: string };
      event: CalendarEvent;
    }
  | { kind: "reveal-event"; event: CalendarEvent }
  /** From the macOS app menu there is no page: Settings opens where it was left. */
  | { kind: "open-settings"; page?: string }
  | { kind: "new-event-with"; accountId: string; person: { address: string; name: string | null } }
  | { kind: "reveal-labels"; accountId?: string };

export interface NetworkStatusEvent {
  online: boolean;
}

export interface ThreadLoading {
  accountId: string;
  threadId: string;
  /** `queued`: waiting for a request slot or quota. `done`: the bodies are stored, or fetching them failed. */
  stage: "queued" | "fetching" | "retrying" | "done";
  /** Retries so far (0 for the first retry), while `retrying`. */
  attempt: number | null;
  retryInMs: number | null;
  reason: "rate_limited" | "network" | "server" | null;
  /** The account's initial sync or backfill is running. */
  syncBusy: boolean;
}

export interface SyncAccountEvent {
  accountId: string;
}

export interface SyncMessagesUpdated extends SyncAccountEvent {
  /** Thread ids. */
  added: string[];
  removed: string[];
  modified: string[];
}

export interface SyncErrorEvent extends SyncAccountEvent {
  code: string;
  message: string;
}

/** Gmail refused a sync or backfill request for quota; fires on every refusal. */
export interface SyncRateLimitedEvent extends SyncAccountEvent {
  retryInMs: number | null;
}

export interface OutboxRejected extends SyncAccountEvent {
  opId: string;
  kind: string;
  message: string;
}

export interface OutboxSendStatus extends SyncAccountEvent {
  opId: string;
  status: string;
}

/** Every event the window listens for, with what it carries (`void`: nothing). */
export interface AppEvents {
  [SYNC_EVENTS.started]: SyncAccountEvent;
  [SYNC_EVENTS.messagesUpdated]: SyncMessagesUpdated;
  [SYNC_EVENTS.labelsUpdated]: SyncAccountEvent;
  [SYNC_EVENTS.completed]: SyncAccountEvent;
  [SYNC_EVENTS.error]: SyncErrorEvent;
  [SYNC_EVENTS.rateLimited]: SyncRateLimitedEvent;
  [SYNC_EVENTS.outboxRejected]: OutboxRejected;
  [SYNC_EVENTS.outboxSendStatus]: OutboxSendStatus;
  [NETWORK_EVENT]: NetworkStatusEvent;
  [THREAD_LOADING_EVENT]: ThreadLoading;
  [CALENDAR_EVENTS.updated]: SyncAccountEvent;
  [CALENDAR_EVENTS.access]: SyncAccountEvent & { status: CalendarAccess["status"] };
  [TASKS_EVENTS.updated]: SyncAccountEvent;
  [TASKS_EVENTS.access]: SyncAccountEvent & { status: TasksAccess["status"] };
  [ASSISTANT_ACTIVITY_EVENT]: void;
  /** Settings › MCP or a mod changed what's installed or running. */
  "mods:changed": void;
  /** An API 2 mod's answer to a click on its compose button, for that button's window. */
  "mods:compose_insert": { modId: string; insertToken: string; text: string; replace: boolean };
  /** A notification was clicked; `take_notification_target` says where it goes. */
  "desktop:open-thread": void;
  /** A desktop notification failed, in words for the user. */
  "desktop:error": string;
  [CHECK_FOR_UPDATES_EVENT]: void;
  [SAVE_BEFORE_EXIT_EVENT]: void;
  [SAVE_DRAFTS_EVENT]: number;
  [SEND_TRACKED_EVENT]: string;
  [SEND_RELEASED_EVENT]: string[];
  [MAIN_ACTION_EVENT]: MainWindowAction;
  [ACCOUNT_REMOVED_EVENT]: string;
}

/** Listen for an app event; the payload type comes from `AppEvents`. */
export function listen<K extends keyof AppEvents>(
  name: K,
  handler: (event: Event<AppEvents[K]>) => void,
): Promise<UnlistenFn> {
  return listenRaw<AppEvents[K]>(name, handler);
}

/** Call an event unlisten fn, ignoring failures (e.g. the IPC bridge is already gone). */
export function stopQuietly(stop: () => void) {
  try {
    void Promise.resolve(stop() as unknown).catch(() => {});
  } catch {
    // Nothing to clean up.
  }
}
