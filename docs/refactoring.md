# Refactoring register

No open items (last reviewed on 2026-12-22). Finished refactors are in git history.

The current service boundaries are useful: mail actions share one frontend entry
point, commands delegate to Rust services, and sync shares message conversion and
thread recomputation. Small extractions around repeated behavior are the useful maintenance work here.
A broad rewrite is not warranted by this audit.

## Deliberate repetition to preserve

- [db/threads.rs](../src-tauri/src/db/threads.rs) has distinct first/cursor-page and
  single/multiple-account SQL queries to preserve index seeks and avoid sorting.
  Do not replace them with one optional-filter query just to reduce repeated SQL.
  Any future consolidation must preserve SQLx compile-time checking, query-plan
  assertions, and pagination/count parity tests.
- Rust DTOs and TypeScript IPC interfaces describe opposite sides of a process
  boundary. The [IPC parity test](../src/lib/ipc/parity.test.ts) checks command and
  sync event names across that boundary. Thin command adapters and the
  `MailApi` trait implementations are useful boundaries, not duplicate services.
- Browser-preview handlers and Rust's fake Gmail intentionally provide independent
  backends. Keep their observable contracts aligned; do not share production
  mutation internals with a fake just to remove repetition.
- Incoming-email sanitization and outgoing-quote sanitization have different URL
  and content policies. A common sanitizer would need to preserve those differences.
- File length alone is not a reason to split a production service: split one when it holds
  separate jobs. Long inline test modules go in a `tests.rs` beside the file.

## Keeping this current

Before adding a helper, search the relevant domain and shared modules for existing
behavior, including differently named implementations. Extract when callers share
the same rules and should change together; keep domain differences explicit.

Revisit this register when adding a workflow or domain and when a fix has to be
copied to multiple places. Add a concrete pair of call sites, the maintenance risk,
and completion criteria for new items. Remove an item in its implementing PR;
keep unrelated cleanup in separate PRs, as the contribution guide requires.
