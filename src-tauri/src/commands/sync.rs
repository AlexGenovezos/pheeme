//! Sync state the window asks for.

use crate::AppState;
use tauri::State;

/// Whether Google answered the last time it was asked (`network:status` reports changes).
#[tauri::command]
pub fn network_online(state: State<'_, AppState>) -> bool {
    state.sync.online()
}

#[tauri::command]
pub async fn get_sync_progress(
    state: State<'_, AppState>,
) -> Result<Vec<crate::db::sync_state::SyncProgress>, super::CommandError> {
    crate::db::sync_state::progress(&state.db)
        .await
        .map_err(|error| super::CommandError {
            code: "internal".into(),
            message: format!("Couldn't read mail sync progress: {error}"),
        })
}
