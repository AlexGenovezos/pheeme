[Architecture](README.md) › Database

# Database

Migrations live in [src-tauri/src/db/migrations/](../../src-tauri/src/db/migrations/). Queries live in `src-tauri/src/db/`, one file per entity.

## Tables

Thirty tables, plus the `messages_fts` full-text index.
- `accounts` — Account identity and Gmail history_id for sync (no tokens; those are in the keychain), plus the user's order (`position`, dragged in the sidebar) and colour (`color`, 1–12: `--color-account-N`, picked from the account's dot)
- `labels` — Gmail labels: name, type, colours and visibility. The four counter columns (`messages_total`, `threads_unread`…) are unused: counts come from `label_thread_counts`
- `threads` — Conversation rows, derived from their messages by `threads::recompute_threads` (never written directly by sync); `in_all_mail` is 0 when every message is in Spam or Trash, which `thread_labels` can't say for a partly trashed conversation
- `thread_labels` — Thread/label membership; label listing uses keyset-paged `list_threads`
- `thread_versions` — Per account, a number `recompute_threads` bumps whenever its threads or their labels change, so `label_counts` reuses its last count until then
- `label_thread_counts` / `inbox_unread_counts` — The sidebar and tray counts, kept rather than counted: threads and unread threads per label (and `ALL` for All Mail), and unread inbox threads grouped by the other tabs' categories they carry (Inbox, each tab and Primary are sums of these). `recompute_threads` adds each thread's change in the same transaction (`db/threads/counts.rs`); counting an 800,000-message mailbox took seconds per query
- `message_counts` — Per account, cached messages and how many have a body, kept by triggers on `messages` (migration 022) so the mailbox progress (`sync_state::progress`, polled every 2 s while a mailbox downloads or is re-checked) never reads the messages: counting them decrypted the whole encrypted cache on every poll and held a core at 100% through a re-check (v0.41)
- `messages` — Full message data; `to_addresses`, `cc_addresses`, `raw_headers` as JSON; `fully_fetched = 0` means metadata only; `body_fetched_at` is when the cached body was downloaded (drives `body_retention`)
- `attachments` — Attachment metadata incl. `content_id`/`is_inline` (1 only for an image the HTML body shows by its `cid:`, 0 for a file the reader lists); content is cached on disk, not stored; cascades from messages
- `outbox` / `outbox_messages` — Ordered queue of local changes and sends waiting for Gmail, with each target message's labels before the change
- `sync_state` — Per-account backfill position
- `contacts` — Every address an account has exchanged mail with (sent/received counts, last dates), kept by a trigger on `messages`, for recipient suggestions
- `google_contacts` / `google_contacts_sync` — The account's downloaded Google Contacts (name, first phone, organization, chosen photo) and how the last download went
- `calendars` / `events` — Each account's Google calendars (with `hidden`, Pheeme's local sidebar tick, and the sync token) and their events; a repeating event is stored once (`recurrence`) with its changed or cancelled occurrences (`recurring_event_id`), and expanded when read
- `calendar_reminders_fired` — Event reminders already shown (or dropped for the schedule), per occurrence and lead time, so a restart never shows one twice; pruned after 2 days
- `calendar_access` — Per account: whether calendar access was allowed and how the last calendar sync went, plus the user's Calendar time zone and week start
- `task_lists` / `tasks` — Each account's Google Tasks lists (with `hidden`, Pheeme's local sidebar tick, and the poll mark `synced_through_ms` / `full_synced_at`) and their tasks (parent, position, notes, due date, status, raw JSON)
- `tasks_access` — Per account: whether its tasks can be read (`api_disabled` means the Tasks API is off) and when they last synced, kept apart from `calendar_access`
- `app_settings` — App-wide preferences the Rust side needs before the window loads, one text row per setting (`db/settings.rs`: Gmail quota pace, tray icon, telemetry and its install ID, notification schedule, calendar reminders, assistant switches, per-account hidden inbox tabs and signature choices, the resync position and its count of messages re-read)
- `notification_settings` — Per account: whether new-mail notifications are on (`db/desktop.rs`); cascades from accounts
- `recent_searches` — The last 20 searches, newest first (`db/search.rs`)
- `event_templates` — Calendar event templates: a name (unique ignoring case) and the event's details apart from its time as JSON (`TemplateFields`), local only (`db/templates.rs`, `calendar/templates.rs`)
- `usage_counts` — Anonymous usage counts per local day, kind (`screen`, `key`, `palette`, `button`) and name, waiting for the daily usage report (`db/usage.rs`, `telemetry.rs`)
- `assistant_clients` / `assistant_activity` — Connected MCP clients (token hashes) and their latest 1,000 tool calls with arguments and results
