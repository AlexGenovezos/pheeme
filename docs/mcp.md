# MCP (AI assistants)

Pheeme can let AI assistants such as Claude Code work with your mail, calendar and Google Tasks while Pheeme is open. It runs a
[Model Context Protocol](https://modelcontextprotocol.io) server on your computer only
(`http://127.0.0.1:43830/mcp`). Assistants go through Pheeme's local API, which does what the app's
own buttons do: the same cache, the same outbox, the same Gmail calls. Nothing touches the database
directly.

## Turn it on

1. Open **Settings › MCP** and turn on **Allow MCP connections**.
2. Under **Connect a client**, name it (for example "Claude Code") and choose **Connect**.
3. Copy the command Pheeme shows and run it in a terminal:

   ```sh
   claude mcp add --transport http pheeme http://127.0.0.1:43830/mcp --header "Authorization: Bearer pheeme_…"
   ```

   The token is shown once and only its hash is stored. If you lose it, connect again and remove the old
   entry.

Other MCP clients that speak Streamable HTTP take the same URL and `Authorization` header.

## What assistants can do

| Tool | What it does |
| --- | --- |
| `list_accounts` | The connected Gmail accounts |
| `list_labels` | Each account's labels and conversation counts |
| `list_mailbox` | Conversations in Inbox, a tab (Primary, Promotions…), Starred, Sent, Drafts, Spam, Trash, All Mail or a label |
| `search_mail` | Gmail search syntax over the cached mail, or Gmail's own search with `gmail: true` |
| `count_mail` | How many conversations a mailbox or search holds and how many are unread, grouped by sender, domain, label, tab or month: "who has the most unread mail in Promotions" in one call |
| `get_thread` | A conversation as plain text, with its attachments' names, types, sizes and ids |
| `list_filters` | Every Gmail filter, in words, flagging those that delete mail, skip the inbox or mark it read |
| `list_sender_rules` | Rules that sort a sender's mail into an inbox tab |
| `search_contacts` | Contacts and people you've written with, by name or address |
| `get_contact` | One person: contact details, recent conversations, and meetings together |
| `sender_report` | Who sent the most mail over the last N days: how much, how much is unread, which tab it lands in, whether you ever write back, and whether it offers unsubscribe. Narrow it to one tab, or rank by unread |
| `filter_audit` | For each filter that deletes, archives or marks mail read, what its criteria matched lately (Gmail search) and where that mail is now |
| `list_calendars` | Each account's calendars, its Calendar time zone, and whether Pheeme may read its calendar |
| `list_events` | Events in a date range (default the next 7 days), repeating events expanded, optionally only those matching some words |
| `search_events` | Events matching some words, by default from 30 days ago to about 11 months ahead |
| `get_event` | One event in full: description, organizer, guests and their answers, video call, repeat rule |
| `find_free_time` | Free slots of a given length inside working hours (default 9 to 5 on weekdays), counting timed events you haven't declined or marked free |
| `list_task_lists` | Each account's Google Tasks lists, and whether Pheeme may read its tasks |
| `list_tasks` | Open tasks in a list or every list (completed ones on request), optionally only those due by a date |

Writes come in groups, each off until you turn it on under **What clients may change**:

| Group | Tools |
| --- | --- |
| Organize mail | `archive`, `move_to_inbox`, `mark_read`, `mark_unread`, `star`, `unstar`, `move_to_tab` (Primary, Promotions…), `change_labels`, `create_label`, `mark_spam`, `trash` |
| Change Gmail filters | `create_filter`, `delete_filter`, `save_sender_rules`, `delete_sender_rule` |
| Write drafts | `create_draft` (new or a reply) |
| Send mail | `send_mail`: a new message or a reply (the same fields as `create_draft`), or a draft by its `draft_id` |
| Unsubscribe | `unsubscribe`: one-click unsubscribe (RFC 8058) for lists that offer it; for others, or when that fails, it returns the link |
| Change calendar | `create_event`, `update_event` (time, title, place, description, guests, Meet link, repeat), `move_event` (to another calendar), `copy_event` (also to another account), `delete_event`, `respond_to_event` |
| Change tasks | `create_task` (or a subtask), `update_task` (title, notes, due date, completed, move to another list), `move_task` (reorder, indent), `delete_task`, `create_task_list`, `rename_task_list`, `delete_task_list` (and its tasks) |
| Save contacts | `save_contact`: adds a person to Google Contacts; someone already there is left as they are |
| Use files on this computer | `download_attachment`: saves an attachment to Downloads. Also lets `create_draft` and `send_mail` attach files (`attachments`), when their own group is on |

Mail changes go through the same outbox as the app's buttons, so they show in Pheeme at once and reach
Gmail in order. Calendar and task changes go to Google the way the Calendar's and Tasks panel's own buttons do,
and show once Google confirms them. A tool whose group is off answers with the setting to turn on.

Calendar times come and go in your Google Calendar time zone (`time_zone` picks another): a date-time
like `2026-11-20T15:00`, or a date like `2026-11-20` for an all-day event. Calendar and task tools need
calendar access (which includes tasks), which you allow by opening Calendar in Pheeme. Guests an assistant adds see the event on their
calendars but aren't emailed unless it sets `notify_guests` (the tool tells it to ask you first).
Answering an invitation always tells the organizer, as it does in Google Calendar.

`archive`, `mark_read`, `mark_unread`, `star`, `unstar` and `move_to_tab` take a `query` (search syntax) instead of
`thread_ids`: the cached matches change at once, and Gmail changes matching mail that isn't downloaded
yet, without the assistant listing every conversation first. `dry_run: true` says how many cached
conversations would change and changes nothing. `trash`, `mark_spam` and `move_to_inbox` take `thread_ids` only.
`move_to_inbox` also rescues mail from Trash and Spam (as Gmail's **Not spam** does), so an assistant
can undo what a filter caught. `move_to_tab` files mail under another inbox tab as Gmail's **Move to tab**
does (archived mail stays archived), so mail a new filter would have sorted can follow it.

Lists are kept small for assistants: snippets lose the invisible padding marketing mail puts in them and
stop at 120 characters, labels read like mailbox names (`inbox`, `promotions`, `trash`, then your
labels), flags appear only when set, and a page stops early (its cursor carries on) rather than grow
past about 60,000 characters. `compact: true` leaves out snippets and labels.

Drafts wait in Drafts for you, signed the way Settings › Compose signs the mail you write in Pheeme
(new messages and replies each take their own choice). With **Send mail** on, `send_mail` sends at
once, through the same outbox as the compose panel's Send but without its Undo window, signed the
same way; a draft sent by `draft_id` goes as it is and leaves Drafts. If Gmail refuses a message,
Pheeme shows the same notice as for your own sends, and Open puts it back in Drafts. Send mail is a
separate switch from Write drafts, so a client can draft for you without being able to send.

`create_draft` and `send_mail` attach files by their full path, up to 25 MB a message. With **Use files on
this computer** on, a client can attach any file you can open, and text in an email could talk it into
attaching the wrong one, so turn it on only for clients you trust with your files. `download_attachment`
always saves to Downloads, and never replaces a file there.

Try asking: "Audit my Gmail filters: is anything being deleted that shouldn't be?" or "Who sends me the
most mail, and what should I filter or unsubscribe from?" or "Find an hour next week when I'm free and
draft a reply to Sam offering two times."

## Safety

- Off by default, and every write group off by default. Turning the main switch off stops the server.
- Loopback only: the server never listens on a network interface, and refuses requests whose `Host` or
  `Origin` isn't `127.0.0.1`/`localhost` on its port.
- Each assistant has its own token. **Remove** revokes it at once.
- Each assistant may make 120 reads and 30 changes a minute. Past that, a call is refused (and logged)
  with how many seconds to wait, so a runaway loop can't flood Gmail or your calendar.
- One-click unsubscribe only POSTs to an https link on a public host name, never to an IP address or a
  local name, and doesn't follow redirects.
- **Activity** lists every tool call (Pheeme keeps the latest 1,000): which client, which tool, when, and
  any error. Open a call to see exactly what it sent (its arguments, as received) and what came back: a
  change's whole answer, or for a read, the ids of the conversations, messages and filters it returned,
  and the senders and contacts it named (the mail itself isn't copied into the log). Calls Pheeme refused are listed too.
  Mods' mail reads and drafts are listed here too, as "<mod name> (mod)". They go through the same local
  API, but under the mail scopes the user granted the mod, so the switch above doesn't affect them.

If port 43830 is taken, Settings says so; quit whatever is using it and turn the switch off and on.
