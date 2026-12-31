//! Windows: 「アプリを選択して開く」の一覧。シェルが持つ「ファイルの種類に結び付いたアプリ」（`SHAssocEnumHandlers`）を集めて、
//! 名前とアイコンを Linux と同じ形（`OpenApp`）で返し、選んだアプリでファイルを開く（`IAssocHandler::Invoke`）。
//! 一覧が空のとき・拡張子が無いときは None を返し、OS の「プログラムから開く」の画面（`SHOpenWithDialog`）に任せる。
//!
//! アイコンは、アプリのアイコン（HICON）を PNG にして一時フォルダへ置き、そのパスを返す（Linux と同じく、画面は asset の URL で読む）。

use super::error::{FsError, FsResult};
use super::openwith::{icon_cache_name, rgba_from_bgra, OpenApp};
use std::path::{Path, PathBuf};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
};
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, IDataObject, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
use windows::Win32::UI::Shell::{
    IAssocHandler, IShellItem, SHAssocEnumHandlers, SHCreateItemFromParsingName, SHDefExtractIconW, ASSOC_FILTER_RECOMMENDED, BHID_DataObject,
};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

/// アイコンの大きさ（画面の一覧は 16〜20px で出す。大きめに作って縮める）
const ICON_SIZE: u32 = 32;

/// このスレッドで COM を使う間だけ初期化する
pub(super) struct Com(bool);
impl Com {
    pub(super) fn init() -> Self {
        // SAFETY: 同じスレッドで、drop のときに対で終わらせる
        Com(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok() })
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: init が成功したときだけ
            unsafe { CoUninitialize() };
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// The path the shell takes (no `\\?\`), ending with 0. An unpaired surrogate stays as it is in the name
fn shell_path(path: &Path) -> FsResult<Vec<u16>> {
    let units = super::name::to_wide(&super::ops::normalize_trash_key(path, false)).ok_or_else(|| FsError::new("bad_name", "この名前は、このデバイスでは扱えません"))?;
    Ok(units.into_iter().chain(std::iter::once(0)).collect())
}

/// COM が確保した文字列を、Rust の文字列にして解放する
fn take(p: PWSTR) -> String {
    if p.is_null() {
        return String::new();
    }
    // SAFETY: シェルが返した、0 終わりの文字列。読んだあとに CoTaskMemFree で返す
    unsafe {
        let s = p.to_string().unwrap_or_default();
        CoTaskMemFree(Some(p.0 as *const _));
        s
    }
}

fn handlers(ext: &str) -> Vec<IAssocHandler> {
    let ext = wide(ext);
    // SAFETY: ext は 0 終わりで、呼び出しの間生きている
    let Ok(list) = (unsafe { SHAssocEnumHandlers(PCWSTR(ext.as_ptr()), ASSOC_FILTER_RECOMMENDED) }) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    loop {
        let mut one: [Option<IAssocHandler>; 1] = [None];
        let mut got = 0u32;
        // SAFETY: one は 1 要素で、got に取れた数が入る
        let ok = unsafe { list.Next(&mut one, Some(&mut got)) }.is_ok();
        match one[0].take() {
            Some(h) if ok && got > 0 => out.push(h),
            _ => break,
        }
    }
    out
}

fn extension(path: &Path) -> Option<String> {
    path.extension().map(|e| format!(".{}", e.to_string_lossy()))
}

fn handler_id(h: &IAssocHandler) -> String {
    // SAFETY: COM の呼び出し。返った文字列は take が解放する
    unsafe { h.GetName() }.map(take).unwrap_or_default()
}

/// 選べるアプリの一覧。無ければ None（OS の画面に任せる）
pub fn list(path: &Path) -> FsResult<Option<Vec<OpenApp>>> {
    let Some(ext) = extension(path) else { return Ok(None) };
    let _com = Com::init();
    let mut apps: Vec<OpenApp> = Vec::new();
    for h in handlers(&ext) {
        let id = handler_id(&h);
        // SAFETY: COM の呼び出し
        let name = unsafe { h.GetUIName() }.map(take).unwrap_or_default();
        if id.is_empty() || name.is_empty() || apps.iter().any(|a| a.id == id) {
            continue;
        }
        let icon = icon_png(&h).map(|p| p.to_string_lossy().into_owned());
        apps.push(OpenApp { id, name, icon });
    }
    Ok(if apps.is_empty() { None } else { Some(apps) })
}

/// 選んだアプリでファイルを開く
pub fn open(path: &Path, id: &str) -> FsResult<()> {
    let ext = extension(path).ok_or_else(|| FsError::new("not_found", "アプリが見つかりません"))?;
    let _com = Com::init();
    let handler = handlers(&ext).into_iter().find(|h| handler_id(h) == id).ok_or_else(|| FsError::new("not_found", format!("アプリが見つかりません: {id}")))?;
    let wide_path = shell_path(path)?;
    let io = |e: windows::core::Error| FsError::new("io", format!("開けませんでした: {e}"));
    // SAFETY: wide_path は 0 終わり。取り出したインターフェースは、この関数の中で使い終える
    unsafe {
        let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(wide_path.as_ptr()), None).map_err(io)?;
        let data: IDataObject = item.BindToHandler(None, &BHID_DataObject).map_err(io)?;
        handler.Invoke(&data).map_err(io)
    }
}

/// アプリのアイコンを PNG にして置く（すでにあれば使い回す）
fn icon_png(h: &IAssocHandler) -> Option<PathBuf> {
    let mut loc = PWSTR::null();
    let mut index = 0i32;
    // SAFETY: loc と index に、アイコンの場所が入る
    unsafe { h.GetIconLocation(&mut loc, &mut index) }.ok()?;
    let file = expand(&take(loc));
    if file.is_empty() {
        return None;
    }
    let dir = std::env::temp_dir().join("fixplor-openwith-icons");
    let png = dir.join(icon_cache_name(&file, index));
    if png.is_file() {
        return Some(png);
    }
    let (w, h_, rgba) = icon_pixels(&file, index, ICON_SIZE)?;
    std::fs::create_dir_all(&dir).ok()?;
    let tmp = png.with_extension("tmp");
    let out = std::fs::File::create(&tmp).ok()?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(out), w, h_);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().ok()?.write_image_data(&rgba).ok()?;
    std::fs::rename(&tmp, &png).ok()?;
    Some(png)
}

/// `%SystemRoot%` などの環境変数を展開する
pub(super) fn expand(s: &str) -> String {
    let src = wide(s);
    // SAFETY: src は 0 終わり。必要な長さを先に聞いてから、その長さで受ける
    unsafe {
        let n = ExpandEnvironmentStringsW(PCWSTR(src.as_ptr()), None) as usize;
        if n == 0 {
            return s.to_string();
        }
        let mut buf = vec![0u16; n];
        let m = ExpandEnvironmentStringsW(PCWSTR(src.as_ptr()), Some(&mut buf)) as usize;
        String::from_utf16_lossy(&buf[..m.saturating_sub(1).min(buf.len())])
    }
}

/// ファイルの中のアイコンを、1 辺が `size` の RGBA の画素にする
pub(super) fn icon_pixels(file: &str, index: i32, size: u32) -> Option<(u32, u32, Vec<u8>)> {
    let path = wide(file);
    let mut large = HICON::default();
    // SAFETY: large に HICON が入る。使い終えたら DestroyIcon する
    let hr = unsafe { SHDefExtractIconW(PCWSTR(path.as_ptr()), index, 0, Some(&mut large), None, size) };
    if hr.is_err() || large.is_invalid() {
        return None;
    }
    let pixels = unsafe { hicon_rgba(large) };
    // SAFETY: 上で取ったアイコン
    let _ = unsafe { DestroyIcon(large) };
    pixels
}

/// # Safety
/// `icon` は有効な HICON
unsafe fn hicon_rgba(icon: HICON) -> Option<(u32, u32, Vec<u8>)> {
    let mut info = ICONINFO::default();
    GetIconInfo(icon, &mut info).ok()?;
    let result = (|| {
        let mut bm = BITMAP::default();
        if GetObjectW(HGDIOBJ(info.hbmColor.0), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _)) == 0 {
            return None;
        }
        let (w, h) = (bm.bmWidth as u32, bm.bmHeight as u32);
        if w == 0 || h == 0 {
            return None;
        }
        let dc = GetDC(None::<HWND>);
        let color = dib_bgra(dc, info.hbmColor, w, h);
        let mask = dib_bgra(dc, info.hbmMask, w, h);
        ReleaseDC(None::<HWND>, dc);
        Some((w, h, rgba_from_bgra(&color?, mask.as_deref())))
    })();
    let _ = DeleteObject(HGDIOBJ(info.hbmColor.0));
    let _ = DeleteObject(HGDIOBJ(info.hbmMask.0));
    result
}

/// ビットマップを、上の行から順の 32 ビット BGRA で読む
unsafe fn dib_bgra(dc: windows::Win32::Graphics::Gdi::HDC, bitmap: windows::Win32::Graphics::Gdi::HBITMAP, w: u32, h: u32) -> Option<Vec<u8>> {
    if bitmap.is_invalid() {
        return None;
    }
    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w as i32,
            biHeight: -(h as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut buf = vec![0u8; (w * h * 4) as usize];
    let lines = GetDIBits(dc, bitmap, 0, h, Some(buf.as_mut_ptr() as *mut _), &mut bmi, DIB_RGB_COLORS);
    (lines != 0).then_some(buf)
}
