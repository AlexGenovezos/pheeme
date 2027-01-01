use crate::{
    commands::CommandError,
    mods::{mail::CurrentThread, ModService, Prepared, Snapshot},
};
use serde_json::Value;
use std::{path::Path, sync::Arc};
use tauri::State;

fn error(message: String) -> CommandError {
    CommandError {
        code: "mod_error".into(),
        message,
    }
}

/// Runs `f` on the blocking pool: it touches the file system or the OS keychain, which would
/// otherwise hold up one of the async runtime's few worker threads.
async fn blocking<T: Send + 'static>(
    service: &Arc<ModService>,
    failed: &str,
    f: impl FnOnce(&ModService) -> Result<T, String> + Send + 'static,
) -> Result<T, CommandError> {
    let service = service.clone();
    tokio::task::spawn_blocking(move || f(&service))
        .await
        .map_err(|_| error(failed.into()))?
        .map_err(error)
}

#[tauri::command]
pub async fn list_mods(service: State<'_, Arc<ModService>>) -> Result<Snapshot, CommandError> {
    Ok(service.snapshot())
}

#[tauri::command]
pub async fn prepare_mod_install(
    service: State<'_, Arc<ModService>>,
    path: String,
) -> Result<Prepared, CommandError> {
    blocking(&service, "Could not inspect mod folder", move |s| {
        s.prepare(Path::new(&path))
    })
    .await
}

#[tauri::command]
pub async fn discard_mod_install(
    service: State<'_, Arc<ModService>>,
    ticket: String,
) -> Result<(), CommandError> {
    blocking(&service, "Could not discard the mod", move |s| {
        s.discard(&ticket)
    })
    .await
}

#[tauri::command]
pub async fn install_mod(
    service: State<'_, Arc<ModService>>,
    ticket: String,
) -> Result<(), CommandError> {
    service.install(&ticket).await.map_err(error)
}

#[tauri::command]
pub async fn set_mod_enabled(
    service: State<'_, Arc<ModService>>,
    id: String,
    enabled: bool,
) -> Result<(), CommandError> {
    service.enable(&id, enabled).await.map_err(error)
}

#[tauri::command]
pub async fn remove_mod(
    service: State<'_, Arc<ModService>>,
    id: String,
    keep_preferences: bool,
) -> Result<(), CommandError> {
    service.remove(&id, keep_preferences).await.map_err(error)
}

#[tauri::command]
pub async fn mod_action(
    service: State<'_, Arc<ModService>>,
    id: String,
    action: String,
    value: Value,
) -> Result<(), CommandError> {
    service.action(&id, &action, value).map_err(error)
}

#[tauri::command]
pub async fn mod_connection_status(
    service: State<'_, Arc<ModService>>,
    id: String,
    connection: String,
) -> Result<bool, CommandError> {
    blocking(&service, "Could not check the connection", move |s| {
        s.connection_status(&id, &connection)
    })
    .await
}

#[tauri::command]
pub async fn connect_mod(
    service: State<'_, Arc<ModService>>,
    id: String,
    connection: String,
    client_id: String,
) -> Result<(), CommandError> {
    service
        .connect(&id, &connection, &client_id)
        .await
        .map_err(error)
}

#[tauri::command]
pub async fn disconnect_mod(
    service: State<'_, Arc<ModService>>,
    id: String,
    connection: String,
) -> Result<(), CommandError> {
    service.disconnect(&id, &connection).await.map_err(error)
}

#[tauri::command]
pub async fn mod_secret_status(
    service: State<'_, Arc<ModService>>,
    id: String,
    secret: String,
) -> Result<bool, CommandError> {
    blocking(&service, "Could not check the API key", move |service| {
        service.secret_status(&id, &secret)
    })
    .await
}

#[tauri::command]
pub async fn set_mod_secret(
    service: State<'_, Arc<ModService>>,
    id: String,
    secret: String,
    value: String,
) -> Result<(), CommandError> {
    service
        .set_secret(&id, &secret, &value)
        .await
        .map_err(error)
}

#[tauri::command]
pub async fn clear_mod_secret(
    service: State<'_, Arc<ModService>>,
    id: String,
    secret: String,
) -> Result<(), CommandError> {
    service.clear_secret(&id, &secret).await.map_err(error)
}

#[tauri::command]
pub async fn set_mod_mail_context(
    service: State<'_, Arc<ModService>>,
    account_id: Option<String>,
    thread_id: Option<String>,
) -> Result<(), CommandError> {
    let current = match (account_id, thread_id) {
        (Some(account_id), Some(thread_id))
            if !account_id.trim().is_empty() && !thread_id.trim().is_empty() =>
        {
            Some(CurrentThread {
                account_id,
                thread_id,
            })
        }
        _ => None,
    };
    service.set_mail_context(current);
    Ok(())
}
