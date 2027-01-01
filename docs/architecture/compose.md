[Architecture](README.md) › Compose

# Compose

## Backend

### `compose/`

Tauri-free compose service: MIME building (`lettre`), Reply/Reply All/Forward templates, staged attachments, Gmail drafts, sends (with undo window) via the outbox. Sends and drafts go out from `ComposeDraft.from`, one of the account's "Send mail as" addresses (`send_as_addresses`: its own plus aliases Gmail has verified); a reply or forward starts from the address the original came from or was sent to (To, Cc, then `Delivered-To`), else Gmail's default. `forward.rs` is Forward as attachment: each chosen message (every message Gmail has in a conversation, drafts left out) downloaded as Gmail stores it (`MailApi::message_raw`, `GmailClient::get_raw`) and staged as a `message/rfc822` `<subject>.eml` file; at most 100 messages and 25 MB, checked against Gmail's size estimates before downloading and against the bytes after. `build.rs` sends such a part as it stands (7bit/8bit, as RFC 2046 asks) when its lines allow, else as a base64 `application/octet-stream` `.eml`

## Window

### Panels

Compose panels dock at the bottom of the window (`src/compose/ComposeHost.tsx`); the TipTap editor is lazy-loaded with the panel. The From row is a picker when there's a choice: the account's send-as addresses (`src/compose/sendAs.ts`, kept from the last fetch), and for a new message every account's; with Gmail's signature chosen, each alias brings its own. Change signature in the footer puts any of them (or none) in this message only, and a fill-in that arrives later leaves that choice alone. Signatures (`signatures.ts`) and addresses are fetched once a session; a fetch that failed is tried again by the next message, which doesn't wait for it: the signature is filled in when it arrives.

### Send later

Send later (the menu beside Send, or the palette's `compose.sendLater`) saves the message as a Gmail draft, closes the panel and opens Gmail's Drafts on the web (`gmailDraftsUrl` in `composeStore.ts`; Gmail web can't open a draft from its API id), where Gmail's Schedule send picks the time; Pheeme keeps no schedule.

### Sending a saved draft

A draft in a conversation has Send beside Edit draft (`sendDraft` in `composeStore.ts`): the saved draft goes as it is, through the same send as a panel's (Undo, a refused send back in a panel), without opening it; a draft that can't go yet, or Confirm before sending, opens in a panel instead.

### Formatting bar

The formatting bar under the text (`FormatBar.tsx`, shared with the signature editor in Settings › Signatures) has Gmail's options: undo/redo, font, size, bold/italic/underline, text and background colour (Gmail's 64-colour palette), align, lists, and under More indent, quote, strikethrough and remove formatting, plus the link; its menus are popovers opening upward (`floating.tsx`), so the bar keeps one row. `formatting.ts` holds the TipTap extensions, which write what Gmail sends so other clients show it the same: `<font face|size|color>`, a `background-color` span, `text-align`/`margin-left` styles on paragraphs and Gmail's inline-styled `<blockquote>` (never a class: `split_quote` treats `gmail_quote` as the quoted original), and read them back from saved drafts; Gmail's keys where they don't clash (`GMAIL_KEYS`: `mod+shift+x` strikethrough, `mod+\` remove formatting, `mod+[`/`mod+]` indent, `mod+shift+9` quote, `mod+shift+l/e/r` align).

### Emoji

Insert emoji (`EmojiButton.tsx` in the footer) lazy-loads `EmojiPicker.tsx` with Unicode's list (`unicode-emoji-json`, emoji up to 15.0; search and recently used in `emoji.ts`); it stays open for several picks. A panel is a `data-owns-keys` region, so single-key shortcuts don't fire inside it.

### Dropped files

Files, images and links dropped on a panel are attached: on macOS and Windows Tauri's drop handler is off (`dragDropEnabled`) so the page gets browser drags (`useDomDrops` in `ComposeHost.tsx`, payloads in `drop.ts`; a link or an image that comes only as an address is downloaded by `compose/download.rs`, from the internet only, never the local network), while Linux keeps Tauri's paths (`tauri.linux.conf.json`: WebKitGTK gives the page no file); `src/lib/dropGuard.ts` keeps a drop nothing takes from opening in the window and frames from taking drops.

### Forward as attachment

**Forward as attachment** (`src/compose/respond.ts`; the conversation's More menu and the list's row menu act on the checked conversations, else the open one; a message's own ⋮ menu on that message; the palette's `conversation.forward-attachment`) opens a new message from the account the mail is in with each message attached as an `.eml`; a selection spanning accounts is turned down with a toast.
