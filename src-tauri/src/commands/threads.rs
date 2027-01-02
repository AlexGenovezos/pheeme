//! Thread commands: thin adapters over [`crate::mail::MailService`].

use super::CommandError;
use crate::diagnostics::ReadTimer;
use crate::mail::{ThreadCursorDto, ThreadDetailDto, ThreadPageDto};
use crate::{thread_window, AppState};
use tauri::{AppHandle, State};

// Keep the IPC arguments flat, matching the other thread commands.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn list_threads(
    state: State<'_, AppState>,
    account_ids: Vec<String>,
    label_id: String,
    also_label_id: Option<String>,
    before: Option<ThreadCursorDto>,
    limit: Option<i64>,
    unread_only: Option<bool>,
    keep_read: Option<Vec<(String, String)>>,
) -> Result<ThreadPageDto, CommandError> {
    let timer = ReadTimer::start(&state.db);
    let paged = before.is_some();
    let unread_only = unread_only.unwrap_or(false);
    let result = state
        .mail
        .list_threads(
            &account_ids,
            &label_id,
            also_label_id.as_deref(),
            before,
            limit,
            unread_only.then_some(keep_read.as_deref().unwrap_or_default()),
        )
        .await;
    if let Some((elapsed_ms, pool)) = timer.slow() {
        tracing::info!(
            elapsed_ms,
            label = %label_id,
            also_label = ?also_label_id,
            accounts = account_ids.len(),
            unread_only,
            keep_read = keep_read.as_ref().map_or(0, Vec::len),
            ?limit,
            paged,
            rows = result.as_ref().map_or(0, |p| p.threads.len()),
            %pool,
            "slow thread list"
        );
    }
    Ok(result?)
}

/// `opened`: the reader opened the thread. `preload`: a speculative read, on bulk quota.
#[tauri::command]
pub async fn get_thread(
    state: State<'_, AppState>,
    account_id: String,
    thread_id: String,
    opened: Option<bool>,
    preload: Option<bool>,
) -> Result<ThreadDetailDto, CommandError> {
    Ok(if preload.unwrap_or(false) && !opened.unwrap_or(false) {
        state.mail.preload_thread(&account_id, &thread_id).await?
    } else {
        state
            .mail
            .get_thread(&account_id, &thread_id, opened.unwrap_or(false))
            .await?
    })
}

#[tauri::command]
pub async fn modify_threads(
    state: State<'_, AppState>,
    account_id: String,
    thread_ids: Vec<String>,
    add: Vec<String>,
    remove: Vec<String>,
) -> Result<(), CommandError> {
    Ok(state
        .mail
        .modify_threads(&account_id, &thread_ids, &add, &remove)
        .await?)
}

/// Mark every unread conversation in one inbox tab of an account read (`category` is the
/// tab's `CATEGORY_*` id; `CATEGORY_PERSONAL` is Primary).
#[tauri::command]
pub async fn mark_inbox_tab_read(
    state: State<'_, AppState>,
    account_id: String,
    category: String,
) -> Result<(), CommandError> {
    Ok(state
        .mail
        .mark_inbox_tab_read(&account_id, &category)
        .await?)
}

/// Mark every unread match of a search read in each of the accounts searched, including mail
/// not downloaded yet.
#[tauri::command]
pub async fn mark_search_read(
    state: State<'_, AppState>,
    account_ids: Vec<String>,
    query: String,
) -> Result<(), CommandError> {
    Ok(state.mail.mark_search_read(&account_ids, &query).await?)
}

#[tauri::command]
pub async fn trash_threads(
    state: State<'_, AppState>,
    account_id: String,
    thread_ids: Vec<String>,
) -> Result<(), CommandError> {
    Ok(state.mail.trash_threads(&account_id, &thread_ids).await?)
}

/// The inbox tabs (Social, Promotions, Updates, Forums) this account hides.
#[tauri::command]
pub async fn inbox_tabs(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Vec<String>, CommandError> {
    Ok(state.mail.inbox_tabs(&account_id).await?)
}

/// Hide these inbox tabs; their mail shows under Primary. Returns what's now hidden.
#[tauri::command]
pub async fn set_inbox_tabs(
    state: State<'_, AppState>,
    account_id: String,
    hidden: Vec<String>,
) -> Result<Vec<String>, CommandError> {
    Ok(state.mail.set_inbox_tabs(&account_id, &hidden).await?)
}

/// Open a conversation in a standalone window (or focus its existing window).
/// Async: a synchronous command that builds a window can deadlock WebView2.
#[tauri::command]
pub async fn open_thread_window(
    app: AppHandle,
    account_id: String,
    thread_id: String,
    title: Option<String>,
) -> Result<(), CommandError> {
    thread_window::open_window(&app, &account_id, &thread_id, title.as_deref()).map_err(|error| {
        tracing::warn!(%error, "couldn't open the conversation window");
        CommandError {
            code: "internal".into(),
            message: "Pheeme couldn't open the conversation window.".into(),
        }
    })
}

/// From a conversation window: bring the main window forward and have it run `action` there
/// (opening Calendar, an event, a new event).
#[tauri::command]
pub fn run_in_main_window(app: AppHandle, action: serde_json::Value) -> Result<(), CommandError> {
    thread_window::run_in_main(&app, action).map_err(|error| {
        tracing::warn!(%error, "couldn't reach the main window");
        CommandError {
            code: "internal".into(),
            message: "Pheeme couldn't reach its main window.".into(),
        }
    })
}
