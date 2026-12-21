//! A Gmail draft keeps its id across saves even though its message id changes.
//! Each open editor or queued send holds one claim until it finishes or its webview goes away.
use std::collections::HashMap;
use std::sync::Mutex;

use crate::commands::CommandError;

#[derive(Default)]
pub struct DraftOwners(Mutex<HashMap<(String, String), Owner>>);

#[derive(PartialEq, Eq)]
struct Owner {
    window: String,
    token: String,
}

impl DraftOwners {
    fn update(
        &self,
        key: (String, String),
        owner: Owner,
        release: bool,
    ) -> Result<(), CommandError> {
        let mut owners = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if release {
            // A late close must never evict a newer editor.
            if owners.get(&key) == Some(&owner) {
                owners.remove(&key);
            }
        } else if owners.get(&key).is_some_and(|current| current != &owner) {
            return Err(CommandError {
                code: "draft_busy".into(),
                message:
                    "This draft is already open or being sent. Finish it in its original window."
                        .into(),
            });
        } else {
            owners.insert(key, owner);
        }
        Ok(())
    }

    pub fn clear_window(&self, label: &str) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, owner| owner.window != label);
    }
}

#[tauri::command]
pub fn set_draft_owner(
    window: tauri::Window,
    owners: tauri::State<'_, DraftOwners>,
    account_id: String,
    draft_id: String,
    token: String,
    release: bool,
) -> Result<(), CommandError> {
    owners.update(
        (account_id, draft_id),
        Owner {
            window: window.label().into(),
            token,
        },
        release,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusive_until_release_or_window_teardown() {
        let owners = DraftOwners::default();
        let claim = |account: &str, window: &str, token: &str, release| {
            owners.update(
                (account.into(), "d".into()),
                Owner {
                    window: window.into(),
                    token: token.into(),
                },
                release,
            )
        };
        claim("a", "main", "1", false).unwrap();
        claim("b", "thread", "2", false).unwrap();
        assert_eq!(
            claim("a", "thread", "2", false).unwrap_err().code,
            "draft_busy"
        );
        claim("a", "main", "1", true).unwrap();
        claim("a", "thread", "2", false).unwrap();
        claim("a", "main", "1", true).unwrap();
        assert!(claim("a", "main", "3", false).is_err());
        owners.clear_window("thread");
        claim("a", "main", "3", false).unwrap();
        claim("b", "main", "4", false).unwrap();
    }
}
