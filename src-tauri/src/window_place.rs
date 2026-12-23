//! Reopens the main window where it was: its size, position and whether it was maximized.
//!
//! Kept in a small file rather than the database, so it can be read and written without waiting
//! for it. Saved whenever the window loses focus or closes, and on exit: an exit alone would miss
//! a window hidden in the tray, and a system shutdown that just ends the process.
//!
//! Full screen isn't restored; the window comes back at its size from before. Wayland lets no app
//! read or choose its position, so there only the size comes back.

use crate::lock::lock;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Monitor, WebviewWindow};
use tauri::{PhysicalPosition, PhysicalSize, Position, Size};

const FILE: &str = "window.json";
/// How much of the window's top edge must be on a display for the user to be able to drag it.
const GRAB_WIDTH: f64 = 100.0;
const GRAB_HEIGHT: f64 = 20.0;

/// A rectangle in the units the desktop lays its displays out in: physical pixels on Windows,
/// logical ones elsewhere. (On a Mac, physical pixels change meaning with the display's scale, so
/// a position saved on an external display would land somewhere else.)
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct Place {
    /// The window when it isn't maximized.
    #[serde(flatten)]
    normal: Rect,
    maximized: bool,
}

pub struct WindowPlace {
    path: PathBuf,
    last: Mutex<Option<Place>>,
}

/// Puts the still hidden main window back where it was, and remembers it from now on.
pub fn restore(app: &AppHandle, data_dir: &std::path::Path) {
    let path = data_dir.join(FILE);
    let saved = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Place>(&bytes).ok());
    let last = app.get_webview_window("main").and_then(|window| {
        let placed = match saved {
            Some(place) => put(&window, place),
            // So a window first saved maximized still knows its normal size.
            None => window_rect(&window).map(|normal| Place {
                normal,
                maximized: false,
            }),
        };
        placed
            .inspect_err(|error| tracing::warn!(%error, "couldn't put the window back"))
            .ok()
    });
    app.manage(WindowPlace {
        path,
        last: Mutex::new(last),
    });
}

/// Saves where the main window is, unless it is hidden, minimized or full screen: then the last
/// place saved stands.
pub fn save(app: &AppHandle) {
    let (Some(state), Some(window)) = (
        app.try_state::<WindowPlace>(),
        app.get_webview_window("main"),
    ) else {
        return;
    };
    let mut last = lock(&state.last);
    let place = match current(&window, *last) {
        Ok(Some(place)) if Some(place) != *last => place,
        Ok(_) => return,
        Err(error) => {
            tracing::warn!(%error, "couldn't read where the window is");
            return;
        }
    };
    let written = serde_json::to_vec(&place)
        .map_err(std::io::Error::from)
        .and_then(|json| std::fs::write(&state.path, json));
    match written {
        Ok(()) => *last = Some(place),
        Err(error) => tracing::warn!(%error, "couldn't save where the window is"),
    }
}

fn current(window: &WebviewWindow, last: Option<Place>) -> tauri::Result<Option<Place>> {
    // A Mac's window keeps its place while hidden, and ⌘H hides it before its focus loss gets here.
    let hidden = cfg!(not(target_os = "macos")) && !window.is_visible()?;
    if hidden || window.is_minimized()? || window.is_fullscreen()? {
        return Ok(None);
    }
    let maximized = window.is_maximized()?;
    let now = window_rect(window)?;
    let normal = match last {
        Some(last) if maximized => match window.current_monitor()? {
            // Maximized on another display than it was last seen on: keep the size, but come
            // back to this display.
            Some(monitor) if !reachable(last.normal, &[monitor_rect(&monitor)]) => Rect {
                x: now.x,
                y: now.y,
                ..last.normal
            },
            _ => last.normal,
        },
        _ => now,
    };
    Ok(Some(Place { normal, maximized }))
}

/// Moves the window to `place`, or near enough if its display is gone, and returns where it went.
fn put(window: &WebviewWindow, place: Place) -> tauri::Result<Place> {
    let displays: Vec<Rect> = window
        .available_monitors()?
        .iter()
        .map(monitor_rect)
        .collect();
    let mut normal = place.normal;
    if !reachable(normal, &displays) {
        // Its display is gone: the middle of the main one, at the same size if that fits.
        if let Some(monitor) = window.primary_monitor()? {
            let area = monitor.work_area();
            let mut area = rect(area.position, area.size, monitor.scale_factor());
            // `normal` is the size inside the frame; leave room for the title bar and borders.
            // (Linux has no outside size yet, before the window first shows.)
            let inside = window_rect(window)?;
            let outside = rect(
                window.outer_position()?,
                window.outer_size()?,
                window.scale_factor()?,
            );
            area.width -= (outside.width - inside.width).max(0.0);
            area.height -= (outside.height - inside.height).max(0.0);
            normal = centred(normal, area);
        }
    }
    // Before the size: on Windows, moving to a display with another scale resizes the window.
    window.set_position(position(normal))?;
    window.set_size(size(normal))?;
    if place.maximized {
        window.maximize()?;
    }
    Ok(Place { normal, ..place })
}

/// Whether enough of the window's top edge is on a display to drag it by.
fn reachable(window: Rect, displays: &[Rect]) -> bool {
    displays.iter().any(|display| {
        let left = window.x.max(display.x);
        let right = (window.x + window.width).min(display.x + display.width);
        right - left >= GRAB_WIDTH
            && window.y + GRAB_HEIGHT > display.y
            && window.y + GRAB_HEIGHT <= display.y + display.height
    })
}

/// `window` in the middle of `area`, no larger than it.
fn centred(window: Rect, area: Rect) -> Rect {
    let width = window.width.min(area.width);
    let height = window.height.min(area.height);
    Rect {
        x: area.x + (area.width - width) / 2.0,
        y: area.y + (area.height - height) / 2.0,
        width,
        height,
    }
}

fn window_rect(window: &WebviewWindow) -> tauri::Result<Rect> {
    let position = window.outer_position()?;
    #[allow(unused_mut)]
    let mut size = window.inner_size()?;
    // What `set_size` sets on a Mac is the window without its title bar, but `inner_size` counts
    // the title bar too when the page is drawn under it, as Pheeme's is.
    #[cfg(target_os = "macos")]
    {
        let title_bar = window.inner_position()?.y - position.y;
        size.height = window
            .outer_size()?
            .height
            .saturating_sub(title_bar.max(0) as u32);
    }
    Ok(rect(position, size, window.scale_factor()?))
}

fn monitor_rect(monitor: &Monitor) -> Rect {
    rect(*monitor.position(), *monitor.size(), monitor.scale_factor())
}

fn rect(position: PhysicalPosition<i32>, size: PhysicalSize<u32>, scale: f64) -> Rect {
    let scale = if cfg!(windows) { 1.0 } else { scale };
    Rect {
        x: f64::from(position.x) / scale,
        y: f64::from(position.y) / scale,
        width: f64::from(size.width) / scale,
        height: f64::from(size.height) / scale,
    }
}

fn position(rect: Rect) -> Position {
    if cfg!(windows) {
        PhysicalPosition::new(rect.x, rect.y).cast::<i32>().into()
    } else {
        LogicalPosition::new(rect.x, rect.y).into()
    }
}

fn size(rect: Rect) -> Size {
    if cfg!(windows) {
        PhysicalSize::new(rect.width, rect.height)
            .cast::<u32>()
            .into()
    } else {
        LogicalSize::new(rect.width, rect.height).into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LAPTOP: Rect = Rect {
        x: 0.0,
        y: 0.0,
        width: 1710.0,
        height: 1112.0,
    };
    const EXTERNAL: Rect = Rect {
        x: 1710.0,
        y: -300.0,
        width: 2560.0,
        height: 1440.0,
    };

    fn at(x: f64, y: f64) -> Rect {
        Rect {
            x,
            y,
            width: 1200.0,
            height: 800.0,
        }
    }

    #[test]
    fn a_window_goes_back_only_where_its_title_bar_can_be_reached() {
        let both = [LAPTOP, EXTERNAL];
        assert!(reachable(at(2000.0, -200.0), &both));
        // The external display was unplugged.
        assert!(!reachable(at(2000.0, -200.0), &[LAPTOP]));
        // Mostly off the side still leaves enough to grab; a sliver doesn't.
        assert!(reachable(at(-1000.0, 50.0), &[LAPTOP]));
        assert!(!reachable(at(-1150.0, 50.0), &[LAPTOP]));
        assert!(!reachable(at(100.0, 1110.0), &[LAPTOP]));
        assert!(!reachable(at(100.0, -200.0), &[LAPTOP]));
    }

    #[test]
    fn a_window_whose_display_is_gone_is_centred_and_fits() {
        assert_eq!(centred(at(5000.0, 90.0), LAPTOP), at(255.0, 156.0));
        assert_eq!(centred(EXTERNAL, LAPTOP), LAPTOP);
    }
}
