[Architecture](README.md) › Mail

# Mail

## Backend

### `mail/`

Tauri-free mail service the commands call: cached list/thread/label reads, changes via the outbox. `mail.rs` is `MailService`'s core (lists, threads, labels, changes); `dto.rs` what reads return; `attachment.rs` attachment bytes, saving and opening copies, inline images, invitation parts and file names; `open_timing.rs` the progress and timing of opening a thread; `original.rs` Show original (`message_original`, `save_original`: the message's `format=raw` source through `MailApi::message_raw`, always from Gmail inside `user_action`, never cached; the Message ID, Date, From, To, Subject and the SPF/DKIM/DMARC results of the topmost `Authentication-Results` are parsed from its headers by the pure `summarize`; the text sent to the window is cut at 1 MB unless `full` (Copy asks for it all), `save_original` writes the whole source as `Subject.eml` into Downloads); `search.rs` local and Gmail search, recent searches and changes to every match of a search

### `render.rs`

Email HTML sanitizer (`ammonia`) and signed `pheeme-att` URLs for inline `cid:` images

### `attachment_cache.rs` / `attachment_kind.rs`

Encrypted attachment bytes on disk (`{cache}/attachments-v1/{account}/{message}/{row}`): a sweep at launch (and after every 50 MB of downloads) removes orphans, then the least recently used files past 500 MB; `clear` deletes them all. `attachment_kind` decides which files the preview shows and which open in the default app

### `body_retention.rs`

Periodic trim (launch, then every 6 h): bodies of mail older than the 180-day body window go back to metadata only 30 days after they were downloaded; `clear_all` (Clear downloaded mail) does it for every body at once

### `contacts.rs`

Tauri-free recipient suggestions for To/Cc/Bcc, answered locally: addresses from synced mail (the `contacts` table, kept by a trigger on `messages`) plus Google Contacts and "Other contacts" downloaded through the People API (`gmail/people.rs`) after launch and every 6 h. Settings › Contacts walks an account through turning the People API on and signing in again. `contacts/person.rs` answers the person card (`src/contacts/PersonPanel.tsx`, opened through `personStore` from a sender or recipient in Mail and a guest or organizer in the event popover): phone, organization and photo from Google Contacts, recent conversations, and meetings together in the next 90 and last 180 days

### `labels.rs`

Tauri-free label service: create, rename/re-nest (cascading to sublabels), colour, visibility and delete (with sublabels), straight to Gmail's labels API (not the outbox), then written to the cache

### `filters.rs`

Every Gmail filter, described in words with label names (sender rules are the narrow kind `sender_rules.rs` edits; Settings › Filters lists them too), and the searches the assistants' `filter_audit` runs from a filter's criteria (`criteria_query`, `wanted_query`, `now_in`). The editor's `FilterSpec` is Gmail web's filter form (search options and actions; `FilterSpec::of` is `None` for a filter the form can't show, which Settings won't edit). Straight to Gmail inside `user_action`, never the outbox: `replace` (Edit) creates the new filter, then deletes the old one, deleting the new one again if that fails (`Incomplete` when even that fails); `forwarding_addresses` offers only verified ones. Also apply filter (`apply_to_existing`) sends the filter's label changes to every match through `MailService::modify_search` (the outbox's sweep), and Delete it trashes every match Gmail's search finds (`every_match`); forwarding and Never send it to Spam only affect new mail, as in Gmail

### `vacation.rs`

Tauri-free vacation responder (Gmail's out-of-office reply), one-to-one with `users.settings.vacation` (`gmail/vacation.rs`; `gmail.settings.basic`): read when asked and saved straight to Gmail (not the outbox), never cached. `end` is Gmail's End now (reads, then saves it off with the rest unchanged). A Workspace account is one not on `gmail.com`/`googlemail.com`; only those can limit replies to their domain. The UI is `src/vacation/`

### `stats.rs`

Tauri-free Mail stats, shown in the Stats window (`src/stats/`, opened from the sidebar footer or the palette's `stats.open`): received mail per local day, inbox tab and user label, and the top senders (`senders::report`), with how much was opened, replied to (the account wrote in the conversation later) or starred, from the cache only. `senders::unsubscribe` (also behind MCP's `unsubscribe` and the conversation's Unsubscribe) follows one-click links and hands back a page or `mailto:` otherwise (when one click fails, MCP gets those with the error; the window gets the error)

### `print.rs`

Print (`conversation.print`, `mod+p`, the conversation's More menu: the whole conversation, or only its latest message when Settings › Reading says so, `src/mail/printSettings.ts`; each message's printer button prints that message alone): the window builds the page from the open conversation (`src/mail/print.ts`: subject, then each printed message's people, date, sanitized body and files) and `print_email` opens it in a window of its own (`print-N`) served over `pheeme-print` with a policy that runs no script, then the system print dialog over it, as Gmail's print tab does. Remote images are held back when a message is in Spam

## Window

### Mail actions

Mail actions (archive, trash, star, important, read, labels, reply, new message) are re-exported from `src/mail/actions.ts`, shared by buttons, menus and shortcuts (Report spam, `!`, is in the conversation's More menu and the row menu: it adds SPAM and removes INBOX, leaves the list (search results too), skips conversations in Spam, Trash or Drafts by their own labels, and its Undo gives INBOX back only to those that had it; in Spam the Archive slot is Not spam); they live beside it by topic: `change.ts` (what they share: `apply`, targets, opening a conversation, and Undo, which puts back only the conversations the action changed), `mutations.ts`, `labelActions.ts`, `categories.ts`, `navigation.ts`, `searchActions.ts`, and `src/compose/respond.ts` (reply, new message).

### Importance

Importance (Gmail's `IMPORTANT` label, which rows already carry in `systemLabelIds`, so no new DTO field) is `setImportant` in `mutations.ts` through the outbox with Undo, changing only the conversations not already in that state (`+`/`=` mark, `-` clears; `=` is the hidden `conversation.mark-important-alt` command, since a command has one key; in the Important mailbox Not important takes the row out (in a search it stays until the next reload, like archive); Spam and Trash rows can't be marked, since Gmail shows only their SPAM/TRASH label there); `importance.ts` holds the label rules and `ImportantMark.tsx` is the chevron every list row reserves at the start of its sender (filled when important, an outline on hover, click toggles), so no row changes width in either density. The More menu, the row menu and multi-select swap one item's words between Mark as important and Mark as not important.

### Optimistic changes

Each action's optimistic changes go through one `OptimisticOp` (`src/mail/optimistic.ts`), which patches the list rows, cached conversations and unread counts and releases them all when the command settles; the stores hold them over reloads with `PendingChanges` (`src/store/pendingChanges.ts`).

### Unsubscribe

Unsubscribe in the conversation (`src/mail/unsubscribe.ts`, `UnsubscribeDialog.tsx`): every `MessageDetail` carries `unsubscribe` (`one_click`, `link`, `email` or `none`, from its `List-Unsubscribe`/`List-Unsubscribe-Post` headers by `senders::options` in `mail/dto.rs`), so `MessageCard` draws the Unsubscribe button beside the sender from the first frame (not on your own mail or drafts); it asks "Unsubscribe from <sender>?" (`UnsubscribeDialogHost` in `AppShell`), then `unsubscribeFrom` calls the same `unsubscribe_sender` command as Stats and tells what happened (done, page opened, message ready to send). Senders handled this session live in `useUnsubscribeStore` keyed by account and message (Stats' row uses its sender's newest message), and the button's text becomes "Unsubscribed" (or "Opened", which can be asked again) in the same slot, both words laid in one cell so its width never changes. The palette's and More menu's "Unsubscribe from sender…" (`conversation.unsubscribe`) ask about the open conversation's newest message that offers it. Preview fixtures carry `unsubscribe` per message.

### Show original

Show original (`src/mail/original.ts`, `OriginalDialog.tsx`; the conversation's More menu and the palette's `conversation.show-original` for the latest message, the ⋮ menu on each message card for that message) opens a dialog over the app (a `DetailDialog`, so Esc, the focus trap and focus return come with it; not a window like Print, since it is a quick look that needs no page of its own): the summary rows and the SPF/DKIM/DMARC results from the first frame (skeletons until Gmail answers), Download original (the `.eml` to Downloads, with Show in folder, as attachments save), Copy to clipboard (a source cut for display is fetched whole for the clipboard) and the monospace source; offline it says so in the source's place with Try again. The browser preview fakes it in `src/preview/original.ts` (`?original=fail` for failed checks, `?original=offline`).

### Attachment preview

Clicking an attachment (or Space on it) opens a Quick Look-style preview over the blurred app (`src/mail/preview/`): PDFs (pdf.js; the newer JavaScript built-ins it calls, which an older Mac's WebKit lacks, come from `pdfjsPolyfills.ts`, loaded before it in the window and in its worker `pdf.worker.ts`, and its test fails when a pdf.js upgrade needs another), Word (docx-preview, in a script-less sandboxed frame), PowerPoint (`@aiden0z/pptx-renderer`, slides mounted as they scroll into view, external media blocked), spreadsheets and CSV, images and text (text and CSV decoded by `decodeText.ts`: UTF-16 by its mark, then UTF-8, then Windows-1252), each reader lazy-loaded; opening a conversation prefetches its attachments into the disk cache.

### Dragging attachments out

Dragging an attachment out of the window drops a copy into a folder or another app (`src/mail/attachmentDrag.ts`: a named copy from `prepare_attachment_drag`, downloaded first if needed, then the system drag from `start_attachment_drag` in Rust's `drag_out.rs`: the `drag` crate on macOS and Windows, GTK on Linux).

### Labels

Label UI lives in `src/labels/`: the label tree (nesting by `/` in names), palette and chip colours, the searchable picker behind Label as… and Move to…, and the create/edit/delete dialogs. The sidebar's Labels section (the tree rows and each label's menu) is `src/shell/sidebar/Labels.tsx`, beside the sidebar's keyboard navigation (`keys.ts`).

### Filters

Gmail filters UI lives in `src/filters/`: Settings › Filters (`FiltersSettings.tsx`, every filter per account as its search and its actions in words, with Edit, Delete with Undo, and Create filter) and the editor dialog (`FilterEditor.tsx`, mounted after Settings so it opens over it; form rules in `form.ts`), which Filter messages like these (`likeThese.ts`, the conversation's More menu and the palette's `conversation.filter-like-these`) opens with the sender in From. Every field renders from the first frame; the label picker, forward address and category stay disabled until their action is ticked, and Also apply filter shows how many conversations Gmail's search matches (`filter_matches`, from message ids, at most 10 pages) once known.

### Vacation responder

The vacation responder lives in `src/vacation/`: Settings › Vacation responder (`VacationSettings.tsx`, a page of its own in the Mail group) has one form per account, read from Gmail when it opens and saved with Save (`form.ts` turns Gmail's responder into the form and back: the first day starts at this computer's midnight, the last day runs to the next one). Every field shows from the first frame, disabled while loading or Off; Last day waits for its switch and can't be in the past while the responder is on, and the domain limit stays disabled for personal accounts. The message is the compose editor (`VacationEditor.tsx`, HTML, a fixed-height box). `vacationStore.ts` keeps each account's responder, read at launch, every 15 minutes and on returning to the window (at most every 5); while one is on, `VacationNotices.tsx` shows a corner card with End now. The preview's `?vacation=on` turns the first account's on, `?vacation=missing` answers as an account without the settings scope.

### Speed reader

The speed reader (`src/speedread/`) flashes one word at a time from emails that are mostly prose. `text.ts` decides which emails qualify and extracts their paragraphs, `words.ts` holds the focus-letter and pause rules, and its settings (`settings.ts`) are shared by the reader dialog and Settings › Reading.

Invitations in a conversation are in [Calendar](calendar.md#calendar-inside-mail).
