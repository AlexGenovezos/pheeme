/** Public mod API 1 & 2. Include this file in a mod author's TypeScript project. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type MailScope = "read.current" | "read.search" | "draft.create";

export type Control =
  | { type: "text"; text: string }
  | { type: "button"; id: string; label: string; disabled?: boolean }
  | { type: "toggle"; id: string; label: string; value: boolean }
  | { type: "input"; id: string; label: string; value: string }
  | {
      type: "textarea";
      id: string;
      label: string;
      value: string;
      placeholder?: string;
      rows?: number;
      submitLabel?: string;
    };

export interface MailThreadSummary {
  threadId: string;
  account?: string;
  subject: string | null;
  from: string | null;
  date: string | null;
  snippet?: string;
  unread?: boolean;
  starred?: boolean;
  hasAttachment?: boolean;
  /** How many messages the conversation has; absent when it has one. */
  messages?: number;
  labels?: string[];
}

export interface MailMessage {
  messageId: string;
  from: string | null;
  to: string[];
  cc: string[];
  date: string | null;
  subject: string | null;
  unread: boolean;
  starred: boolean;
  labels: string[];
  body: string | null;
  bodyTruncated: boolean;
  bodyMissing: boolean;
  attachments: { filename: string; mimeType: string; size: number }[];
}

export interface MailThread {
  thread: MailThreadSummary;
  messages: MailMessage[];
  bodyError: string | null;
}

export interface MailSearchResult {
  searched: string;
  /** What the search may have left out, when there is something to say. */
  note?: string;
  /** Email addresses of the accounts whose Gmail search failed: the results lack their mail. Absent when the cache answered. */
  failedAccounts?: string[];
  threads: MailThreadSummary[];
  nextCursor: string | null;
}

export interface DraftInput {
  account?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body: string;
  replyToMessageId?: string;
  replyAll?: boolean;
}

export interface DraftCreated {
  account: string;
  draftId: string;
  messageId: string;
  threadId: string;
  signed: boolean;
  note: string;
}

export interface ModApi {
  readonly apiVersion: 1 | 2;
  /**
   * IDs are local to the mod. Values are null for commands/buttons (a `"compose"` button gets the
   * draft's context, with its `insertToken`), booleans for toggles, strings for inputs/textareas,
   * and `{ accountId, threadId } | null` for `"mail.thread_changed"`.
   */
  on(id: string, handler: (value: Json) => void | Promise<void>): () => void;
  render(surface: "settings" | "panel" | "compact" | "compose", blocks: Control[]): Promise<void>;
  storage: {
    get(key: string): Promise<Json>;
    set(key: string, value: Json): Promise<void>;
  };
  http: {
    /** Redirects are returned, never followed. Parse body with JSON.parse if needed. */
    request(request: {
      url: string;
      method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      body?: string;
      contentType?: "application/json" | "application/x-www-form-urlencoded" | "text/plain";
      /** A declared OAuth connection ID, scoped to this mod. Tokens remain in the host. */
      connection?: string;
      /** API 2: A declared keychain API key ID, scoped to this mod. Keys remain in the host. */
      secret?: string;
      /** API 2: Request timeout in milliseconds (1000 to 120000; default 60000 in API 2). */
      timeoutMs?: number;
    }): Promise<{ status: number; body: string }>;
  };
  connections: {
    /** Login/disconnect happen through Pheeme's settings, not from background code. */
    status(id: string): Promise<{ connected: boolean }>;
  };
  /** API 2: Keychain-backed API keys configured in Pheeme's settings. */
  secrets?: {
    status(id: string): Promise<{ configured: boolean }>;
  };
  /** API 2: Scoped mail access. Each method requires its matching permission in `permissions.mail`. */
  mail?: {
    /** Requires `"read.current"`. Returns `null` when no conversation is open. */
    getCurrentThread(options?: { maxCharsPerMessage?: number }): Promise<MailThread | null>;
    /** Requires `"read.search"`. */
    getThread(options: {
      threadId: string;
      account?: string;
      maxCharsPerMessage?: number;
    }): Promise<MailThread>;
    /** Requires `"read.search"`. Searches every account: the cache when it can, else Gmail. */
    search(options: { query: string; account?: string; limit?: number }): Promise<MailSearchResult>;
    /** Requires `"draft.create"`. Saves a draft for the user to review; mods cannot send mail. */
    createDraft(draft: DraftInput): Promise<DraftCreated>;
  };
  /** API 2: Answer a compose button click with plain text for that composer (one insert per click). Requires `"draft.create"`. */
  compose?: {
    /** `insertToken` comes from the compose button click being answered. */
    insert(input: { text: string; replace?: boolean; insertToken: string }): Promise<void>;
  };
  /** At most 8 timers, interval >= 1000ms. Timers stop when the mod stops or Pheeme quits. */
  every(ms: number, handler: () => void | Promise<void>): () => void;
}

declare global {
  const pheeme: ModApi;
}
