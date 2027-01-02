# Mods

Pheeme mods add personal features without rebuilding or forking the app. API 1
supports commands, keyboard shortcuts, settings, a panel, compact sidebar
controls, saved preferences, external HTTP requests, and OAuth connections.
API 2 adds scoped mail access, keychain-backed API keys, scoped local loopback
services (such as Ollama), multiline `textarea` controls, inline Compose/Reply
actions, and longer HTTP request timeouts (up to 120 seconds). API 1 mods
continue to run unchanged.

For the full manifest schema, runtime JavaScript API reference, and developer
walkthrough, see the **[Mod Developer Guide](mod-development.md)**.

## Install and use

Open **Settings → Mods → Install from folder**, select a built mod folder, review
its identity and requested access, and choose **Install and enable**. The folder
must contain `manifest.json` and its bundled JavaScript entry point. Pheeme
copies the package into its app-data directory; you can move the original folder
after installation. App upgrades preserve installed mods, preferences, and
connections.

Enabled mods appear near the bottom of the sidebar. Click the mod name to open
its panel. Its commands appear in the command palette and **Keyboard shortcuts**;
its settings appear under **Mods** in the settings sidebar. Conflicting default
shortcuts are left unassigned, so existing commands retain their bindings.

**Reload** restarts the installed copy. To apply edited source, click **Update
from folder** on the mod card (or choose **Install from folder** again) and
approve the update. Updates with the same ID replace that mod; only install
replacements from an author you trust. Review requested access on every update.
A startup failure restores the previous package where available; this is not a
rollback of changes the mod already made to preferences or an external service.
A changed connection or API key declaration clears its saved credentials.

Disable stops execution, removes controls and commands, and cancels pending
requests and login flows. Preferences and connections remain. Requests already
accepted by an external service may still take effect. Remove deletes saved
connections and lets you keep or delete ordinary preferences.

If a mod prevents normal use, quit and launch with `--disable-mods` or
`PHEEME_DISABLE_MODS=1`. On macOS:

```sh
open -a Pheeme --args --disable-mods
```

The app must be fully quit first. This launch runs no mod code and lets you
disable or remove mods in Settings. Restart normally when finished.

## Examples

Install `examples/mods/counter` to try a complete offline mod. Increment the
counter from its panel, sidebar, or palette command. Rename it and toggle the
sidebar count in its settings. The count and preferences survive reloads and
restarts.

`examples/mods/spotify` demonstrates an external integration: current track and
a **Save track** action. In the Spotify developer dashboard, create a public
client supporting authorization code with PKCE, register
`http://127.0.0.1:43821/callback` as a redirect URI, and satisfy Spotify's current
developer-account and user-access requirements. Install the mod, open its
settings, enter the public client ID, and choose **Connect**. Login opens in your
system browser. A desktop mod must not embed a client secret.

The sample uses `user-read-currently-playing` and `user-library-modify`. Provider
policies and endpoint availability can change; the sample is not a promise of
Spotify API access for every account. Protocol behavior is tested with fixtures
and a fake provider; live Spotify login requires your own registered client and
account. See [Spotify's PKCE guide](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow)
and [redirect rules](https://developer.spotify.com/documentation/web-api/concepts/redirect_uri).

Disconnect removes tokens locally. To revoke the provider's grant too, use the
provider's account settings. Disabling a mod preserves its connection.

`examples/mods/ai-assistant` demonstrates API 2: scoped mail access
(`read.current`, `draft.create`), keychain-backed API keys for Google Gemini,
OpenAI, or Anthropic, and multiline `textarea` controls. Install the mod, open
its settings, save a Gemini, OpenAI, or Anthropic API key, open any
conversation, and use the panel or command palette to summarize the thread or
draft and save a reply to Drafts.

## Write a mod

Start with a copy of `examples/mods/counter`. The
[Mod Developer Guide](mod-development.md) has a quickstart, every manifest field
and permission, the controls and the JavaScript API.

## Limits and compatibility

Each mod runs in an independent embedded QuickJS runtime. It has no browser DOM,
Node APIs, Tauri bridge, filesystem, process execution, or direct networking.
Host calls are checked against the active session and approved manifest.

- Up to 32 installed mods; packages up to 2 MiB, 128 entries, and 8 directory
  levels. Symlinks, escaping paths, and special files are rejected.
- 16 MiB JavaScript heap, a 512 KiB JavaScript stack, and 250 ms per execution
  turn, including its promise microtasks. A CPU loop is interrupted.
- 32 outstanding API calls, 120 calls per second, and 64 KiB per API message.
- 32 commands, 32 controls per settings/panel surface, and 4 compact controls.
- 64 KiB of stored JSON across at most 128 keys.
- Up to 8 timers, running at most once per second each. A timer returns a cleanup
  function. Suspend/resume does not replay missed timer ticks.
- Network requests time out after 20 seconds in API 1 (60 seconds by default,
  configurable up to 120 seconds, in API 2) and responses are limited to 1 MiB.
  Login has a three-minute timeout and uses one local callback port at a time.

Pheeme keeps count of what each mod costs while it runs: how long its script ran
(and its slowest turn), how often it woke, its host calls and their time, its
network requests, and how often it was stopped. The counts stay in memory, start
over at each launch, and are sent only with Send diagnostics (`mods` in
`summary.json`, plus a line per mod in the report email). A turn over 100 ms
logs `mod script slow` (at most once a minute per mod), and a host call over
50 ms logs `mod host call slow`.

Package versions are independent of `apiVersion`. Pheeme supports API 1 and API 2.
API 1 gets compatible additions; breaking contracts require a new API version. Unsupported versions
are rejected on installation and never executed on startup. App internals,
database tables, store shapes, and DOM selectors are outside the mod contract.

Mods run while Pheeme is running. There is no marketplace, automatic mod update,
native-code loading, direct email sending, or execution after quitting the app.
