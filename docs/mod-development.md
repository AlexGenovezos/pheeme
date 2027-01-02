# Pheeme Mod Developer Guide

This guide covers everything you need to build, test, and ship a Pheeme mod using **Mods API 1 and API 2**. For installing and managing mods as a user, see [Mods](mods.md).

## Architecture & Security Model

Every installed mod runs inside its own isolated **QuickJS** JavaScript runtime on a dedicated Rust worker thread (`src-tauri/src/mods/runtime.rs`).

```
┌────────────────────────────────────────────────────────────────────┐
│  React UI (src/mods/, ComposePanel)                                │
│  Renders pure-data blocks (text, button, toggle, input, textarea)  │
└───────────────────────────────▲────────────────────────────────────┘
                                │ Tauri IPC & events (mods:changed, mods:compose_insert)
┌───────────────────────────────▼────────────────────────────────────┐
│  Rust Host (ModService in src-tauri/src/mods/mod.rs)               │
│  • Enforces manifest permissions, API version, & payload limits    │
│  • Stores OAuth tokens & API keys in OS Keychain                   │
│  • Executes HTTP requests & attaches credentials outside JS        │
│  • Bridges scoped mail reads/drafts through LocalApi               │
└───────────────────────────────▲────────────────────────────────────┘
                                │ Bounded JSON RPC (max 64 KiB / msg)
┌───────────────────────────────▼────────────────────────────────────┐
│  Sandboxed QuickJS Worker (per mod)                                │
│  • Only global: frozen `pheeme` API object                         │
│  • No DOM, fetch, WebSocket, Node APIs, filesystem, or Tauri IPC   │
└────────────────────────────────────────────────────────────────────┘
```

Key security invariants:
- **Zero ambient capabilities:** Mod scripts cannot access the DOM, `fetch`, `window`, `document`, `process`, filesystem, or Tauri internals.
- **Pheeme attaches credentials in Rust:** OAuth tokens (`permissions.connections`) and API keys (`permissions.secrets`) are entered in Pheeme's Settings UI, saved in the OS Keychain, and attached by the Rust host only to declared HTTPS `apiOrigins`. Redirects are never followed. Response bodies go to the mod as they are, so an origin that echoes request headers would reveal the key: declare only the provider's own API origins.
- **Explicit consent & atomic updates:** Installing copies the package into Pheeme's app-data directory. Changing any connection or secret declaration clears the old credentials (with automatic rollback if the updated mod fails to start).
- **Mods cannot send email:** Even with `draft.create`, mods can only save drafts or insert text into an open compose window for the user to review and send.

---

## Quickstart

A mod is a folder containing `manifest.json` and one bundled JavaScript entry file (no `node_modules` or runtime module loader). Pheeme never installs packages or runs install scripts.

### 1. Create a folder

```
my-mod/
├── manifest.json
└── main.js
```

### 2. Write `manifest.json`

```json
{
  "id": "yourname.quick-summary",
  "name": "Quick Summary",
  "version": "1.0.0",
  "apiVersion": 2,
  "entry": "main.js",
  "description": "Summarize the open email using local Ollama.",
  "commands": [
    { "id": "summarize", "title": "Summarize open conversation" }
  ],
  "permissions": {
    "network": [],
    "localNetwork": ["http://127.0.0.1:11434"],
    "connections": [],
    "secrets": [],
    "mail": ["read.current"]
  }
}
```

### 3. Write `main.js`

```js
let summary = "Open a conversation and click Summarize.";

async function render() {
  await pheeme.render("panel", [
    { type: "text", text: summary },
    { type: "button", id: "summarize", label: "Summarize" },
  ]);
  await pheeme.render("compact", [
    { type: "button", id: "summarize", label: "Summarize" },
  ]);
}

pheeme.on("summarize", async () => {
  try {
    const detail = await pheeme.mail.getCurrentThread({ maxCharsPerMessage: 4000 });
    if (!detail) {
      summary = "No conversation is currently open.";
      return await render();
    }
    const text = detail.messages
      .map((m) => `From: ${m.from || "Unknown"}\n${m.body || ""}`)
      .join("\n\n");
    const res = await pheeme.http.request({
      url: "http://127.0.0.1:11434/api/chat",
      method: "POST",
      contentType: "application/json",
      timeoutMs: 60000,
      body: JSON.stringify({
        model: "llama3.1:8b",
        stream: false,
        messages: [
          { role: "system", content: "Summarize this email thread in 3 bullet points." },
          { role: "user", content: text.slice(0, 20000) },
        ],
      }),
    });
    summary =
      res.status === 200
        ? JSON.parse(res.body).message?.content || "Empty response."
        : `Ollama returned HTTP ${res.status}.`;
  } catch (err) {
    summary = err instanceof Error ? err.message : "Request failed.";
  }
  await render();
});

render();
```

### 4. TypeScript setup (optional)

Copy `sdk/pheeme.d.ts` into your project for full autocomplete and type checking, then bundle to a single IIFE file targeting ES2020:

```sh
npx esbuild src/main.ts --bundle --format=iife --target=es2020 --outfile=dist/main.js
cp manifest.json dist/manifest.json
```

Install the `dist/` folder (without `node_modules`).

### 5. Install & iterate quickly

1. Open **Settings → Mods → Install from folder** and choose your mod folder (`Cmd + Shift + G` on macOS to paste paths inside hidden folders).
2. Review the requested permissions and click **Install and enable**.
3. After editing your source files, click **Update from folder** right on your mod's card in **Settings → Mods** → **Approve update** (no file picker needed; Pheeme remembers the folder you installed from).
4. **Reload** restarts the currently installed copy without re-reading disk files.

---

## Manifest Reference (`manifest.json`)

Validate manifests against `sdk/manifest.schema.json`. Unknown fields are rejected (`deny_unknown_fields`).

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase `a-z`, `0-9`, `.`, `_`, `-`; starts with alphanumeric; max 64 chars (e.g. `yourname.my-mod`). |
| `name` | `string` | Yes | Display name; 1–100 chars. |
| `version` | `string` | Yes | Mod package version (independent of `apiVersion`); 1–40 chars. |
| `apiVersion` | `1 \| 2` | Yes | `1` for basic mods; `2` for scoped mail, keychain secrets, `textarea`, `compose` surface, `localNetwork`, and custom HTTP timeouts. |
| `entry` | `string` | Yes | Relative path to a `.js` file inside the folder (no `..`, no symlinks). |
| `description` | `string` | No | Shown in Settings and consent screen; max 1,000 chars. |
| `commands` | `Command[]` | No | Up to 32 command palette / shortcut entries: `{ id, title, shortcut? }`. Shortcuts conflicting with built-in keys are left unassigned. |
| `permissions` | `Permissions` | No | All permission arrays default to `[]`. |

### `permissions`

#### `permissions.network` (API 1 & 2)
Up to 16 exact HTTPS origins (`"https://api.example.com"`) for unauthenticated requests. No wildcards, paths, query strings, or private/loopback IPs.

#### `permissions.localNetwork` (API 2 only)
Up to 4 explicit loopback HTTP origins: `"http://127.0.0.1:<port>"` or `"http://localhost:<port>"` (e.g. `"http://127.0.0.1:11434"` for Ollama).
- Pheeme's reserved internal ports (`43821` OAuth callback, `43830` MCP server) are blocked.
- DNS resolution must return loopback addresses only.
- OAuth connections and keychain secrets cannot be sent to `localNetwork` URLs.

#### `permissions.connections` (API 1 & 2)
Up to 8 OAuth 2.0 Authorization Code + PKCE connections. See `examples/mods/spotify/manifest.json`:

```json
{
  "id": "spotify",
  "name": "Spotify",
  "authorizationUrl": "https://accounts.spotify.com/authorize",
  "tokenUrl": "https://accounts.spotify.com/api/token",
  "scopes": ["user-read-currently-playing"],
  "apiOrigins": ["https://api.spotify.com"]
}
```

- `authorizationUrl` and `tokenUrl` must be HTTPS, and `authorizationUrl` can't have a query string.
- A request that names the connection can only go to its `apiOrigins`. Pheeme attaches the token and refreshes it when needed.
- Redirect URI is fixed to `http://127.0.0.1:43821/callback`.
- Desktop mods must use public clients (PKCE) and never embed a client secret.
- Changing any field of a connection clears its saved tokens on update.

#### `permissions.secrets` (API 2 only)
Up to 8 keychain-backed API keys the user enters and removes in **Settings → Mods → \<Your Mod\> → API keys**:

```json
{
  "id": "anthropic",
  "name": "Anthropic",
  "header": "x-api-key",
  "prefix": "",
  "apiOrigins": ["https://api.anthropic.com"],
  "headers": {
    "anthropic-version": "2023-06-01"
  }
}
```

| Field | Required | Default | Rules |
| --- | --- | --- | --- |
| `id` | Yes | — | Valid lowercase ID, unique within `secrets`. |
| `name` | Yes | — | Display label in Settings; 1–100 chars. |
| `header` | No | `"Authorization"` | Valid HTTP header name (1–64 chars); hop-by-hop and sensitive headers (`host`, `cookie`, `content-type`, etc.) are forbidden. |
| `prefix` | No | `""` | Prepended before the key value (e.g. `"Bearer "` for OpenAI); max 32 chars, no CR/LF. |
| `apiOrigins` | Yes | — | 1–8 exact HTTPS origins where the host may attach this key. |
| `headers` | No | `{}` | Up to 8 fixed non-secret headers (e.g. API version headers); values max 256 chars. |

Changing any field of a secret declaration clears the saved key on update.

#### `permissions.mail` (API 2 only)
Array of unique scopes granting least-privilege mail access:

| Scope | Grants |
| --- | --- |
| `"read.current"` | `pheeme.mail.getCurrentThread()` and `"mail.thread_changed"` events. |
| `"read.search"` | `pheeme.mail.search()` and `pheeme.mail.getThread()`. |
| `"draft.create"` | `pheeme.mail.createDraft()` and `pheeme.compose.insert()`. Cannot send email. |

Reading a conversation may download its message bodies from Gmail. These scopes are the mod's own grant: they don't need Settings › MCP turned on. Each conversation a mod reads, search it runs and draft it saves is logged under the mod's name, with its arguments and the IDs it got back; **Settings › MCP › Activity** shows the latest 50 calls from all mods and assistants.

---

## UI Surfaces & Controls

Mods render declarative JSON control blocks via `pheeme.render(surface, blocks)`. HTML, CSS, and custom components are never accepted; all text is rendered safely as plain text.

### Surfaces

| Surface | Where it renders | Max controls | Allowed blocks | API |
| --- | --- | --- | --- | --- |
| `"panel"` | Right-side mod panel (opened from sidebar) | 32 | All | 1 & 2 |
| `"settings"` | **Settings → Mods → \<Your Mod\> → Preferences** | 32 | All | 1 & 2 |
| `"compact"` | Sidebar footer entry under the mod name | 4 | `text`, `button`, `toggle`, `input` (no `textarea`) | 1 & 2 |
| `"compose"` | Inline buttons in the Compose / Reply footer toolbar (requires `"read.current"`, since a click hands the mod the draft) | 4 | `button` (others ignored in toolbar; no `textarea`) | 2 |

### Control Blocks

```ts
type Control =
  | { type: "text"; text: string }
  | { type: "button"; id: string; label: string; disabled?: boolean }
  | { type: "toggle"; id: string; label: string; value: boolean }
  | { type: "input"; id: string; label: string; value: string }
  | {
      type: "textarea";      // API 2 only; panel & settings surfaces only
      id: string;
      label: string;
      value: string;
      placeholder?: string;  // max 200 chars
      rows?: number;         // 2–16 (default 4)
      submitLabel?: string;  // 1–40 chars (default "Save")
    };
```

- `text`: max 2,000 bytes (API 1) or **16,384 bytes** (API 2). Rendered with `.selectable` so users can highlight and copy text.
- `input`: max 2,000 bytes; submitting calls `pheeme.on(id, (value: string) => ...)`.
- `textarea`: max **16,384 bytes**; supports `Cmd/Ctrl + Enter` to submit and calls `pheeme.on(id, (value: string) => ...)`.
- `toggle`: delivers `boolean`.
- `button`: delivers `null` on `"panel"`, `"settings"`, and `"compact"`. On `"compose"`, delivers the active composer context:

```ts
{
  kind: "new" | "draft" | "reply" | "replyAll" | "forward",
  subject: string,
  currentText: string,   // plain body text excluding signature, a line per paragraph and list item, cut to fit the 24 KiB action value
  truncated: boolean,    // currentText is only the start of the draft; replace: true will be refused
  accountId: string,
  threadId: string | null,
  insertToken: string    // pass to pheeme.compose.insert to answer this click
}
```

---

## JavaScript Runtime API (`pheeme`)

The frozen global `pheeme` object is the only host interface exposed to your script.

### `pheeme.apiVersion`
`1 | 2` — matches the `apiVersion` declared in your `manifest.json`.

### `pheeme.on(id, handler)`
Registers an async or sync handler for a command ID, control ID, or system event. Returns an unsubscribe function. Up to 128 handlers. IDs are local to the mod: Pheeme adds the mod's ID to its commands in the palette and shortcuts. A command delivers `null`.

- **Built-in event (API 2, requires `"read.current"`):**
  ```js
  pheeme.on("mail.thread_changed", (ctx) => {
    // ctx is { accountId: string, threadId: string } | null
  });
  ```
- **Always catch expected errors inside handlers.** An uncaught exception or unhandled promise rejection stops the mod and marks it errored in Settings.

### `pheeme.render(surface, blocks)`
Replaces the rendered controls for `surface`. Returns `Promise<void>`.

### `pheeme.storage.get(key)` / `pheeme.storage.set(key, value)`
Per-mod JSON key-value store persisted across restarts (`data/<mod-id>.json`). A mod can't read another mod's store.
- `get` resolves to `null` for a key that was never set.
- Max 128 keys, 64 KiB total JSON.
- Keys, like command and control IDs, must follow lowercase ID syntax (`^[a-z0-9][a-z0-9._-]{0,63}$`).
- Never store API keys or tokens here — use `permissions.secrets` or `permissions.connections`.

### `pheeme.http.request(options)`
```ts
const { status, body } = await pheeme.http.request({
  url: "https://api.openai.com/v1/chat/completions",
  method: "POST",               // GET | POST | PUT | PATCH | DELETE (default GET)
  contentType: "application/json", // application/json | application/x-www-form-urlencoded | text/plain
  body: JSON.stringify({ ... }),
  connection: "spotify",        // optional: OAuth connection ID (mutually exclusive with secret)
  secret: "openai",             // optional (API 2): keychain secret ID
  timeoutMs: 60000,             // optional (API 2): 1000–120000 ms (default 60000; 20000 in API 1)
});
```
- Returns `{ status: number, body: string }` for all HTTP statuses (including 4xx/5xx).
- Rejects on transport/DNS/timeout/policy errors with a sanitized message.
- There is no option for other request headers (a secret's `headers` can declare fixed ones), and requests don't use the system proxy.
- Redirects are never followed (returned as 3xx responses so credentials can never leak).
- Response body limit: 1 MiB UTF-8.

### `pheeme.connections.status(id)`
Returns `Promise<{ connected: boolean }>` for a declared OAuth connection ID. `connected` means sign-in details are saved, not that the provider still accepts them. Users connect and disconnect in Settings.

### `pheeme.secrets.status(id)` *(API 2)*
Returns `Promise<{ configured: boolean }>` for a declared keychain secret ID.

### `pheeme.mail.*` *(API 2)*

- **`pheeme.mail.getCurrentThread({ maxCharsPerMessage? })`** *(requires `"read.current"`)*
  Returns `Promise<MailThread | null>` (`null` when no conversation is open). Plain-text bodies are extracted and sanitized by Pheeme (`maxCharsPerMessage` clamped to `200..12000`).
- **`pheeme.mail.search({ query, account?, limit? })`** *(requires `"read.search"`)*
  Searches every account using Gmail search syntax, from the cache when it can and from Gmail otherwise (`limit` clamped to `1..25`, default 15).
- **`pheeme.mail.getThread({ threadId, account?, maxCharsPerMessage? })`** *(requires `"read.search"`)*
  Reads a conversation by ID.
- **`pheeme.mail.createDraft({ account?, to?, cc?, bcc?, subject?, body, replyToMessageId?, replyAll? })`** *(requires `"draft.create"`)*
  Saves a draft in Gmail Drafts (respecting the user's configured signature) and returns `{ account, draftId, messageId, threadId, signed, note }`.

### `pheeme.compose.insert(input)` *(API 2, requires `"draft.create"`)*
Answers a click on one of the mod's `"compose"` buttons: pass the click's `insertToken` and the text goes into that click's composer, once. An insert without a live token (another mod's, already used, or its composer closed) is dropped. Text goes in as escaped paragraphs while preserving any email signature and keeping Undo (`Cmd/Ctrl + Z`) intact. `replace: true` is refused (Pheeme tells the user) if the draft changed after the click, was `truncated`, or has the signature quoted into it. The call resolves once Pheeme has the text, not when it lands, so don't tell the user it was applied:

```js
pheeme.on("polish", async (ctx) => {
  // Or replace: false to insert at the cursor. The signature is kept either way.
  await pheeme.compose.insert({ text: "Polished reply text", replace: true, insertToken: ctx.insertToken });
});
```

### `pheeme.every(ms, handler)`
Schedules a repeating timer (`ms >= 1000`, up to 8 timers per mod). Returns a cleanup function. Use it to build a one-shot delay if needed (e.g. retry backoff):

```js
function pause(ms) {
  return new Promise((resolve) => {
    const stop = pheeme.every(Math.max(1000, ms), () => {
      stop();
      resolve();
    });
  });
}
```

---

## Example Mods in This Repository

| Example | API | Demonstrates |
| --- | --- | --- |
| `examples/mods/counter` | 1 | Offline state, `storage`, commands, settings, sidebar compact view |
| `examples/mods/spotify` | 1 | OAuth 2.0 PKCE (`permissions.connections`), polling with `every`, authenticated HTTPS |
| `examples/mods/ai-assistant` | 2 | Scoped mail (`read.current`, `draft.create`), keychain secrets (Gemini/OpenAI/Anthropic), local Ollama (`localNetwork`), provider failover chain, `textarea`, inline `"compose"` buttons + `pheeme.compose.insert` |

---

## Limits Reference

| Resource | Limit |
| --- | --- |
| Installed mods | 32 |
| Package size / entries / depth | 2 MiB / 128 entries / 8 directories (no symlinks) |
| JS heap / stack | 16 MiB / 512 KiB |
| Execution turn CPU budget | 250 ms (including microtasks) |
| Concurrent RPC calls / rate | 32 in flight / 120 calls per second |
| RPC message / action payload | 64 KiB outgoing / 24 KiB incoming action value |
| Storage | 64 KiB JSON across 128 keys |
| Controls per surface | 32 (`panel`, `settings`), 4 (`compact`, `compose`) |
| Text / input / textarea size | `text`: 2,000 bytes (API 1) / 16 KiB (API 2); `input`: 2,000 bytes; `textarea`: 16 KiB |
| HTTP timeout / response | 20 s (API 1) / 60 s default, up to 120 s (API 2); 1 MiB UTF-8 response |
| Timers | 8 per mod, interval ≥ 1,000 ms |
| Startup | the script's top level, and what it awaits, must finish within 35 s: start slower requests from a handler |

### Safe Mode & Debugging

- If a mod throws during startup or an unhandled rejection occurs, Pheeme stops the mod and displays the error under **Settings → Mods**.
- To launch Pheeme with all mods disabled:
  ```sh
  open -a Pheeme --args --disable-mods
  # or
  PHEEME_DISABLE_MODS=1 npm run tauri dev
  ```
- During development, `npm run tauri dev` prints Rust host logs to stderr and hot-reloads frontend changes automatically.

---

## Contributing to the Mod Runtime

If you are extending Pheeme's mod system itself:

- **Rust host (`src-tauri/src/mods/`):**
  - `schema.rs` — Manifest, permissions, block definitions, and validation rules
  - `mod.rs` — `ModService` lifecycle, install/rollback, RPC dispatch, mail context, compose insert
  - `runtime.rs` & `bootstrap.js` — QuickJS worker thread and frozen `pheeme` global
  - `network.rs` — Origin allowlist, loopback guards, DNS pinning, secret/token header attachment
  - `oauth.rs` & `secrets.rs` — OS Keychain storage for OAuth tokens and API keys
  - `mail.rs` — `MailBridge` trait and `LocalApi` adapter (snake_case → camelCase)
  - `package.rs` — Safe staging, size/depth limits, symlink rejection
  - `tests.rs` — Rust unit & QuickJS integration tests (`cargo test --manifest-path src-tauri/Cargo.toml mods`)
- **Tauri commands:** `src-tauri/src/commands/mods.rs` (registered in `src-tauri/src/lib.rs`)
- **Frontend (`src/mods/`):**
  - `api.ts`, `store.ts`, `lifecycle.ts`, `composeBridge.ts`
  - `ModControls.tsx`, `ModSurfaces.tsx`, `ModsSettings.tsx`, `mods.css`
  - `src/preview/mods.ts` — Browser preview mock handlers (keep in sync with `src/lib/ipc/commands.ts`; enforced by `npm run typecheck`)
- **SDK:** `sdk/pheeme.d.ts` and `sdk/manifest.schema.json` (validated against all examples by `scripts/example-manifests.test.mjs`)
