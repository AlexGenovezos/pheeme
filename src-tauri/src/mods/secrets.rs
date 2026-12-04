use super::schema::{ensure, valid_header_value};
use crate::secrets::Keychain;

fn key(mod_id: &str, secret_id: &str) -> String {
    format!("mod-secret:{mod_id}:{secret_id}")
}

pub fn read(store: &dyn Keychain, mod_id: &str, secret_id: &str) -> Result<Option<String>, String> {
    store
        .read(&key(mod_id, secret_id))
        .map_err(|_| "Could not read mod API key from the system keychain".into())
}

pub fn save(
    store: &dyn Keychain,
    mod_id: &str,
    secret_id: &str,
    value: &str,
) -> Result<(), String> {
    let trimmed = value.trim();
    ensure(
        !trimmed.is_empty() && valid_header_value(trimmed, 2000),
        "Enter a valid API key",
    )?;
    store
        .write(&key(mod_id, secret_id), trimmed)
        .map_err(|_| "Could not store mod API key in the system keychain".into())
}

pub fn clear(store: &dyn Keychain, mod_id: &str, secret_id: &str) -> Result<(), String> {
    store
        .delete(&key(mod_id, secret_id))
        .map_err(|_| "Could not delete mod API key from the system keychain".into())
}
