# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

**Pheeme** — an open-source (MIT), multi-platform Tauri 2 desktop client for Gmail and Google Calendar (React + Rust + SQLite). Users bring their own Google Cloud OAuth client (BYOC), so the app costs nothing to run. Domains: `pheeme.app`, `pheeme.email`. (The bundle identifier is `app.pheeme.desktop`, the crate is `pheeme`, and the GitHub repo is AlexGenovezos/pheeme.)

**Current state (v1.0).** Pheeme supports offline-first, multi-account Gmail, Google Calendar and Tasks. Mail integrates with Drive for links and attachments. Calendar can show weather forecasts. A local MCP server connects assistants, and mods add commands and integrations.

The [design](docs/superpowers/specs/2026-10-31-mail-calendar-client-design.md) sets product scope and priorities. Finished plans and reviews are in [docs/archive/](docs/archive/README.md).

## Commands

### Development

```bash
npm run dev          # Vite dev server only (frontend, against the preview's fake backend)
npm run tauri dev    # Full app with hot reload (runs both Vite + Rust)
npm run build        # Type check (tsrs) + Vite production build
npm run typecheck    # tsrs, the Rust port of TypeScript 7.1 (beta); typecheck:typescript runs the same checks with tsc 7
npm run test         # Vitest in watch mode
npm run test:ci      # the whole Vitest suite once; `npx vitest run <file>` for one file
npm run lint         # oxlint, warnings fail (config: .oxlintrc.json) + design-token check
npm run format       # oxfmt formats TS/JS/CSS/JSON/YAML/HTML (.oxfmtrc.json); CI runs format:check
npm run deadcode     # knip: unused files, exports and npm packages fail CI (entry points: knip.json)
npm run dupes        # jscpd: new copy-pasted code in src, src-tauri/src, workers, scripts fails CI; a new function shaped like an existing one is a warning (.jscpd.json)
npm run dupes:update # accept the current copies into .duplication-baseline.json, only when a copy is deliberate
npm run ci-speed     # is a CI job on main >10% slower than .ci-speed-baseline.json? (PRs fail while one is; docs/performance.md#ci-speed)
npm run ci-speed:update   # after making CI faster: lower the baselines (--raise "<workflow> / <job>" accepts a slowdown)
npm run video:site   # records the website's product video from the demo (after build:site; storyboard in site/video/scenes.mjs)
npm run video:site -- --scene settings   # films only that scene (names: SCENES in scenes.mjs), for a quick look
npm run release:prepare -- X.Y   # bump the version, draft docs/releases/vX.Y.md (X.Y.Z for a patch release)
npm run release:check -- X.Y     # gate before tagging (the release workflow runs it too)
```

Releases follow the `release` skill (`.claude/skills/release/SKILL.md`).
PRs follow the `file-pr` skill (`.claude/skills/file-pr/SKILL.md`): a PR that changes the UI carries screenshots. Contributing from a fork? Read [CONTRIBUTING.md](CONTRIBUTING.md) first: a feature needs the maintainer's approval in a discussion before the PR, and a PR solves one problem.

### Rust / Database

```bash
scripts/seed-rust-target.sh   # once in a new worktree, before the first cargo command: copies compiled dependencies from another worktree (Linux)
cargo check --manifest-path src-tauri/Cargo.toml
# From src-tauri/
sqlx database create
sqlx migrate run
cargo sqlx prepare   # Regenerates .sqlx/ offline query cache (required after schema changes)
```

Never point `CARGO_TARGET_DIR` (or cargo's `build-dir`) at another worktree's: cargo can treat that worktree's build as up to date and run its code instead of yours.

SQLx uses **compile-time query validation** against `.sqlx/` offline cache. After any schema or query change, run `cargo sqlx prepare` before committing.

SQLite DB is created at the platform app data dir at runtime. Migrations live in [src-tauri/src/db/migrations/](src-tauri/src/db/migrations/).

## Architecture

**Before changing an area, read its page in [docs/architecture/](docs/architecture/README.md)**, and update the page in the same PR when the change alters what it describes. Keep feature detail there, not in this file.

| Area | Page | Backend (`src-tauri/src/`) | Window (`src/`) |
|------|------|----------------------------|-----------------|
| Accounts, Gmail client, sync, outbox, telemetry, app lifecycle | [core](docs/architecture/core.md) | `accounts.rs`, `secrets.rs`, `gmail/`, `google_access.rs`, `sync/`, `cadence.rs`, `telemetry.rs`, `presence.rs`, `shutdown.rs`, `relaunch.rs` | `onboarding/`, `usage/` |
| Reading and changing mail | [mail](docs/architecture/mail.md) | `mail/`, `render.rs`, `attachment_*.rs`, `body_retention.rs`, `contacts.rs`, `labels.rs`, `filters.rs`, `vacation.rs`, `stats.rs`, `print.rs`, `search.rs`, `senders.rs`, `sender_rules.rs` | `mail/`, `search/`, `contacts/`, `labels/`, `filters/`, `vacation/`, `stats/`, `speedread/` |
| Writing and sending mail | [compose](docs/architecture/compose.md) | `compose/` | `compose/` |
| Calendar, invitations, weather | [calendar](docs/architecture/calendar.md) | `calendar/`, `weather.rs` | `calendar/`, `weather/` |
| Google Tasks, Today, Plan today | [tasks](docs/architecture/tasks.md) | `tasks/` | `tasks/` |
| MCP server, local API, mods | [assistants and mods](docs/architecture/assistants-and-mods.md) | `local_api/`, `mcp/`, `mods/` | `mods/` |
| Stores, Settings, shared UI, browser preview | [frontend](docs/architecture/frontend.md) | | `store/`, `shell/`, `settings/`, `palette/`, `keyboard/`, `theme/`, `components/ui/`, `whatsNew/`, `preview/` |
| Every table | [database](docs/architecture/database.md) | `db/` | |

Smaller modules (`desktop.rs`, `drive.rs`, `transfer.rs`, `storage.rs`, `draft_owners.rs`, `spelling.rs`, `thread_window.rs`, `app_menu.rs`, `diagnostics.rs`, `support/`) explain themselves in their header comment.

### Two-Process Model

- **Frontend** (`src/`) — React 19 + TypeScript, built with Vite. Communicates with Rust via Tauri's `invoke()` IPC, always through the typed `call` in [src/lib/ipc/call.ts](src/lib/ipc/call.ts): every command is an entry (name, argument object, result) in the `Commands` map in [src/lib/ipc/commands.ts](src/lib/ipc/commands.ts), and the wrappers live one file per domain in `src/lib/ipc/` (accounts, mail, labels, search, senderRules, stats, compose, contacts, calendar, calendarEvents, weather, tasks, assistants, settings, support, events), re-exported by the barrel [src/lib/tauri.ts](src/lib/tauri.ts) (feature folders keep their own `api.ts` over the same `call`). Events are typed the same way: `AppEvents` in `src/lib/ipc/events.ts` maps each event name to its payload, and `listen` from `src/lib/tauri` takes its payload type from it.
- **Backend** (`src-tauri/src/`) — Rust Tauri app. Exposes commands, manages DB, handles Gmail API and OAuth. Three layers: `commands/` holds the Tauri command handlers (the IPC surface the frontend calls), which call Tauri-free services (`mail/`, `calendar/`, `tasks/`, `compose/`, …), which use `db/` (all SQLite CRUD via SQLx, one file per entity). `lib.rs` bootstraps `AppState`, runs migrations and registers commands (not `main.rs`).

## Key Conventions

- **One-to-one with Gmail or not at all:** a mail feature that Gmail also has (snooze, scheduled send, and the like) either matches Gmail exactly, showing and changing the same state on every device, or Pheeme doesn't have it. No local-only stand-ins that other devices can't see. Where the Gmail API can't reach the feature, hand off to Gmail itself (for example, Send later saves the draft and opens Gmail's Drafts on the web) instead of imitating it.
- **IPC pattern:** Add a Rust fn in `commands/<domain>.rs`, register it in `lib.rs`'s `Builder`, add the command to the `Commands` map in `src/lib/ipc/commands.ts` (name, `args`, `result`) and a wrapper over `call` in its domain file under `src/lib/ipc/` (or the feature's `api.ts`). Then give the browser preview a fake in `src/preview/`: `createPreviewHandlers` is typed against `Commands`, so it fails typecheck until the command is faked. A new event goes in `AppEvents`; listen with `listen` from `src/lib/tauri`, never `@tauri-apps/api/event` directly.
- **DB queries:** Use `sqlx::query_as!` macros for compile-time checking. All queries go in `db/<entity>.rs`.
- **Thread labels** live in the `thread_labels` table, derived from `messages.label_ids`: change message labels, then call `recompute_threads` in the same transaction.
- **Mail changes** (archive, read, star, trash, send) go through `sync::outbox`, never straight to Gmail (drafts are the exception: saved straight to the drafts API). Write transactions use `db::begin_write` (`BEGIN IMMEDIATE`).
- **Label metadata changes** (create, rename, delete, colour, visibility) go straight to Gmail through `LabelService` (`labels.rs`), not the outbox, and hold the per-account label lock. Label sync takes that lock with `try_lock`, so message sync never waits on it.
- **AI assistant tools** go in `local_api` (a `Request` variant and a `catalog` entry, side by side), calling a service; the MCP layer never needs to change. Keep writes to the outbox and services the UI uses.
- **User-initiated Gmail calls** (label, draft and search commands, outbox dispatch) run inside `gmail::user_action`, ahead of sync and the backfill: wrap any new command that calls Gmail the same way.
- **Calendar and Tasks data commands** (those that read or change events, calendars, tasks or Google) run inside `commands/timing.rs`'s `Call` (`Call::write`/`Call::read(area, op)`), which logs each one's time split into Google's and Pheeme's (`calendar write`, `tasks read`, …); wrap a new one the same way. The window adds `calendar write shown` (`src/calendar/writeTiming.ts`) for each change it waits on.
- **Command errors** reject with `{ code, message }` (`CommandError` in `commands/mod.rs`): branch on `code`, show `message`.
- **No layout shift when data loads:** a component must have the same size and the same elements before and after its data arrives. Render every line, button and value slot from the first frame, with a `Skeleton` (`src/components/ui/Skeleton.tsx`) or placeholder in place of the missing value; don't add or remove elements (`{data && …}`) once it loads. Messages about empty or missing data ("no network", "no results") show only after the load has finished, never during it: keep "not loaded yet" (`null`) apart from "loaded and empty" (`[]`).
- **Onboarding guide text** lives in `src/onboarding/steps.ts` and is mirrored in `docs/google-cloud-setup.md`; change both together.
- Tauri dev server runs on **port 1420** (HMR on 1421). Don't change these without updating `tauri.conf.json`.
- **HTTP clients** come from `http.rs` (`client`, `client_builder`); clippy rejects `reqwest::Client::new`/`builder` and `reqwest::get`.
- **Locking a `std::sync::Mutex`** goes through `lock::lock`, which carries on after a panic; no `.lock().unwrap()` outside tests.
- **Shared UI:** popovers and dialogs use `src/components/ui/` (`placement.ts`, `usePopover.ts`, `useDialogFocus.ts`, `Surface.css`), and bottom-right notices use `CornerCard`; see [frontend](docs/architecture/frontend.md#floating-panels-and-corner-cards).
- **Shortcut labels** use `useKeybinding(commandId)`, never a literal key, and a button that runs a command carries `data-command={id}`.
- **Browser storage** goes through `src/lib/storage.ts` (reads and writes that never throw).
