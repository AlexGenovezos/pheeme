//! macOS app menu: the platform default plus "Check for Updates…" under "About Pheeme", "Settings…"
//! in a group of its own below them, a Quit that goes through `AppHandle::exit`, and items for the
//! Help menu, which the default leaves empty.

use tauri::menu::{Menu, MenuEvent, MenuItem, MenuItemKind, PredefinedMenuItem, HELP_SUBMENU_ID};
use tauri::{AppHandle, Emitter, Runtime};
use tracing::warn;

use crate::{commands, thread_window};

/// Menu item id, and the event the frontend listens for to run a manual update check.
pub const CHECK_FOR_UPDATES: &str = "check-for-updates";

/// Menu item id of the app menu's Settings.
pub const SETTINGS: &str = "settings";

/// Menu item id of the app menu's Quit.
pub const QUIT: &str = "quit";

/// Menu item ids of the Help menu.
const SETUP_GUIDE: &str = "help-setup-guide";
const RELEASE_NOTES: &str = "help-release-notes";
const REPORT_PROBLEM: &str = "help-report-problem";

/// The setup guide on the web, as `guideUrl` in `src/onboarding/steps.ts`.
const SETUP_GUIDE_URL: &str =
    "https://github.com/AlexGenovezos/pheeme/blob/main/docs/google-cloud-setup.md";
const RELEASE_NOTES_URL: &str = "https://github.com/AlexGenovezos/pheeme/releases";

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
    fill_help(app, &menu)?;
    Ok(menu)
}

fn fill_help<R: Runtime>(app: &AppHandle<R>, menu: &Menu<R>) -> tauri::Result<()> {
    let help = menu.get(HELP_SUBMENU_ID);
    let Some(help) = help.as_ref().and_then(|item| item.as_submenu()) else {
        warn!("default menu has no Help submenu; skipping its items");
        return Ok(());
    };
    let item = |id, text| MenuItem::with_id(app, id, text, true, None::<&str>);
    help.append_items(&[
        &item(SETUP_GUIDE, "Google Cloud Setup Guide")?,
        &item(RELEASE_NOTES, "Release Notes")?,
        &PredefinedMenuItem::separator(app)?,
        &item(REPORT_PROBLEM, "Report a Problem…")?,
    ])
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
        open_settings(app, serde_json::json!({ "kind": "open-settings" }));
        return;
    }
    if event.id() == REPORT_PROBLEM {
        // Settings › About holds Send diagnostics.
        open_settings(
            app,
            serde_json::json!({ "kind": "open-settings", "page": "about" }),
        );
        return;
    }
    if event.id() == SETUP_GUIDE {
        open_link(SETUP_GUIDE_URL);
        return;
    }
    if event.id() == RELEASE_NOTES {
        open_link(RELEASE_NOTES_URL);
        return;
    }
    if event.id() == CHECK_FOR_UPDATES {
        if let Err(err) = app.emit(CHECK_FOR_UPDATES, ()) {
            warn!("failed to request an update check: {err}");
        }
    }
}

fn open_settings(app: &AppHandle, action: serde_json::Value) {
    if let Err(err) = thread_window::run_in_main(app, action) {
        warn!("failed to open Settings: {err}");
    }
}

fn open_link(url: &str) {
    if let Err(err) = commands::open_external(url.into()) {
        warn!("failed to open a Help link: {}", err.message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn help_links_may_open() {
        for url in [SETUP_GUIDE_URL, RELEASE_NOTES_URL] {
            assert!(commands::is_allowed_external_url(url), "{url}");
        }
    }
}
