//! Desktop integration. Sync produces arrivals; this layer handles OS presentation and navigation.
mod icon;
mod platform;
mod schedule;

use crate::calendar::reminders::{Alert, EventTarget, ReminderAlerts, ReminderService};
use crate::db::{self, desktop::AccountDesktop};
use crate::lock::lock;
use crate::sync::SyncEvent;
use crate::AppState;
use chrono::Local;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Notify;

pub use schedule::{NotifySchedule, ScheduleMode};

const TRAY: &str = "pheeme-mail";

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ThreadTarget {
    pub account_id: String,
    pub thread_id: String,
}

/// What clicking a new-mail notification opens: its conversation, at the message it showed. The
/// conversation alone ([`MailTarget::thread`]) is the notification's identity, so a newer message
/// replaces it and reading the conversation takes it away.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MailTarget {
    pub account_id: String,
    pub thread_id: String,
    /// `None` in a notification shown by v0.33 or older (macOS keeps them).
    #[serde(default)]
    pub message_id: Option<String>,
}

impl MailTarget {
    pub fn thread(&self) -> ThreadTarget {
        ThreadTarget {
            account_id: self.account_id.clone(),
            thread_id: self.thread_id.clone(),
        }
    }
}

/// What clicking a notification opens: a conversation, or an event (a reminder).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum NotifyTarget {
    Thread(MailTarget),
    Event(EventTarget),
}

pub struct Desktop {
    refresh: Notify,
    /// Set by [`repaint`]: the next refresh redraws the tray and badge even when the count
    /// hasn't changed.
    repaint: AtomicBool,
    pending: Mutex<Option<NotifyTarget>>,
    pub can_hide: AtomicBool,
    reminders: Arc<ReminderService>,
    /// Conversations whose new-mail notification may still be showing. Each is taken away once
    /// the conversation is no longer unread in the Inbox (see [`dismiss_finished`]).
    open: Mutex<HashSet<ThreadTarget>>,
    /// Held while mail notifications are shown or dismissed, so a dismissal decided on older mail
    /// can't take away a newer notification.
    alerts: tokio::sync::Mutex<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    pub accounts: Vec<AccountDesktop>,
    pub permission: String,
    /// Closing the window keeps Pheeme running in the tray.
    pub tray_available: bool,
    /// The user wants the menu bar / notification area icon.
    pub tray_enabled: bool,
    /// When alerts may appear, for every account.
    pub schedule: NotifySchedule,
    /// Event reminders pop up as notifications.
    pub calendar_reminders: bool,
}

#[cfg(target_os = "linux")]
pub async fn has_tray_host(app: &AppHandle) -> bool {
    app.tray_by_id(TRAY).is_some() && platform::tray_available().await
}

pub fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn activate(app: &AppHandle, target: NotifyTarget) {
    if let Some(desktop) = app.try_state::<Arc<Desktop>>() {
        *lock(&desktop.pending) = Some(target);
        // The target stays queued until the mounted frontend claims it, including early startup.
        let _ = app.emit("desktop:open-thread", ());
    }
    show_window(app);
}

/// A reminder's Join button: opens the call in the default browser (web links only).
pub fn join_call(url: &str) {
    let Some(url) = crate::calendar::meeting::joinable(url) else {
        tracing::warn!("notification join link is not a web link");
        return;
    };
    if let Err(error) = open::that_detached(url.as_str()) {
        tracing::warn!(%error, "Could not open a video call from a notification");
    }
}

pub fn take_target(app: &AppHandle) -> Option<NotifyTarget> {
    lock(&app.state::<Arc<Desktop>>().pending).take()
}

pub fn refresh(app: &AppHandle) {
    if let Some(desktop) = app.try_state::<Arc<Desktop>>() {
        desktop.refresh.notify_one();
    }
}

/// Like [`refresh`], but redraws the tray and badge even if the unread count is the same:
/// for a new tray icon, or a badge the system dropped.
pub fn repaint(app: &AppHandle) {
    if let Some(desktop) = app.try_state::<Arc<Desktop>>() {
        desktop.repaint.store(true, Ordering::Relaxed);
        desktop.refresh.notify_one();
    }
}

/// Whether the tray and badge need drawing: the count they show (`None` before the first
/// draw or after a failed one) differs, or a redraw was asked for.
fn needs_draw(shown: Option<i64>, unread: i64, repaint: bool) -> bool {
    repaint || shown != Some(unread)
}

pub fn sync_event(app: &AppHandle, event: &SyncEvent) {
    if matches!(
        event,
        SyncEvent::CalendarUpdated { .. } | SyncEvent::CalendarAccess { .. }
    ) {
        if let Some(desktop) = app.try_state::<Arc<Desktop>>() {
            desktop.reminders.replan();
        }
    }
    if matches!(
        event,
        SyncEvent::MessagesUpdated { .. }
            | SyncEvent::LabelsUpdated { .. }
            | SyncEvent::Completed { .. }
    ) {
        refresh(app);
    }
    if let SyncEvent::MessagesUpdated {
        account_id,
        added,
        removed,
        modified,
    } = event
    {
        let changed = added.iter().chain(removed).chain(modified);
        dismiss_finished(app, account_id, changed);
    }
    if let SyncEvent::NewMail {
        account_id,
        messages,
    } = event
    {
        let app = app.clone();
        let account_id = account_id.clone();
        let messages = messages.clone();
        tauri::async_runtime::spawn(crate::shutdown::until(async move {
            let state = app.state::<AppState>();
            let schedule = match db::settings::notify_schedule(&state.db).await {
                Ok(schedule) => schedule,
                // The user may have chosen Off, and the mail is in the inbox either way.
                Err(error) => {
                    tracing::warn!(%error, "new mail not alerted: couldn't read the notification schedule");
                    return;
                }
            };
            match db::desktop::accounts(&state.db).await {
                Ok(accounts)
                    if accounts
                        .iter()
                        .any(|a| a.account_id == account_id && a.enabled) =>
                {
                    // Dropped, not saved for later.
                    if !schedule.allows(Local::now().naive_local()) {
                        tracing::info!(
                            %account_id,
                            alerts = messages.len(),
                            "new mail not alerted: outside the notification schedule"
                        );
                        return;
                    }
                    // One notification per conversation per sync, including replies to existing threads.
                    let by_thread: BTreeMap<_, _> = messages
                        .into_iter()
                        .map(|m| (m.thread_id.clone(), m))
                        .collect();
                    let (mut shown, mut failed) = (0usize, 0usize);
                    let desktop = app.state::<Arc<Desktop>>().inner().clone();
                    let gate = desktop.alerts.lock().await;
                    let mut delivered = Vec::new();
                    for (thread_id, mail) in by_thread {
                        let target = NotifyTarget::Thread(MailTarget {
                            account_id: account_id.clone(),
                            thread_id,
                            message_id: Some(mail.message_id.clone()),
                        });
                        let body = format!(
                            "{}\n{}",
                            clean_text(&mail.subject, 160),
                            clean_text(&mail.snippet, 240)
                        );
                        if platform::show(
                            &app,
                            target.clone(),
                            clean_text(&mail.sender, 120),
                            body,
                            None,
                        )
                        .await
                        {
                            if let NotifyTarget::Thread(mail) = target {
                                let thread = mail.thread();
                                lock(&desktop.open).insert(thread.clone());
                                delivered.push(thread);
                            }
                            shown += 1;
                        } else {
                            failed += 1;
                        }
                    }
                    drop(gate);
                    // Mail read while its notification was on the way.
                    dismiss_checked(&app, delivered).await;
                    // Counts only: never the sender, subject or snippet.
                    tracing::info!(%account_id, alerts = shown + failed, shown, failed, "desktop alerts delivered");
                }
                Ok(_) => tracing::info!(
                    %account_id,
                    alerts = messages.len(),
                    "new mail not alerted: notifications are off for this account"
                ),
                Err(error) => tracing::warn!(%error, "Could not read notification preferences"),
            }
        }));
    }
}

/// Take away the notifications of the conversations in `changed` that are no longer unread in
/// the Inbox: read, archived, trashed or deleted, here or on another device.
fn dismiss_finished<'a>(
    app: &AppHandle,
    account_id: &str,
    changed: impl Iterator<Item = &'a String>,
) {
    let Some(desktop) = app.try_state::<Arc<Desktop>>() else {
        return;
    };
    let candidates: Vec<ThreadTarget> = {
        let open = lock(&desktop.open);
        if open.is_empty() {
            return;
        }
        changed
            .map(|thread_id| ThreadTarget {
                account_id: account_id.to_owned(),
                thread_id: thread_id.clone(),
            })
            .filter(|t| open.contains(t))
            .collect()
    };
    if candidates.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(crate::shutdown::until(async move {
        dismiss_checked(&app, candidates).await;
    }));
}

/// Of `candidates` (conversations with a notification), dismiss the ones that no longer need it.
async fn dismiss_checked(app: &AppHandle, candidates: Vec<ThreadTarget>) {
    if candidates.is_empty() {
        return;
    }
    let desktop = app.state::<Arc<Desktop>>().inner().clone();
    let _gate = desktop.alerts.lock().await;
    let finished = match finished_threads(&app.state::<AppState>().db, candidates).await {
        Ok(finished) => finished,
        Err(error) => {
            tracing::warn!(%error, "Could not check notified conversations");
            return;
        }
    };
    if finished.is_empty() {
        return;
    }
    {
        let mut open = lock(&desktop.open);
        for thread in &finished {
            open.remove(thread);
        }
    }
    platform::dismiss(&finished).await;
    // Counts only, as for delivery.
    tracing::info!(dismissed = finished.len(), "mail notifications dismissed");
}

/// The conversations of `candidates` that are no longer unread in the Inbox, as cached.
async fn finished_threads(
    pool: &sqlx::SqlitePool,
    candidates: Vec<ThreadTarget>,
) -> anyhow::Result<Vec<ThreadTarget>> {
    let keys: Vec<(String, String)> = candidates
        .iter()
        .map(|t| (t.account_id.clone(), t.thread_id.clone()))
        .collect();
    let labels = db::threads::system_label_ids_for(pool, &keys).await?;
    Ok(finished_of(candidates, &labels))
}

/// The conversations of `candidates` that are no longer unread in the Inbox. `labels` holds each
/// cached conversation's system labels; a conversation missing from it is gone from the cache.
fn finished_of(
    candidates: Vec<ThreadTarget>,
    labels: &HashMap<(String, String), Vec<String>>,
) -> Vec<ThreadTarget> {
    candidates
        .into_iter()
        .filter(|t| {
            let labels = labels
                .get(&(t.account_id.clone(), t.thread_id.clone()))
                .map_or(&[][..], Vec::as_slice);
            !unread_in_inbox(labels)
        })
        .collect()
}

/// Whether a conversation with these labels still warrants its new-mail notification. A
/// conversation's labels leave out those of its trashed and spam messages, so one message
/// trashed doesn't finish the rest.
fn unread_in_inbox(labels: &[String]) -> bool {
    let has = |label: &str| labels.iter().any(|l| l == label);
    has("INBOX") && has("UNREAD")
}

// Do not pass control characters, arbitrarily large text or desktop markup from mail to the OS.
fn clean_text(text: &str, limit: usize) -> String {
    text.chars()
        .filter(|c| !c.is_control())
        .take(limit)
        .collect()
}

pub fn report_error(app: &AppHandle, message: &str) {
    tracing::warn!("{message}");
    let _ = app.emit("desktop:error", message);
}

pub async fn settings(app: &AppHandle) -> anyhow::Result<DesktopSettings> {
    let state = app.state::<AppState>();
    Ok(DesktopSettings {
        accounts: db::desktop::accounts(&state.db).await?,
        permission: platform::permission(false).await?,
        tray_available: app.state::<Arc<Desktop>>().can_hide.load(Ordering::Relaxed),
        tray_enabled: db::settings::tray_icon(&state.db).await?,
        schedule: db::settings::notify_schedule(&state.db).await?,
        calendar_reminders: db::settings::calendar_reminders(&state.db).await?,
    })
}

/// Turn event reminders on or off. Turning them on may ask for notification permission.
pub async fn set_calendar_reminders(
    app: &AppHandle,
    enabled: bool,
) -> anyhow::Result<DesktopSettings> {
    let pool = &app.state::<AppState>().db;
    if enabled && platform::permission(true).await? == "denied" {
        db::settings::set_calendar_reminders(pool, false).await?;
        anyhow::bail!("Notifications are blocked. Allow Pheeme in your system notification settings, then try again.");
    }
    db::settings::set_calendar_reminders(pool, enabled).await?;
    settings(app).await
}

/// Reminders shown through the OS notification system; clicking one opens the event.
struct DesktopAlerts(AppHandle);

#[async_trait::async_trait]
impl ReminderAlerts for DesktopAlerts {
    async fn permitted(&self) -> bool {
        // "notDetermined" too: a reminder never prompts. Turning reminders or mail
        // notifications on in Settings asks.
        matches!(
            platform::permission(false).await.as_deref(),
            Ok("granted" | "system")
        )
    }

    async fn show(&self, alert: Alert) -> bool {
        platform::show(
            &self.0,
            NotifyTarget::Event(alert.target),
            clean_text(&alert.title, 160),
            clean_text(&alert.body, 240),
            alert.join_url,
        )
        .await
    }
}

pub async fn set_notifications(
    app: &AppHandle,
    account_id: &str,
    enabled: bool,
) -> anyhow::Result<DesktopSettings> {
    // Verify identity before prompting the OS.
    if db::accounts::get_account(&app.state::<AppState>().db, account_id)
        .await?
        .is_none()
    {
        anyhow::bail!("This account is no longer connected.");
    }
    if enabled {
        let permission = platform::permission(true).await?;
        if permission == "denied" {
            // Still counts as answered, so the first-run prompt doesn't come back.
            db::desktop::set_enabled(&app.state::<AppState>().db, account_id, false).await?;
            anyhow::bail!("Notifications are blocked. Allow Pheeme in your system notification settings, then try again.");
        }
    }
    db::desktop::set_enabled(&app.state::<AppState>().db, account_id, enabled).await?;
    settings(app).await
}

/// Save when alerts may appear. Hours are 0 to 23.
pub async fn set_schedule(
    app: &AppHandle,
    schedule: NotifySchedule,
) -> anyhow::Result<DesktopSettings> {
    if !schedule.valid() {
        anyhow::bail!("Pick hours between 0 and 23.");
    }
    db::settings::set_notify_schedule(&app.state::<AppState>().db, &schedule).await?;
    settings(app).await
}

/// Answer the first-run prompt for every account that hasn't been asked yet.
pub async fn answer_prompt(app: &AppHandle, enable: bool) -> anyhow::Result<DesktopSettings> {
    let pool = &app.state::<AppState>().db;
    if enable && platform::permission(true).await? == "denied" {
        // Don't ask again; Settings explains how to allow them later.
        db::desktop::answer_unasked(pool, false).await?;
        anyhow::bail!("Notifications are blocked. Allow Pheeme in your system notification settings, then turn them on in Settings.");
    }
    db::desktop::answer_unasked(pool, enable).await?;
    settings(app).await
}

/// Show or hide the menu bar / notification area icon. Without it, closing the window quits.
pub async fn set_tray_icon(app: &AppHandle, shown: bool) -> anyhow::Result<DesktopSettings> {
    db::settings::set_tray_icon(&app.state::<AppState>().db, shown).await?;
    let desktop = app.state::<Arc<Desktop>>();
    if shown {
        if app.tray_by_id(TRAY).is_none() {
            build_tray(app)?;
            // On Linux the icon only shows when a tray host is running.
            #[cfg(target_os = "linux")]
            let shown = platform::tray_available().await;
            desktop.can_hide.store(shown, Ordering::Relaxed);
            // The refresh loop fills in the count.
            repaint(app);
        }
    } else {
        desktop.can_hide.store(false, Ordering::Relaxed);
        if let Some(tray) = app.remove_tray_by_id(TRAY) {
            let _ = tray.set_visible(false);
        }
    }
    settings(app).await
}

fn menu(app: &AppHandle, unread: i64) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    menu.append(&MenuItem::with_id(
        app,
        "desktop:open",
        "Open Pheeme",
        true,
        None::<&str>,
    )?)?;
    menu.append(&MenuItem::new(
        app,
        format!("{unread} unread inbox conversations"),
        false,
        None::<&str>,
    )?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(
        app,
        "desktop:quit",
        "Quit Pheeme",
        true,
        None::<&str>,
    )?)?;
    Ok(menu)
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = menu(app, 0)?;
    TrayIconBuilder::with_id(TRAY)
        .icon_templated(icon::image(0))
        .tooltip("Pheeme")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    if window.is_visible().unwrap_or(false)
                        && !window.is_minimized().unwrap_or(false)
                    {
                        crate::window_place::save(app);
                        let _ = window.hide();
                    } else {
                        show_window(app);
                    }
                }
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "desktop:open" => show_window(app),
            "desktop:quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

pub fn install(app: &AppHandle) {
    let reminders = ReminderService::new(
        app.state::<AppState>().db.clone(),
        Arc::new(DesktopAlerts(app.clone())),
    );
    let desktop = Arc::new(Desktop {
        refresh: Notify::new(),
        repaint: AtomicBool::new(false),
        pending: Mutex::new(None),
        can_hide: AtomicBool::new(false),
        reminders: reminders.clone(),
        open: Mutex::new(HashSet::new()),
        alerts: tokio::sync::Mutex::new(()),
    });
    app.manage(desktop.clone());
    platform::init(app);
    // Notification Center (macOS) and Action Center (Windows) keep notifications from earlier
    // launches. Pick them up, and take away the ones read since, maybe on another device.
    {
        let app = app.clone();
        tauri::async_runtime::spawn(crate::shutdown::until(async move {
            let delivered = platform::delivered().await;
            if delivered.is_empty() {
                return;
            }
            lock(&app.state::<Arc<Desktop>>().open).extend(delivered.iter().cloned());
            dismiss_checked(&app, delivered).await;
        }));
    }
    tauri::async_runtime::spawn(crate::shutdown::until(reminders.run()));
    let shown =
        tauri::async_runtime::block_on(db::settings::tray_icon(&app.state::<AppState>().db))
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "Could not read the tray setting; showing the icon");
                true
            });
    if shown {
        match build_tray(app) {
            Ok(()) => desktop
                .can_hide
                .store(!cfg!(target_os = "linux"), Ordering::Relaxed),
            Err(error) => {
                tracing::warn!(%error, "Tray unavailable; closing the window will exit normally")
            }
        }
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match platform::permission(false).await {
            Ok(permission) => tracing::info!(%permission, "notification permission at startup"),
            Err(error) => tracing::warn!(%error, "Could not read notification permission"),
        }
    });
    tauri::async_runtime::spawn(crate::shutdown::until(async move {
        // The count the tray and badge show. Most refreshes (each sync, label change) leave
        // it as it was, and redrawing costs a trip to the main thread and, on Linux, D-Bus.
        let mut shown: Option<i64> = None;
        loop {
            // Initial snapshot, then only existing sync/account events; no extra mail polling.
            let result = async {
                let state = app.state::<AppState>();
                let accounts = db::desktop::accounts(&state.db).await?;
                let ids = accounts
                    .iter()
                    .map(|a| a.account_id.clone())
                    .collect::<Vec<_>>();
                let timer = crate::diagnostics::ReadTimer::start(&state.db);
                // Only the Inbox count is read, and inbox tabs don't change it.
                let counts =
                    db::threads::unread_counts(&state.db, &ids, &Default::default()).await?;
                if let Some((elapsed_ms, pool)) = timer.slow() {
                    tracing::info!(
                        elapsed_ms,
                        accounts = ids.len(),
                        %pool,
                        "slow tray unread count"
                    );
                }
                let unread = counts
                    .iter()
                    .find(|(id, _)| id == "INBOX")
                    .map_or(0, |(_, n)| *n);
                if !needs_draw(
                    shown,
                    unread,
                    desktop.repaint.swap(false, Ordering::Relaxed),
                ) {
                    // The tray host can still come and go while the count stands still.
                    #[cfg(target_os = "linux")]
                    if app.tray_by_id(TRAY).is_some() {
                        desktop
                            .can_hide
                            .store(platform::tray_available().await, Ordering::Relaxed);
                    }
                    return Ok(());
                }
                shown = None;
                // Tray methods wait for the main thread when called off it. Schedule them
                // together so the refresh loop can stop while that thread is draining tasks.
                let handle = app.clone();
                let (done, updated) = tokio::sync::oneshot::channel();
                app.run_on_main_thread(move || {
                    update_badge(&handle, unread);
                    let _ = done.send(update_tray(&handle, unread));
                })?;
                let _updated = updated.await??;
                #[cfg(target_os = "linux")]
                if _updated {
                    desktop
                        .can_hide
                        .store(platform::tray_available().await, Ordering::Relaxed);
                }
                shown = Some(unread);
                Ok::<_, anyhow::Error>(())
            }
            .await;
            if let Err(error) = result {
                tracing::warn!(%error, "Could not update tray");
            }
            desktop.refresh.notified().await;
        }
    }));
}

/// The unread Inbox count on the app's Dock icon (macOS), launcher entry (Linux desktops that
/// read the Unity launcher API) or taskbar button (Windows, as an overlay), cleared at zero.
/// Independent of the tray icon, which can be turned off.
fn update_badge(app: &AppHandle, unread: i64) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    #[cfg(not(target_os = "windows"))]
    let result = window.set_badge_count((unread > 0).then_some(unread));
    #[cfg(target_os = "windows")]
    let result = window.set_overlay_icon(icon::badge(unread));
    if let Err(error) = result {
        tracing::warn!(%error, "Could not update the unread badge");
    }
}

fn update_tray(app: &AppHandle, unread: i64) -> tauri::Result<bool> {
    let Some(tray) = app.tray_by_id(TRAY) else {
        return Ok(false);
    };
    tray.set_tooltip(Some(format!(
        "Pheeme — {unread} unread inbox conversations"
    )))?;
    // The macOS envelope is constant. Replacing it resets its template tint;
    // only the title changes there as the unread count moves.
    #[cfg(not(target_os = "macos"))]
    tray.set_icon(Some(icon::image(unread)))?;
    #[cfg(target_os = "macos")]
    tray.set_title(Some(if unread > 0 {
        unread.to_string()
    } else {
        String::new()
    }))?;
    tray.set_menu(Some(menu(app, unread)?))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_tray_is_drawn_only_when_its_count_changes() {
        assert!(needs_draw(None, 0, false), "the first count is drawn");
        assert!(!needs_draw(Some(3), 3, false));
        assert!(needs_draw(Some(3), 4, false));
        assert!(
            needs_draw(Some(3), 3, true),
            "a repaint redraws the same count"
        );
    }

    #[test]
    fn notification_text_is_bounded_and_has_no_controls() {
        assert_eq!(clean_text("Subject\n\0\u{1b}hi", 9), "Subjecthi");
        assert_eq!(clean_text("éééé", 2), "éé");
    }

    #[test]
    fn a_mail_click_opens_its_message_and_older_notifications_still_open() {
        let target = NotifyTarget::Thread(MailTarget {
            account_id: "a".into(),
            thread_id: "t".into(),
            message_id: Some("m".into()),
        });
        let json = serde_json::to_string(&target).unwrap();
        assert_eq!(
            json,
            r#"{"kind":"thread","accountId":"a","threadId":"t","messageId":"m"}"#
        );
        assert_eq!(serde_json::from_str::<NotifyTarget>(&json).unwrap(), target);
        // macOS keeps the target of a notification shown before an update.
        let older: NotifyTarget =
            serde_json::from_str(r#"{"kind":"thread","accountId":"a","threadId":"t"}"#).unwrap();
        let NotifyTarget::Thread(older) = older else {
            panic!("a mail target");
        };
        assert_eq!(older.message_id, None);
        assert_eq!(older.thread(), thread("t"));
    }

    fn thread(id: &str) -> ThreadTarget {
        ThreadTarget {
            account_id: "a".into(),
            thread_id: id.into(),
        }
    }

    #[tokio::test]
    async fn reading_or_archiving_in_pheeme_finishes_a_notified_conversation() {
        use crate::mail::MailService;
        use crate::sync::events::RecordingEvents;
        use crate::sync::fake::{FakeGmail, FakeMsg};
        use crate::sync::MailApi;
        use crate::SyncManager;

        let db = crate::db::test_support::TestDb::with_account("a1").await;
        let fake = Arc::new(FakeGmail::new());
        for (m, t) in [
            ("m1", "read"),
            ("m2", "archived"),
            ("m3", "trashed"),
            ("m4", "kept"),
        ] {
            fake.seed(FakeMsg::new(m, t, &["INBOX", "UNREAD"]));
        }
        let api = fake.clone();
        let sync = SyncManager::new(
            db.pool.clone(),
            Arc::new(move |_| api.clone() as Arc<dyn MailApi>),
            Arc::new(RecordingEvents::default()),
        );
        sync.sync_account("a1").await.unwrap();
        let mail = MailService::new(
            db.pool.clone(),
            sync,
            db.dir().join("cache"),
            crate::storage::test_key(),
        );
        let notified: Vec<ThreadTarget> = ["read", "archived", "trashed", "kept", "never-cached"]
            .map(|id| ThreadTarget {
                account_id: "a1".into(),
                thread_id: id.into(),
            })
            .to_vec();
        let finished = |candidates| finished_threads(&db.pool, candidates);
        assert_eq!(
            finished(notified[..4].to_vec()).await.unwrap(),
            [],
            "unread in the Inbox: the notifications stay"
        );

        mail.modify_threads("a1", &["read".into()], &[], &["UNREAD".into()])
            .await
            .unwrap();
        mail.modify_threads("a1", &["archived".into()], &[], &["INBOX".into()])
            .await
            .unwrap();
        mail.trash_threads("a1", &["trashed".into()]).await.unwrap();

        let ids: Vec<String> = finished(notified)
            .await
            .unwrap()
            .into_iter()
            .map(|t| t.thread_id)
            .collect();
        assert_eq!(ids, ["read", "archived", "trashed", "never-cached"]);
    }

    #[test]
    fn notifications_go_once_a_conversation_is_no_longer_unread_in_the_inbox() {
        let labels: HashMap<(String, String), Vec<String>> = [
            ("unread", vec!["INBOX", "UNREAD", "CATEGORY_PERSONAL"]),
            ("read", vec!["INBOX"]),
            ("archived", vec!["UNREAD"]),
            ("one-trashed", vec!["INBOX", "UNREAD", "TRASH"]),
            ("trashed", vec!["TRASH"]),
            ("spam", vec!["SPAM"]),
        ]
        .into_iter()
        .map(|(id, l)| {
            (
                ("a".to_owned(), id.to_owned()),
                l.into_iter().map(String::from).collect(),
            )
        })
        .collect();
        let candidates = [
            "unread",
            "one-trashed",
            "read",
            "archived",
            "trashed",
            "spam",
            "deleted",
        ]
        .map(thread)
        .to_vec();
        assert_eq!(
            finished_of(candidates, &labels),
            ["read", "archived", "trashed", "spam", "deleted"].map(thread)
        );
    }
}
