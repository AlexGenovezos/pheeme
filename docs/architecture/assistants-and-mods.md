[Architecture](README.md) › Assistants and mods

# AI assistants and mods

User guides: [MCP](../mcp.md), [mods](../mods.md), [writing a mod](../mod-development.md).

## `local_api/`

The local API for AI assistants (and later scripts): the only way in for MCP, and mods' mail (`run_for_mod`: the mod's own scopes, not the switch, logged in Activity as the mod). Enforces the Settings › MCP switch, per-client tokens (SHA-256 in `assistant_clients`) and the activity log (each call's exact arguments and what came back: a write's answer, a read's ids), and calls the services above, never SQL of its own. Tools are declared once in `requests/` (`Request` + `catalog`, one file per domain: `mail`, `calendar`, `tasks`; `Request::domain` routes each tool, exhaustively)

## `mcp/`

The MCP server over `local_api`: Streamable HTTP on `127.0.0.1:43830/mcp` (hyper, plain JSON, no SSE), bearer token, Host/Origin checked against loopback. Runs only while assistants are allowed

## `mods/`

Mods: user-installed JavaScript extensions (manifest + script, packages up to 2 MB) that run sandboxed in a QuickJS worker (`runtime.rs`) and show panels, settings and compact views as data blocks (`schema.rs`). `mod.rs` is the service the commands call: install from a staged folder (`package.rs`), enable, remove, actions, and OAuth connections (`oauth.rs`, loopback redirect, tokens in the keychain) with its own network allowlist (`network.rs`); its state sits behind one `std` Mutex, taken through `lock::lock`. `usage.rs` counts what each mod costs since launch (script time and slowest turn, wake-ups, host calls, HTTP, stops; slow turns and host calls logged), and `ModService::report` puts it in Send diagnostics' `summary.json` (`mods`) and the report email
