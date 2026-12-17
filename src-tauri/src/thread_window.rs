//! Opening a conversation in a window of its own.
//!
//! Each `(account_id, thread_id)` maps to one deterministic window label so double-clicking a
//! conversation that is already open brings its window to the front instead of opening duplicates.

use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

/// Asks the main window to do something a conversation window can't (it has no calendar):
/// the payload is the frontend's `MainWindowAction`, passed through as it is.
pub const MAIN_ACTION_EVENT: &str = "window:main_action";
/// An account was removed (its id): its conversation windows close.
pub const ACCOUNT_REMOVED_EVENT: &str = "account:removed";

/// Detached conversation windows' labels start with this (then a hex digest of the thread key).
pub const WINDOW_PREFIX: &str = "thread-";

const DEFAULT_TITLE: &str = "Pheeme";
const INITIAL_WIDTH: f64 = 860.0;
const INITIAL_HEIGHT: f64 = 720.0;
const MIN_WIDTH: f64 = 520.0;
const MIN_HEIGHT: f64 = 400.0;
const REVEAL_FALLBACK: Duration = Duration::from_secs(3);

/// Stable, valid Tauri window label for `(account_id, thread_id)`.
pub fn window_label(account_id: &str, thread_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update((account_id.len() as u64).to_le_bytes());
    hasher.update(account_id.as_bytes());
    hasher.update((thread_id.len() as u64).to_le_bytes());
    hasher.update(thread_id.as_bytes());
    let digest = hasher.finalize();
    let mut label = String::with_capacity(WINDOW_PREFIX.len() + 32);
    label.push_str(WINDOW_PREFIX);
    for byte in &digest[..16] {
        use std::fmt::Write;
        let _ = write!(&mut label, "{byte:02x}");
    }
    label
}

/// App-relative URL for the detached conversation window.
pub fn window_url(account_id: &str, thread_id: &str) -> String {
    let account = utf8_percent_encode(account_id, NON_ALPHANUMERIC);
    let thread = utf8_percent_encode(thread_id, NON_ALPHANUMERIC);
    format!("index.html?window=thread&account={account}&thread={thread}")
}

/// Window title from the conversation's subject, falling back to the app name.
pub fn window_title(title: Option<&str>) -> &str {
    title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_TITLE)
}

/// Open a standalone window for `(account_id, thread_id)`, or focus it if already open.
pub fn open_window(
    app: &AppHandle,
    account_id: &str,
    thread_id: &str,
    title: Option<&str>,
) -> tauri::Result<()> {
    let label = window_label(account_id, thread_id);
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let url = WebviewUrl::App(PathBuf::from(window_url(account_id, thread_id)));
    let builder = WebviewWindowBuilder::new(app, &label, url)
        .title(window_title(title))
        .inner_size(INITIAL_WIDTH, INITIAL_HEIGHT)
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        .decorations(true)
        .visible(false);

    // As in the main window's config: macOS and Windows hand the page browser drags, so links
    // and images dropped on a reply attach; Linux keeps Tauri's handler for file paths.
    #[cfg(not(target_os = "linux"))]
    let builder = builder.disable_drag_drop_handler();

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 24.0));

    builder.build()?;

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(REVEAL_FALLBACK).await;
        let Some(window) = app_handle.get_webview_window(&label) else {
            return;
        };
        if !window.is_visible().unwrap_or(false) {
            tracing::warn!(%label, "thread window didn't show within {REVEAL_FALLBACK:?}; showing it");
            if let Err(err) = window.show() {
                tracing::warn!(%label, %err, "couldn't show the thread window");
            }
        }
    });

    Ok(())
}

/// Bring the main window to the front and hand it `action`.
pub fn run_in_main(app: &AppHandle, action: serde_json::Value) -> tauri::Result<()> {
    crate::desktop::show_window(app);
    app.emit_to("main", MAIN_ACTION_EVENT, action)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn label_is_deterministic_valid_and_injective() {
        let first = window_label("acc-1", "thread-42");
        let again = window_label("acc-1", "thread-42");
        assert_eq!(first, again);
        assert!(first.starts_with(WINDOW_PREFIX));
        assert!(first
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-'));
        // Length-prefixing avoids boundary collisions like ("a:b", "c") vs ("a", "b:c").
        assert_ne!(window_label("a:b", "c"), window_label("a", "b:c"));
        assert_ne!(window_label("ab", "c"), window_label("a", "bc"));
    }

    #[test]
    fn url_percent_encodes_account_and_thread_ids() {
        let url = window_url("a/1?x=2", "t&3#4");
        assert_eq!(
            url,
            "index.html?window=thread&account=a%2F1%3Fx%3D2&thread=t%263%234"
        );
    }

    #[test]
    fn title_trims_or_falls_back() {
        assert_eq!(window_title(Some("  Weekly sync  ")), "Weekly sync");
        assert_eq!(window_title(Some("   ")), DEFAULT_TITLE);
        assert_eq!(window_title(None), DEFAULT_TITLE);
    }
}
