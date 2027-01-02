[Architecture](README.md) › Frontend

# Frontend

## Stores

The main Zustand stores:
- `accountStore` — connected accounts (load, upsert, remove)
- `mailStore` — the active mailbox or search results (paged, optimistic patches), reloaded on `sync:*` events; search combines instant local matches with background Gmail pages
- `labelStore` — per-account labels, label counts and category counts, plus the All Inboxes unread count
- `threadStore` — thread-detail cache with prefetch; evicts on `sync:messages_updated`
- `inboxTabsStore` — per-account hidden Inbox tabs (Primary is always shown)
- `downloadStore` — the mailbox download (an account's first sync and the backfill) and the re-check after Gmail's history expired (`resyncChecked`: cached messages the resync has re-read, counted against the cache rather than Gmail's total, so the card shows "Checking your mailbox" instead of a stuck 99%): `get_sync_progress` every 2 s while one runs, else on `sync:started`; the corner card it feeds can be closed until another account starts downloading
- `uiStore` — active mailbox, search text and account scope, selected thread, multi-select, pane layout
- `calendarStore` (`src/calendar/`) — Mail or Calendar in front (`mode`), the Day/Week/Month view (both remembered), the day shown, each account's calendars and access, the events of the months around the days on screen (kept in memory, so switching views or stepping draws at once; a day outside them shows only once its events are read), the open event popover, and the email pinned beside the calendar (`pinned`, with the time Day/Week open scrolled to)
- `tasksStore` (`src/tasks/`) — every account's task lists and tasks access, each list's tasks (read while the Tasks panel is open), the dated tasks of the days the calendar shows, the task open for editing, and whether the panel is open (remembered); changes show at once, go straight to the Tasks API, and snap back with a toast if Google refuses
- `editStore` (`src/calendar/`) — calendar editing: the new event being placed (quick create), the open editor, the question a write waits on (`ask`), an event being dragged or saved somewhere new, events hidden while being deleted, and calendar search
- `composeStore` (`src/compose/`) — open compose panels (autosave, close prompt) and sends waiting out undo or Gmail's confirmation (the pending-send tracking, Undo and failed-send notices are in `sending.ts`; what a message needs before it can go in `draft.ts`; staging attached, pasted and dropped files in `staging.ts`; which Gmail drafts each panel has been in `draftLedger.ts`); a refused or undone send reopens its panel
- `signatures` (`src/compose/signatures.ts`) — per-account signature choices for new messages and replies/forwards (Gmail's, one of the account's own named ones, or none), saved in `app_settings` (`compose/signatures.rs`, which also signs what AI assistants draft and send) and mirrored in localStorage, and the last fetched Gmail signatures (`users.settings.sendAs`) in localStorage. The signature sits in the body as one `div.gmail_signature` block (`SignatureNode`), above the separately held quote; Settings › Signatures edits them

## Shell and shared UI

### Sidebar footer

The sidebar footer (`src/shell/SidebarFooter.tsx`, the same in Mail and Calendar) holds the Mail | Calendar switch, Settings, Stats, Add account and Check for updates.

### Settings

Settings is a dialog over the app (`src/settings/`). Pages, sections and rows are declared as data: a new setting is one `SettingDef` in a section of its page under `src/settings/pages/`. A page's part can also be a block that draws itself (`SettingsBlockDef`), so per-account parts sit on the page they belong to (Sender rules in Inbox, Diagnostics in About). Keyboard shortcuts come from the command registry; user rebindings are overrides stored by `src/keyboard/bindings.ts`, so label a button with `useKeybinding(commandId)` rather than a literal key. A default key that a label also needs is written once, in `src/keyboard/defaultKeys.ts`: the command definition reads it, and the label falls back to it before the command registers. Browser storage goes through `src/lib/storage.ts` (reads and writes that never throw).

### What's new

What's new (`src/whatsNew/`): the first launch on a new version with an account connected opens a dialog with the notes of every release since the one last run (`docs/releases/vX.Y.md`, the cards Settings › About shows, `ReleaseNotes.tsx`). `whatsNew.ts` holds the rules: localStorage `pheeme.whats-new.seen` is written when it closes, so a restart before then shows it again; nothing remembered is a fresh install with no account (stays closed) or an update from before it was remembered (this release's notes alone). It waits while Plan today is open, and Plan today waits for it. An open What's new doesn't hold back an automatic update restart. The preview's `?whatsNew=0.38` plays an update from 0.38.

### Floating panels and corner cards

Floating panels share `src/components/ui/`: `placement.ts` (pure, tested: clamp to the window, beside an anchor, under or over a field), `usePopover.ts` (`usePopover` for a panel opened at a point: kept on screen, also when it grows, closed by an outside press or window blur, focus moved in and back; `useDismiss` for the dismissal alone), `useDialogFocus.ts` (the Modal focus trap, shortcut suspension and focus return, shared by Settings, the speed reader and the attachment preview, which key-handle for themselves) and `Surface.css` (`popover-surface`, `dialog-surface`, `dialog-scrim`: the border, radius, background and shadow every popover and dialog shares, at zero specificity so a component's own rule wins; `dialog-scrim--large` adds the margin and fade around a dialog the size of Settings). New popovers and dialogs use these instead of pasting the declarations. Everything in the bottom-right corner draws through `CornerCard` (`src/components/ui/CornerCard.tsx`): toasts, and the cards `src/shell/CornerNotices.tsx` pins under them (offline, Gmail slowing sync, each account's failed sync or sign-out with Sign in again, the mailbox download from `downloadStore`, a vacation responder that's on, the update offer). Sync trouble goes there, never as a note pushing the sidebar down; the account header keeps only its warning triangle.

### Browser preview

Browser preview (`npm run dev`) answers every command from `src/preview/` fixtures, which mutate and emit `sync:messages_updated` like the app.
