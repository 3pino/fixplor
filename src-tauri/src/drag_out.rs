//! Hand files to another application as a native, copy-only drag.

use serde::{Deserialize, Serialize};
use crate::fs::{FsError, FsResult};

#[cfg(windows)]
mod remote;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DeferredDragItem {
    pub key: String,
    pub name: String,
    pub mime: Option<String>,
    pub size: i64,
    /// A folder is dragged inside this app only: nothing of it is handed to another app.
    #[serde(default)]
    pub dir: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DragImageArg {
    pub width: u32,
    pub height: u32,
    pub hot_x: i32,
    pub hot_y: i32,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub scale: f64,
    pub rgba_base64: String,
}

/// Files and folders of a network place to hand to another app (Windows)
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct RemoteFiles {
    pub proto: String,
    pub place: String,
    pub base: String,
    pub items: Vec<RemoteItem>,
    /// For the progress events and `dav_cancel`: the whole drag is one download
    pub job: String,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct RemoteItem {
    pub path: String,
    #[serde(default)]
    pub dir: bool,
    /// Of a file, as listed
    pub size: Option<u64>,
    /// As listed: files received for a window which could not take them are used again only if unchanged
    pub modified: Option<f64>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct RemoteEnd {
    /// The files were received: another app took them, or they are kept for the next drag
    pub done: bool,
}

#[cfg(windows)]
pub async fn start_remote(
    window: tauri::WebviewWindow,
    files: RemoteFiles,
    drag_id: Option<String>,
    drag_image: Option<DragImageArg>,
) -> FsResult<RemoteEnd> {
    remote::start(window, files, drag_id, drag_image).await
}

#[cfg(not(windows))]
pub async fn start_remote(
    _window: tauri::WebviewWindow,
    _files: RemoteFiles,
    _drag_id: Option<String>,
    _drag_image: Option<DragImageArg>,
) -> FsResult<RemoteEnd> {
    Err(FsError::new("unsupported", "この OS では使えません"))
}

#[cfg(any(windows, target_os = "linux"))]
struct DecodedDragImage {
    width: u32,
    height: u32,
    hot_x: i32,
    hot_y: i32,
    #[cfg(target_os = "linux")]
    scale: f64,
    bgra: Vec<u8>,
}

#[cfg(any(windows, target_os = "linux"))]
fn emit_drag_ended(window: &tauri::WebviewWindow, drag_id: Option<&str>, accepted: bool) {
    use tauri::{Emitter, Manager};
    // 渡し先が受け取ったか（不具合の調査用の記録。名前やパスは書かない）
    crate::diagnostics::record(window.app_handle(), "drag-end", accepted as u32);
    let Some(id) = drag_id else { return };
    if id.is_empty() {
        return;
    }
    let _ = window.emit(
        "dnd-drag-ended",
        serde_json::json!({ "dragId": id, "accepted": accepted }),
    );
}

#[cfg(any(windows, target_os = "linux"))]
fn decode_drag_image(arg: Option<DragImageArg>) -> Option<DecodedDragImage> {
    let arg = arg?;
    if arg.width == 0 || arg.height == 0 || arg.width > 1024 || arg.height > 512 {
        return None;
    }
    let expected = (arg.width as usize).checked_mul(arg.height as usize)?.checked_mul(4)?;
    let rgba = decode_base64(&arg.rgba_base64)?;
    if rgba.len() != expected {
        return None;
    }
    #[cfg(target_os = "linux")]
    let scale = if arg.scale.is_finite() && arg.scale > 0.0 {
        arg.scale.clamp(1.0, 4.0)
    } else {
        1.0
    };
    let hot_x = arg.hot_x.clamp(0, arg.width as i32);
    let hot_y = arg.hot_y.clamp(0, arg.height as i32);
    Some(DecodedDragImage {
        width: arg.width,
        height: arg.height,
        hot_x,
        hot_y,
        #[cfg(target_os = "linux")]
        scale,
        bgra: rgba_to_premultiplied_bgra(&rgba),
    })
}

/// Convert straight-alpha RGBA8 bytes into premultiplied BGRA8 (matches both Win32 BI_RGB DIB
/// and Cairo ARgb32 on little-endian systems).
#[cfg(any(windows, target_os = "linux", test))]
fn rgba_to_premultiplied_bgra(rgba: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(rgba.len());
    for px in rgba.as_chunks::<4>().0 {
        let a = u32::from(px[3]);
        let r = (u32::from(px[0]) * a + 127) / 255;
        let g = (u32::from(px[1]) * a + 127) / 255;
        let b = (u32::from(px[2]) * a + 127) / 255;
        out.push(b as u8);
        out.push(g as u8);
        out.push(r as u8);
        out.push(a as u8);
    }
    out
}

#[cfg(any(unix, windows, test))]
pub(crate) fn decode_base64(input: &str) -> Option<Vec<u8>> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for chunk in bytes.as_chunks::<4>().0 {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        } else if chunk[3] != b'=' {
            return None;
        }
    }
    Some(out)
}

#[cfg(any(windows, target_os = "linux"))]
pub async fn start(
    window: tauri::WebviewWindow,
    paths: Vec<String>,
    drag_id: Option<String>,
    _shadow_style: Option<serde_json::Value>,
    drag_image: Option<DragImageArg>,
) -> FsResult<()> {
    let paths = crate::clipboard::check(&paths)?;
    let image = decode_drag_image(drag_image);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let source = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(start_on_main(&source, &paths, drag_id, image));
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
    _drag_image: Option<DragImageArg>,
) -> FsResult<()> {
    if paths.is_empty() {
        return Err(FsError::new("invalid", "ドラッグするファイルがありません"));
    }
    let resolved = paths
        .iter()
        .map(|p| {
            let abs = crate::fs::abs(p)?;
            // フォルダは、アプリの中の移動・コピーのために受ける（他のアプリへ渡さないことは Android の側が決める）
            let meta = std::fs::metadata(&abs).map_err(|e| FsError::io(&e, &abs))?;
            if !meta.is_file() && !meta.is_dir() {
                return Err(FsError::new("unsupported", "この項目はドラッグできません"));
            }
            // Android の側は文字列で受けるので、UTF-8 でない名前は渡せない（別のファイルを渡さない）
            abs.to_str().map(str::to_string).ok_or_else(|| FsError::new("bad_name", "この名前のファイルは、他のアプリに渡せません"))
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
    _drag_image: Option<DragImageArg>,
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
        .map(|i| serde_json::json!({ "key": i.key, "name": i.name, "mime": i.mime, "size": i.size, "dir": i.dir }))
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
struct Ole;

#[cfg(windows)]
impl Drop for Ole {
    fn drop(&mut self) {
        unsafe { windows::Win32::System::Ole::OleUninitialize() };
    }
}

/// The shell's data object of files and folders that exist
#[cfg(windows)]
fn shell_data(paths: &[std::path::PathBuf]) -> FsResult<windows::Win32::System::Com::IDataObject> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Com::{CoTaskMemFree, IDataObject};
    use windows::Win32::UI::Shell::{BHID_DataObject, Common::ITEMIDLIST, SHCreateShellItemArrayFromIDLists, SHParseDisplayName};

    struct ItemId(*mut ITEMIDLIST);
    impl Drop for ItemId {
        fn drop(&mut self) {
            unsafe { CoTaskMemFree(Some(self.0.cast())) };
        }
    }

    unsafe {
        let ids = paths
            .iter()
            .map(|p| {
                let path = HSTRING::from(p.as_os_str());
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
        Ok(data)
    }
}

/// Whether the primary button is still down: the physical button, unlike the WebView's pointer events
#[cfg(windows)]
fn primary_pressed() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON};
    unsafe {
        let primary = if GetSystemMetrics(SM_SWAPBUTTON) == 0 { VK_LBUTTON } else { VK_RBUTTON };
        GetAsyncKeyState(i32::from(primary.0)) < 0
    }
}

#[cfg(windows)]
fn start_on_main(
    window: &tauri::WebviewWindow,
    paths: &[std::path::PathBuf],
    drag_id: Option<String>,
    image: Option<DecodedDragImage>,
) -> FsResult<()> {
    use windows::Win32::System::Ole::{IDropSource, OleInitialize, DROPEFFECT_COPY};
    use windows::Win32::UI::Shell::SHDoDragDrop;

    let hwnd = window.hwnd().map_err(failed)?;
    let trace = std::env::var_os("FIXPLOR_TRACE").is_some();
    unsafe {
        OleInitialize(None).map_err(failed)?;
        let _ole = Ole;
        let data = shell_data(paths)?;
        if let Some(ref img) = image {
            // Best-effort custom drag card; failure never blocks the drag itself.
            if let Err(e) = attach_drag_image(&data, img) {
                if trace {
                    eprintln!("[fixplor] fs_drag_out: drag image skipped: {e}");
                }
            }
        }
        if !primary_pressed() {
            if trace {
                eprintln!("[fixplor] fs_drag_out: button released before native drag");
            }
            emit_drag_ended(window, drag_id.as_deref(), false);
            return Ok(());
        }
        if trace {
            eprintln!("[fixplor] fs_drag_out: starting Windows drag");
        }
        // Files that are here need no drop source of their own (the shell makes one)
        let effect = SHDoDragDrop(Some(hwnd), &data, None::<&IDropSource>, DROPEFFECT_COPY).map_err(failed)?;
        let accepted = effect.0 != 0;
        if trace {
            let outcome = if effect.0 & DROPEFFECT_COPY.0 != 0 {
                "copied"
            } else {
                "not accepted"
            };
            eprintln!("[fixplor] fs_drag_out: {outcome}");
        }
        emit_drag_ended(window, drag_id.as_deref(), accepted);
        Ok(())
    }
}

/// Attach a premultiplied 32-bit top-down DIB drag card to `data` via IDragSourceHelper.
/// Ownership rule: if InitializeFromBitmap succeeds, the helper owns `hbmp` and deletes it;
/// if it fails (or any earlier step fails), we delete `hbmp` before returning.
#[cfg(windows)]
fn attach_drag_image(
    data: &windows::Win32::System::Com::IDataObject,
    img: &DecodedDragImage,
) -> FsResult<()> {
    use windows::core::IUnknown;
    use windows::Win32::Foundation::{COLORREF, POINT, SIZE};
    use windows::Win32::Graphics::Gdi::{
        CreateDIBSection, DeleteObject, GetDC, ReleaseDC, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HDC,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{CLSID_DragDropHelper, IDragSourceHelper, SHDRAGIMAGE};

    struct ScreenDc(HDC);
    impl Drop for ScreenDc {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = ReleaseDC(None, self.0);
                }
            }
        }
    }

    let expected = (img.width as usize)
        .checked_mul(img.height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| failed("drag image dimensions overflow"))?;
    if img.bgra.len() != expected {
        return Err(failed("drag image size mismatch"));
    }

    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: img.width as i32,
            // Negative height creates a top-down DIB matching canvas row order.
            biHeight: -(img.height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            biSizeImage: expected as u32,
            ..Default::default()
        },
        ..Default::default()
    };

    unsafe {
        let hdc = ScreenDc(GetDC(None));
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let hbmp = CreateDIBSection(
            if hdc.0.is_invalid() { None } else { Some(hdc.0) },
            &bmi,
            DIB_RGB_COLORS,
            &mut bits,
            None,
            0,
        )
        .map_err(failed)?;
        if bits.is_null() {
            let _ = DeleteObject(hbmp.into());
            return Err(failed("CreateDIBSection returned null buffer"));
        }
        std::ptr::copy_nonoverlapping(img.bgra.as_ptr(), bits.cast::<u8>(), expected);

        let helper: IDragSourceHelper = match CoCreateInstance::<Option<&IUnknown>, IDragSourceHelper>(
            &CLSID_DragDropHelper,
            None,
            CLSCTX_INPROC_SERVER,
        ) {
            Ok(h) => h,
            Err(e) => {
                let _ = DeleteObject(hbmp.into());
                return Err(failed(e));
            }
        };
        let shdi = SHDRAGIMAGE {
            sizeDragImage: SIZE {
                cx: img.width as i32,
                cy: img.height as i32,
            },
            ptOffset: POINT {
                x: img.hot_x,
                y: img.hot_y,
            },
            hbmpDragImage: hbmp,
            crColorKey: COLORREF(0xFFFF_FFFF),
        };
        if let Err(e) = helper.InitializeFromBitmap(&shdi, data) {
            // Helper does not take ownership on failure; caller must release the bitmap.
            let _ = DeleteObject(hbmp.into());
            return Err(failed(e));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn ensure_file_list(
    data: &windows::Win32::System::Com::IDataObject,
    paths: &[std::path::PathBuf],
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
fn set_gtk_drag_icon(drag: &gtk::gdk::DragContext, img: &DecodedDragImage) -> bool {
    use gtk::cairo;
    use gtk::prelude::DragContextExtManual;
    let Ok(mut surface) = cairo::ImageSurface::create(
        cairo::Format::ARgb32,
        img.width as i32,
        img.height as i32,
    ) else {
        return false;
    };
    let stride = surface.stride() as usize;
    let row_bytes = (img.width as usize) * 4;
    if stride < row_bytes {
        return false;
    }
    {
        let Ok(mut data) = surface.data() else {
            return false;
        };
        for y in 0..(img.height as usize) {
            let src = &img.bgra[y * row_bytes..(y + 1) * row_bytes];
            let dst = &mut data[y * stride..y * stride + row_bytes];
            dst.copy_from_slice(src);
        }
    }
    surface.set_device_scale(img.scale, img.scale);
    surface.set_device_offset(-(img.hot_x as f64), -(img.hot_y as f64));
    drag.drag_set_icon_surface(&surface);
    true
}

#[cfg(target_os = "linux")]
fn start_on_main(
    window: &tauri::WebviewWindow,
    paths: &[std::path::PathBuf],
    drag_id: Option<String>,
    image: Option<DecodedDragImage>,
) -> FsResult<()> {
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
        emit_drag_ended(window, drag_id.as_deref(), false);
        return Ok(());
    }
    let targets = TargetList::new(&[TargetEntry::new("text/uri-list", TargetFlags::empty(), 0)]);
    let uris: Vec<_> = paths
        .iter()
        .map(crate::clipboard::file_uri)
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
    let icon_set = image.as_ref().is_some_and(|img| set_gtk_drag_icon(&drag, img));
    if !icon_set {
        drag.drag_set_icon_default();
    }
    let handlers = Rc::new(Cell::new(None));
    let end_handlers = Rc::clone(&handlers);
    let end_window = window.clone();
    let end = widget.connect_drag_end(move |widget, ctx| {
        if let Some((data, end)) = end_handlers.take() {
            widget.disconnect(data);
            widget.disconnect(end);
        }
        let accepted = ctx.selected_action() != DragAction::empty();
        emit_drag_ended(&end_window, drag_id.as_deref(), accepted);
    });
    handlers.set(Some((data, end)));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_base64_round_trip() {
        assert_eq!(decode_base64("AQID"), Some(vec![1, 2, 3]));
        assert_eq!(decode_base64("AQIDBA=="), Some(vec![1, 2, 3, 4]));
        assert_eq!(decode_base64("AQIDBAU="), Some(vec![1, 2, 3, 4, 5]));
        assert_eq!(decode_base64("bad!"), None);
        assert_eq!(decode_base64("AQ="), None);
        assert_eq!(decode_base64(""), None);
    }

    #[test]
    fn converts_rgba_to_premultiplied_bgra() {
        let out = rgba_to_premultiplied_bgra(&[255, 128, 0, 128, 10, 20, 30, 255, 255, 255, 255, 0]);
        assert_eq!(out, vec![0, 64, 128, 128, 30, 20, 10, 255, 0, 0, 0, 0]);
    }
}
