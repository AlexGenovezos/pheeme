//! macOS app menu: the platform default plus "Check for Updates…" under "About Pheeme", "Settings…"
//! in a group of its own below them, and a Quit that goes through `AppHandle::exit`.

use tauri::menu::{Menu, MenuEvent, MenuItem, MenuItemKind, PredefinedMenuItem};
use tauri::{AppHandle, Emitter, Runtime};
use tracing::warn;

use crate::thread_window;

/// Menu item id, and the event the frontend listens for to run a manual update check.
pub const CHECK_FOR_UPDATES: &str = "check-for-updates";

/// Menu item id of the app menu's Settings.
pub const SETTINGS: &str = "settings";

/// Menu item id of the app menu's Quit.
pub const QUIT: &str = "quit";

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    let check = MenuItem::with_id(
        app,
        CHECK_FOR_UPDATES,
        "Check for Updates…",
        true,
        None::<&str>,
    )?;
    // The window handles Cmd+, itself; from the menu it also works while no window is open.
    let settings = MenuItem::with_id(app, SETTINGS, "Settings…", true, Some("CmdOrCtrl+,"))?;
    // On macOS the first default submenu is the app menu, opening with "About Pheeme" and a separator.
    match menu.items()?.first().and_then(|item| item.as_submenu()) {
        Some(app_submenu) => {
            app_submenu.insert(&check, 1)?;
            app_submenu.insert_items(&[&settings, &PredefinedMenuItem::separator(app)?], 3)?;
        }
        None => warn!("default menu has no app submenu; skipping Check for Updates and Settings"),
    }
    if cfg!(target_os = "macos") {
        replace_quit(app, &menu)?;
    }
    Ok(menu)
}

/// The default app menu's Quit is predefined (`terminate:`), which ends the process without
/// raising `RunEvent::ExitRequested`, so Cmd+Q would skip the save-drafts-before-exit hook.
/// A custom item calling `AppHandle::exit` raises it. The default puts Quit last in the app menu.
fn replace_quit<R: Runtime>(app: &AppHandle<R>, menu: &Menu<R>) -> tauri::Result<()> {
    let Some(app_submenu) = menu
        .items()?
        .into_iter()
        .next()
        .and_then(|item| item.as_submenu().cloned())
    else {
        warn!("default menu has no app submenu; leaving its Quit as is");
        return Ok(());
    };
    match app_submenu.items()?.pop() {
        Some(last @ MenuItemKind::Predefined(_)) => app_submenu.remove(&last)?,
        _ => {
            warn!("the app menu doesn't end with Quit; leaving it as is");
            return Ok(());
        }
    }
    let quit = MenuItem::with_id(app, QUIT, "Quit Pheeme", true, Some("CmdOrCtrl+Q"))?;
    app_submenu.append(&quit)
}

pub fn on_event(app: &AppHandle, event: MenuEvent) {
    if event.id() == QUIT {
        app.exit(0);
        return;
    }
    if event.id() == SETTINGS {
        // No page named: Settings opens where it was left, as with the shortcut.
        let action = serde_json::json!({ "kind": "open-settings" });
        if let Err(err) = thread_window::run_in_main(app, action) {
            warn!("failed to open Settings: {err}");
        }
        return;
    }
    if event.id() == CHECK_FOR_UPDATES {
        if let Err(err) = app.emit(CHECK_FOR_UPDATES, ()) {
            warn!("failed to request an update check: {err}");
        }
    }
}
