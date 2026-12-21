//! Hand local files to another application as a native, copy-only drag.

use crate::fs::{FsError, FsResult};

#[cfg(any(windows, target_os = "linux"))]
pub async fn start(window: tauri::WebviewWindow, paths: Vec<String>) -> FsResult<()> {
    crate::clipboard::check(&paths)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let source = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(start_on_main(&source, &paths));
        })
        .map_err(failed)?;
    rx.await.map_err(failed)?
}

#[cfg(not(any(windows, target_os = "linux")))]
pub async fn start(_window: tauri::WebviewWindow, _paths: Vec<String>) -> FsResult<()> {
    Err(FsError::new(
        "unsupported",
        "Native file drag is unavailable",
    ))
}

#[cfg(any(windows, target_os = "linux"))]
fn failed(e: impl std::fmt::Display) -> FsError {
    FsError::new("io", format!("Native file drag failed: {e}"))
}

#[cfg(windows)]
fn start_on_main(window: &tauri::WebviewWindow, paths: &[String]) -> FsResult<()> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Com::{CoTaskMemFree, IDataObject};
    use windows::Win32::System::Ole::{OleInitialize, OleUninitialize, DROPEFFECT_COPY};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    use windows::Win32::UI::Shell::{
        BHID_DataObject, Common::ITEMIDLIST, SHCreateShellItemArrayFromIDLists, SHDoDragDrop,
        SHParseDisplayName,
    };

    struct Ole;
    impl Drop for Ole {
        fn drop(&mut self) {
            unsafe { OleUninitialize() };
        }
    }
    struct ItemId(*mut ITEMIDLIST);
    impl Drop for ItemId {
        fn drop(&mut self) {
            unsafe { CoTaskMemFree(Some(self.0.cast())) };
        }
    }

    let hwnd = window.hwnd().map_err(failed)?;
    unsafe {
        OleInitialize(None).map_err(failed)?;
        let _ole = Ole;
        let ids = paths
            .iter()
            .map(|p| {
                let path = HSTRING::from(p.as_str());
                let mut id = std::ptr::null_mut();
                SHParseDisplayName(PCWSTR(path.as_ptr()), None, &mut id, 0, None)
                    .map_err(failed)?;
                Ok(ItemId(id))
            })
            .collect::<FsResult<Vec<_>>>()?;
        let pointers: Vec<_> = ids.iter().map(|id| id.0.cast_const()).collect();
        let items = SHCreateShellItemArrayFromIDLists(&pointers).map_err(failed)?;
        let data: IDataObject = items
            .BindToHandler(None, &BHID_DataObject)
            .map_err(failed)?;
        // Do not start if the mouse was released before the shell had the file list.
        if GetAsyncKeyState(i32::from(VK_LBUTTON.0)) < 0 {
            SHDoDragDrop(Some(hwnd), &data, None, DROPEFFECT_COPY).map_err(failed)?;
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn start_on_main(window: &tauri::WebviewWindow, paths: &[String]) -> FsResult<()> {
    use gtk::gdk::{DragAction, ModifierType};
    use gtk::prelude::*;
    use gtk::{TargetEntry, TargetFlags, TargetList};
    use std::cell::Cell;
    use std::rc::Rc;

    let widget = window.gtk_window().map_err(failed)?;
    let surface = widget
        .window()
        .ok_or_else(|| failed("window is not visible"))?;
    let pointer = WidgetExt::display(&widget)
        .default_seat()
        .and_then(|seat| seat.pointer())
        .ok_or_else(|| failed("no mouse"))?;
    if !surface
        .device_position(&pointer)
        .3
        .contains(ModifierType::BUTTON1_MASK)
    {
        return Ok(());
    }
    let targets = TargetList::new(&[TargetEntry::new("text/uri-list", TargetFlags::empty(), 0)]);
    let uris: Vec<_> = paths
        .iter()
        .map(|p| crate::clipboard::file_uri(p))
        .collect();
    let data = widget.connect_drag_data_get(move |_, _, data, _, _| {
        data.set_uris(&uris.iter().map(String::as_str).collect::<Vec<_>>());
    });
    let Some(drag) =
        widget.drag_begin_with_coordinates(&targets, DragAction::COPY, 1, None, -1, -1)
    else {
        widget.disconnect(data);
        return Err(failed("could not start GTK drag"));
    };
    drag.drag_set_icon_default();
    let handlers = Rc::new(Cell::new(None));
    let end_handlers = Rc::clone(&handlers);
    let end = widget.connect_drag_end(move |widget, _| {
        if let Some((data, end)) = end_handlers.take() {
            widget.disconnect(data);
            widget.disconnect(end);
        }
    });
    handlers.set(Some((data, end)));
    Ok(())
}
