//! 「ショートカットを作成」: 項目と同じフォルダに、その項目へのショートカットを作る。
//!  - Windows: `.lnk`（`IShellLinkW`）。名前は `<名前> - ショートカット.lnk`。
//!  - Linux: シンボリックリンク。名前は `<名前> へのリンク`。UTF-8 でない名前は `<名前> - link`（後ろに UTF-8 の日本語を足すと、
//!    元の文字コードでは読めなくなる）。
//!  - それ以外（Android）: 作れない（`unsupported`）。
//!
//! 同じ名前があれば、` (2)`・` (3)` と番号を付ける。

use super::error::{FsError, FsResult};
use std::path::{Path, PathBuf};

/// 作るショートカットの名前（拡張子つき）。`taken` が真を返す名前は避けて、番号を付ける
pub fn shortcut_name(name: &str, windows: bool, taken: impl Fn(&str) -> bool) -> String {
    let (stem, ext) = if windows {
        (format!("{name} - ショートカット"), ".lnk")
    } else if super::name::is_escaped(name) {
        (format!("{name} - link"), "")
    } else {
        (format!("{name} へのリンク"), "")
    };
    let first = format!("{stem}{ext}");
    if !taken(&first) {
        return first;
    }
    (2..)
        .map(|n| format!("{stem} ({n}){ext}"))
        .find(|candidate| !taken(candidate))
        .expect("番号は尽きない")
}

/// `target` へのショートカットを、同じフォルダに作る。作ったもののパスを返す
pub fn create_shortcut(target: &Path) -> FsResult<PathBuf> {
    let parent = target.parent().ok_or_else(|| FsError::new("invalid", "ここにはショートカットを作れません"))?;
    // UTF-8 でない名前は印の形で組み立てて、元のバイトに戻して作る
    let name = super::name::wire(target.file_name().ok_or_else(|| FsError::new("invalid", "ここにはショートカットを作れません"))?);
    let at = |n: &str| super::name::os(n).map(|n| parent.join(n));
    let made = shortcut_name(&name, cfg!(windows), |n| at(n).is_some_and(|p| p.symlink_metadata().is_ok()));
    let made = at(&made).ok_or_else(|| FsError::new("invalid", "ここにはショートカットを作れません"))?;
    make(target, &made)?;
    Ok(made)
}

#[cfg(windows)]
fn make(target: &Path, made: &Path) -> FsResult<()> {
    use windows::core::{Interface, HSTRING};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    let fail = |e: windows::core::Error| FsError::new("io", format!("ショートカットを作れませんでした: {e}"));
    // SAFETY: COM を、このスレッドだけで使って閉じる。渡す文字列は、この呼び出しのあいだ生きている
    unsafe {
        // すでに別の形で初期化されていても（RPC_E_CHANGED_MODE）、そのまま使える
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = (|| -> windows::core::Result<()> {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            link.SetPath(&HSTRING::from(target.as_os_str()))?;
            if let Some(dir) = target.parent() {
                link.SetWorkingDirectory(&HSTRING::from(dir.as_os_str()))?;
            }
            let file: IPersistFile = link.cast()?;
            file.Save(&HSTRING::from(made.as_os_str()), true)
        })();
        if initialized {
            CoUninitialize();
        }
        result.map_err(fail)
    }
}

#[cfg(all(unix, not(target_os = "android")))]
fn make(target: &Path, made: &Path) -> FsResult<()> {
    std::os::unix::fs::symlink(target, made).map_err(|e| FsError::io(&e, made))
}

#[cfg(target_os = "android")]
fn make(_target: &Path, _made: &Path) -> FsResult<()> {
    Err(FsError::new("unsupported", "このデバイスでは、ショートカットを作れません"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 名前は_windows_では_lnk_linux_では_へのリンク() {
        assert_eq!(shortcut_name("memo.txt", true, |_| false), "memo.txt - ショートカット.lnk");
        assert_eq!(shortcut_name("docs", false, |_| false), "docs へのリンク");
        // UTF-8 でない名前には、どの文字コードでも同じバイトになる文字だけを足す
        let raw = super::super::name::from_bytes(b"\x83e.txt");
        assert_eq!(shortcut_name(&raw, false, |_| false), format!("{raw} - link"));
    }

    #[test]
    fn 同じ名前があれば_番号を付ける() {
        let taken = |n: &str| n == "docs へのリンク" || n == "docs へのリンク (2)";
        assert_eq!(shortcut_name("docs", false, taken), "docs へのリンク (3)");
        let taken = |n: &str| n == "a - ショートカット.lnk";
        assert_eq!(shortcut_name("a", true, taken), "a - ショートカット (2).lnk");
    }

    #[cfg(all(unix, not(target_os = "android")))]
    #[test]
    fn linux_では_同じフォルダにリンクができ_もう一度作ると番号が付く() {
        let t = tempfile::tempdir().unwrap();
        let file = t.path().join("a.txt");
        std::fs::write(&file, "x").unwrap();
        let first = create_shortcut(&file).unwrap();
        assert_eq!(first, t.path().join("a.txt へのリンク"));
        assert_eq!(std::fs::read_link(&first).unwrap(), file);
        let second = create_shortcut(&file).unwrap();
        assert_eq!(second, t.path().join("a.txt へのリンク (2)"));
    }

    #[test]
    fn ルートには作れない() {
        let root = if cfg!(windows) { Path::new("C:\\") } else { Path::new("/") };
        assert_eq!(create_shortcut(root).unwrap_err().code, "invalid");
    }
}
