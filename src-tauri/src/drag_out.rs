//! Hand local files to another application as a native, copy-only drag.

use serde::{Deserialize, Serialize};
use crate::fs::{FsError, FsResult};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DeferredDragItem {
    pub key: String,
    pub name: String,
    pub mime: Option<String>,
    pub size: i64,
}

#[cfg(any(windows, target_os = "linux"))]
pub async fn start(
    window: tauri::WebviewWindow,
    paths: Vec<String>,
    _drag_id: Option<String>,
    _shadow_style: Option<serde_json::Value>,
) -> FsResult<()> {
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

#[cfg(target_os = "android")]
pub async fn start(
    _window: tauri::WebviewWindow,
    paths: Vec<String>,
    drag_id: Option<String>,
    shadow_style: Option<serde_json::Value>,
) -> FsResult<()> {
    if paths.is_empty() {
        return Err(FsError::new("invalid", "ドラッグするファイルがありません"));
    }
    let resolved = paths
        .iter()
        .map(|p| {
            let abs = crate::fs::abs(p)?;
            let meta = std::fs::metadata(&abs).map_err(|e| FsError::io(&e, &abs))?;
            if !meta.is_file() {
                return Err(FsError::new("unsupported", "ファイル以外はドラッグできません"));
            }
            Ok(abs.to_string_lossy().into_owned())
        })
        .collect::<FsResult<Vec<_>>>()?;
    tokio::task::spawn_blocking(move || {
        tauri_plugin_fixplor_storage::start_drag(&resolved, drag_id.as_deref(), shadow_style.as_ref())
    })
    .await
    .map_err(|e| FsError::new("io", format!("Native file drag failed: {e}")))?
    .map_err(|e| FsError::new("io", e))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
pub async fn start(
    _window: tauri::WebviewWindow,
    _paths: Vec<String>,
    _drag_id: Option<String>,
    _shadow_style: Option<serde_json::Value>,
) -> FsResult<()> {
    Err(FsError::new(
        "unsupported",
        "Native file drag is unavailable",
    ))
}

#[cfg(target_os = "android")]
pub async fn start_deferred(
    items: Vec<DeferredDragItem>,
    drag_id: Option<String>,
    shadow_style: Option<serde_json::Value>,
) -> FsResult<Vec<String>> {
    if items.is_empty() {
        return Err(FsError::new("invalid", "ドラッグするファイルがありません"));
    }
    let payload: Vec<serde_json::Value> = items
        .into_iter()
        .map(|i| serde_json::json!({ "key": i.key, "name": i.name, "mime": i.mime, "size": i.size }))
        .collect();
    tokio::task::spawn_blocking(move || {
        tauri_plugin_fixplor_storage::start_drag_deferred(&payload, drag_id.as_deref(), shadow_style.as_ref())
    })
    .await
    .map_err(|e| FsError::new("io", format!("Native deferred drag failed: {e}")))?
    .map_err(|e| FsError::new("io", e))
}

#[cfg(not(target_os = "android"))]
pub async fn start_deferred(
    _items: Vec<DeferredDragItem>,
    _drag_id: Option<String>,
    _shadow_style: Option<serde_json::Value>,
) -> FsResult<Vec<String>> {
    Err(FsError::new("unsupported", "Deferred file drag is unavailable"))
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
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
    use windows::Win32::UI::Shell::{
        BHID_DataObject, Common::ITEMIDLIST, SHCreateShellItemArrayFromIDLists, SHDoDragDrop,
        SHParseDisplayName,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON};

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
    let trace = std::env::var_os("FIXPLOR_TRACE").is_some();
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
        ensure_file_list(&data, paths)?;
        // GetAsyncKeyState uses the physical button, unlike the WebView's pointer events.
        let primary = if GetSystemMetrics(SM_SWAPBUTTON) == 0 {
            VK_LBUTTON
        } else {
            VK_RBUTTON
        };
        if GetAsyncKeyState(i32::from(primary.0)) >= 0 {
            if trace {
                eprintln!("[fixplor] fs_drag_out: button released before native drag");
            }
            return Ok(());
        }
        if trace {
            eprintln!("[fixplor] fs_drag_out: starting Windows drag");
        }
        let effect = SHDoDragDrop(Some(hwnd), &data, None, DROPEFFECT_COPY).map_err(failed)?;
        if trace {
            let outcome = if effect.0 & DROPEFFECT_COPY.0 != 0 {
                "copied"
            } else {
                "not accepted"
            };
            eprintln!("[fixplor] fs_drag_out: {outcome}");
        }
        Ok(())
    }
}

#[cfg(windows)]
fn ensure_file_list(
    data: &windows::Win32::System::Com::IDataObject,
    paths: &[String],
) -> FsResult<()> {
    use windows::Win32::Foundation::GlobalFree;
    use windows::Win32::System::Com::{
        DVASPECT_CONTENT, FORMATETC, STGMEDIUM, STGMEDIUM_0, TYMED_HGLOBAL,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    use windows::Win32::System::Ole::{ReleaseStgMedium, CF_HDROP};

    // A shell item list alone is not enough for clients that read ordinary file drops.
    let format = FORMATETC {
        cfFormat: CF_HDROP.0,
        dwAspect: DVASPECT_CONTENT.0,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
        ..Default::default()
    };
    unsafe {
        if let Ok(mut medium) = data.GetData(&format) {
            ReleaseStgMedium(&mut medium);
            return Ok(());
        }
        let bytes = crate::clipboard::hdrop_bytes(paths);
        let mem = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).map_err(failed)?;
        let ptr = GlobalLock(mem);
        if ptr.is_null() {
            let _ = GlobalFree(Some(mem));
            return Err(failed("could not lock the file drop data"));
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast(), bytes.len());
        let _ = GlobalUnlock(mem);
        let mut medium = STGMEDIUM {
            tymed: format.tymed,
            u: STGMEDIUM_0 { hGlobal: mem },
            ..Default::default()
        };
        // On success the data object owns the medium. Otherwise we still own it.
        if let Err(e) = data.SetData(&format, &medium, true) {
            ReleaseStgMedium(&mut medium);
            return Err(failed(e));
        }
    }
    Ok(())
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
