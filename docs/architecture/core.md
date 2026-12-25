[Architecture](README.md) › Core

# Core and platform

What every feature stands on: accounts, the Gmail client, sync and the outbox, and the parts that touch the operating system.

## Accounts and Google

### `accounts.rs`

Tauri-free account service: sign-in flow, list/remove, access tokens (cached in memory)

### `secrets.rs`

OS keychain secret store: all accounts in one cached item (`accounts`), read once per launch; tokens never go in SQLite

### `identity.rs`

App identifier and keychain service constants

### `gmail/`

Gmail REST API client. `client.rs` sends every request (`execute`: slots, retries, the pure `build_request` and `classify`); its priority comes from scopes, not method names: `user_action` for what the user is waiting on, `background` for bulk work (the backfill, preloads), the innermost winning. `quota.rs` paces requests under the per-user quota (`QuotaLimiter`); `auth.rs` is OAuth (PKCE + loopback redirect); `usage.rs` counts, in memory, each account's Gmail quota units per minute for the last hour by source (`usage_source` scopes: the outbox in `sync/manager.rs`, assistants in `local_api`; else by priority) and Gmail's rate-limit refusals, for Settings › Accounts (`gmail_quota_usage`)

### `google_access.rs`

What Calendar, Tasks and Google Contacts share: `AccessStatus` (unknown, on, missing_scope, api_disabled with the project, error with what failed), stored as text in each one's access table and sent as `AccessDto`; `AccessStatus::from_failure` is the one rule for which Google failures change it (offline, rate limits, 5xx, a locked keychain and a refused sign-in pass by themselves; mail sync already asks the user to sign in again). `Poller` is the background loop (cadence, trigger, foreground pace, one gate per account that writes hold too), with one `Adapter` per API saying when an account is due and how to sync and record it

### `http.rs`

Every `reqwest` client is built here (`client`, `client_builder`), which installs the rustls crypto provider; clippy rejects `reqwest::Client::new`/`builder` and `reqwest::get`

## Sync

### `sync/`

The engine's label refresh is in `engine/label_sync.rs` and its full resync in `engine/resync.rs`; the outbox's stored payloads are in `outbox/payload.rs` and its sends in `outbox/send.rs`.

`engine.rs` initial/incremental (`history.list`)/expiry-reconcile/backfill (after history expiry the full resync proceeds in resumable slices of `RESYNC_CHUNK` cached messages between ordinary syncs, its position kept in `app_settings`, so queued changes and new mail never wait for the whole mailbox); `outbox.rs` optimistic ops + safe sends (a sent message's source draft is deleted by a retried `cleanup` op: a network or server failure keeps it for another try after a backoff, Gmail refusing for good drops it); `manager.rs` per-account scheduling and triggers; `connectivity.rs` notices when Google can't be reached (a sync fails to connect): syncs and queued changes pause, a light check runs every 5 s, and reconnecting syncs every account and makes waiting changes due (`network:status`, one sidebar note); a Gmail rate limit on a sync or the backfill is a slowdown, not a failure: `sync:rate_limited` (not `sync:error`), one sidebar note that names another device when Settings' usage check shows this Pheeme couldn't have hit the limit alone; `api.rs` the `MailApi` trait (`fake.rs` is the in-memory Gmail for tests)

### `cadence.rs`

One clock for the background checks: mail (10 s), calendar and tasks (60 s, 15 s in front), Google Contacts (6 h) each sleep until the next whole multiple of their period after a shared start, so they wake the computer together

## Running and diagnosing the app

### `lib.rs`

Bootstraps `AppState` (SQLite pool), runs migrations, registers Tauri commands (commands register here, not in `main.rs`)

### `lock.rs`

`lock`, the one poison-tolerant way to lock a `std::sync::Mutex` (carries on with the data after a panic); new code uses it rather than a private copy

### `shutdown.rs`

Signals and drains background work before the database closes. `shutdown::until(task)` cancels a loop at its next wait. Outbox dispatch can finish a claimed send within the drain window, and a drain timeout takes the busy-database exit path

### `relaunch.rs`

Restarting (after an update) on macOS: instead of Tauri's `open -n`, which leaves a second Pheeme in the Dock beside the pinned one, a detached shell waits for the old process to end and then `open`s the bundle (hooked into `RunEvent::ExitRequested`/`Exit` in `lib.rs`)

### `presence.rs`

For the diagnostics log: whether the main window is focused (Tauri events) and, on macOS, visible (occlusion), the displays asleep, sleep and wake, Low Power Mode and the thermal state. Changes are logged; `diagnostics.rs` puts a snapshot, with the CPU time Pheeme used, on every `async runtime stalled` line, so a stall reads as Pheeme busy or the system holding it back

### `telemetry.rs`

Anonymous usage stats (on by default; Settings › About and the welcome screen turn them off, which deletes the install ID and unsent counts): once a day after an account is connected, a random install ID, version, OS and chip go to the diagnostics Worker's `/v1/ping`; then each finished local day's usage (`usage_counts`: screens opened and time on screen, commands by `key`/`palette`/`button`, plus rebound shortcuts and the account count) goes to `/v1/usage`. The frontend counts in `src/usage/` (screens derived from the stores in `screens.ts`; commands from `registry.onRun`, which hears shortcuts, the palette's `noteRun`, and clicks on `data-command` elements, so a button labelled with `useKeybinding(id)` should carry `data-command={id}`) and flushes through `record_usage` every 5 min. Never from debug builds. `node scripts/installs.mjs` and `node scripts/usage.mjs` read them
