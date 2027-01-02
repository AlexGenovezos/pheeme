//! Dragging a file out of the window into a folder or another app (an attachment, see
//! `commands::attachments::start_attachment_drag`). macOS and Windows go through the
//! `drag` crate; on Linux it is GTK's drag-and-drop here, since that crate's Linux side is
//! built on an older gtk than Tauri's. Call on the main thread, with the mouse button down.

use std::path::PathBuf;

/// The picture under the pointer while a file is dragged out.
const ICON: &[u8] = include_bytes!("../icons/drag-file.png");

/// Starts the system drag of `path`, offered as a copy so the file stays where it is.
/// On macOS returns once the drag has started, on Windows only once it has ended.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub fn start(window: &tauri::Window, path: PathBuf) -> Result<(), String> {
    drag::start_drag(
        window,
        drag::DragItem::Files(vec![path]),
        drag::Image::Raw(ICON.to_vec()),
        |result, _| tracing::debug!(?result, "file drag ended"),
        drag::Options::default(),
    )
    .map_err(|e| e.to_string())
}

/// Starts the system drag of `path`, offered as a copy so the file stays where it is.
/// Returns once the drag has started.
#[cfg(target_os = "linux")]
pub fn start(window: &tauri::Window, path: PathBuf) -> Result<(), String> {
    use gtk::gdk::{DragAction, ModifierType};
    use gtk::glib;
    use gtk::prelude::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    let window = window.gtk_window().map_err(|e| e.to_string())?;
    // Escaped (spaces, `#`, non-ASCII), which file managers need to find the file.
    let uri = glib::filename_to_uri(&path, None).map_err(|e| e.to_string())?;
    // The window is the drag's source only until it ends, so a later press-and-move in
    // the page doesn't start one.
    window.drag_source_set(ModifierType::BUTTON1_MASK, &[], DragAction::COPY);
    window.drag_source_add_uri_targets();
    let handlers = Rc::new(RefCell::new(Vec::new()));
    handlers
        .borrow_mut()
        .push(window.connect_drag_data_get(move |_, _, data, _, _| {
            data.set_uris(&[uri.as_str()]);
        }));
    let ended = handlers.clone();
    handlers
        .borrow_mut()
        .push(window.connect_drag_end(move |window, _| {
            tracing::debug!("file drag ended");
            for id in ended.borrow_mut().drain(..) {
                window.disconnect(id);
            }
            window.drag_source_unset();
        }));
    let context = window.drag_source_get_target_list().and_then(|targets| {
        window.drag_begin_with_coordinates(&targets, DragAction::COPY, 1, None, -1, -1)
    });
    let Some(context) = context else {
        for id in handlers.borrow_mut().drain(..) {
            window.disconnect(id);
        }
        window.drag_source_unset();
        return Err("the system didn't start the drag".into());
    };
    let loader = gtk::gdk_pixbuf::PixbufLoader::new();
    if loader.write(ICON).and_then(|()| loader.close()).is_ok() {
        if let Some(icon) = loader.pixbuf() {
            context.drag_set_icon_pixbuf(&icon, 0, 0);
        }
    }
    Ok(())
}
