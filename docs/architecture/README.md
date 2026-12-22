# Architecture

How Pheeme works today, by area. [CLAUDE.md](../../CLAUDE.md) has the short module map and the
conventions every change follows; these pages have the detail. When a change alters what a page
describes, update that page in the same PR.

| Page | Covers |
|------|--------|
| [Core](core.md) | Accounts, the Gmail client and its quota, sync, the outbox, app lifecycle, telemetry |
| [Mail](mail.md) | Reading and changing mail, attachments, contacts, labels, filters, vacation responder, stats, print |
| [Compose](compose.md) | Drafts, sending, signatures, formatting, attaching files |
| [Calendar](calendar.md) | Calendar sync and writes, invitations, reminders, availability, templates, sets, weather |
| [Tasks](tasks.md) | Google Tasks, the Tasks panel, Today and Plan today |
| [Assistants and mods](assistants-and-mods.md) | The local API, the MCP server, the mod runtime |
| [Frontend](frontend.md) | Stores, Settings, shared UI, the browser preview |
| [Database](database.md) | Every table and why it exists |
