//! 「アプリを選択して開く」。
//!  - Linux: そのファイルの種類を開けるアプリの一覧を出し、選んだアプリで開く（GIO。`.desktop` の登録から）。
//!  - Windows: ファイルの種類に結び付いたアプリの一覧を出し、選んだアプリで開く（`openwith_win.rs`）。一覧が空のときは、OS の「プログラムから開く」の画面を出す。
//!  - それ以外（Android）: 使えない（`unsupported`）。

use super::error::FsResult;
use serde::Serialize;
use std::path::Path;

/// 選べるアプリ 1 つ。`id` は、開くときに渡す（Linux は `.desktop` の名前）
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OpenApp {
    pub id: String,
    pub name: String,
    /// アイコンのファイルのパス（見つからなければ省く）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

/// アイコンの PNG を置くファイル名。アイコンの場所（ファイルと番号）が同じなら同じ名前
#[cfg_attr(not(windows), allow(dead_code))]
pub fn icon_cache_name(file: &str, index: i32) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("{}\n{index}", file.to_lowercase()).as_bytes());
    let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("{hex}.png")
}

/// `GetDIBits` の BGRA を RGBA にする。色のビットマップにアルファが無い古いアイコン（すべてのアルファが 0）は、
/// マスク（黒＝見える、白＝透明）から透明度を作る
#[cfg_attr(not(windows), allow(dead_code))]
pub fn rgba_from_bgra(color: &[u8], mask: Option<&[u8]>) -> Vec<u8> {
    let (pixels, _) = color.as_chunks::<4>();
    let has_alpha = pixels.iter().any(|p| p[3] != 0);
    let mut out = Vec::with_capacity(color.len());
    for (i, p) in pixels.iter().enumerate() {
        let alpha = if has_alpha {
            p[3]
        } else {
            match mask.and_then(|m| m.get(i * 4)) {
                Some(&m) if m != 0 => 0,
                _ => 255,
            }
        };
        out.extend_from_slice(&[p[2], p[1], p[0], alpha]);
    }
    out
}

/// テーマのアイコン名から、アイコンのファイルを探す（`hicolor` と、よくあるテーマ。小さめの大きさから）。`/` を含む名前はパスとしてそのまま
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn find_icon(name: &str, data_dirs: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    find_in_themes(name, data_dirs, &["32x32", "48x48", "64x64", "24x24", "22x22", "16x16", "128x128", "256x256", "32", "48", "64", "24", "22", "16", "scalable"])
}

/// [`find_icon`] の、大きい絵から探すもの（一覧の .desktop のアイコン）
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn find_large_icon(name: &str, data_dirs: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    find_in_themes(name, data_dirs, &["128x128", "256x256", "96x96", "64x64", "128", "96", "64", "scalable", "512x512", "48x48", "48", "32x32", "32", "24x24", "22x22", "16x16"])
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn find_in_themes(name: &str, data_dirs: &[std::path::PathBuf], sizes: &[&str]) -> Option<std::path::PathBuf> {
    if name.contains('/') {
        let p = std::path::PathBuf::from(name);
        return p.is_file().then_some(p);
    }
    const THEMES: &[&str] = &["hicolor", "breeze", "Adwaita", "Papirus", "gnome", "elementary"];
    const EXTS: &[&str] = &["png", "svg"];
    for base in data_dirs {
        for theme in THEMES {
            for size in sizes {
                for ext in EXTS {
                    for p in [base.join("icons").join(theme).join(size).join("apps").join(format!("{name}.{ext}")), base.join("icons").join(theme).join("apps").join(size).join(format!("{name}.{ext}"))] {
                        if p.is_file() {
                            return Some(p);
                        }
                    }
                }
            }
        }
        for ext in ["png", "svg", "xpm"] {
            let p = base.join("pixmaps").join(format!("{name}.{ext}"));
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// アイコンを探すフォルダ（`XDG_DATA_HOME`・`XDG_DATA_DIRS`。無ければ既定）
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn data_dirs() -> Vec<std::path::PathBuf> {
    let home = std::env::var_os("XDG_DATA_HOME").map(std::path::PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".local/share")));
    let dirs = std::env::var("XDG_DATA_DIRS").unwrap_or_default();
    let dirs = if dirs.is_empty() { "/usr/local/share:/usr/share".to_string() } else { dirs };
    home.into_iter().chain(dirs.split(':').filter(|d| !d.is_empty()).map(std::path::PathBuf::from)).collect()
}

/// 選べるアプリの一覧。OS が選ぶ画面を出す環境（Windows）は None
#[cfg(target_os = "linux")]
pub fn open_with_apps(path: &Path) -> FsResult<Option<Vec<OpenApp>>> {
    use gtk::gio::{self, prelude::*};
    let (kind, _) = gio::content_type_guess(Some(path), &[][..]);
    let mut out: Vec<OpenApp> = Vec::new();
    let dirs = data_dirs();
    for app in gio::AppInfo::all_for_type(&kind) {
        let Some(id) = app.id() else { continue };
        if !app.should_show() || out.iter().any(|a| a.id == id.as_str()) {
            continue;
        }
        let icon = app.icon().and_then(|icon| icon_file(&icon, &dirs)).map(|p| p.to_string_lossy().into_owned());
        out.push(OpenApp { id: id.to_string(), name: app.display_name().to_string(), icon });
    }
    Ok(Some(out))
}

/// GIO のアイコン（テーマの名前か、ファイル）から、ファイルのパス
#[cfg(target_os = "linux")]
fn icon_file(icon: &gtk::gio::Icon, dirs: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    use gtk::gio::prelude::*;
    if let Some(file) = icon.downcast_ref::<gtk::gio::FileIcon>() {
        return file.file().path();
    }
    let themed = icon.downcast_ref::<gtk::gio::ThemedIcon>()?;
    themed.names().iter().find_map(|n| find_icon(n.as_str(), dirs))
}

/// アプリで開く。`app` が None のときは、OS が選ぶ画面を出す（Windows）
#[cfg(target_os = "linux")]
pub fn open_with(path: &Path, app: Option<&str>) -> FsResult<()> {
    use super::error::FsError;
    use gtk::gio::{self, prelude::*};
    let id = app.ok_or_else(|| FsError::new("invalid", "アプリを選択してください"))?;
    let found = gio::AppInfo::all().into_iter().find(|a| a.id().is_some_and(|x| x.as_str() == id));
    let found = found.ok_or_else(|| FsError::new("not_found", format!("アプリが見つかりません: {id}")))?;
    found
        .launch(&[gio::File::for_path(path)], Some(&crate::other_apps::launch_context()))
        .map_err(|e| FsError::new("io", format!("開けませんでした: {e}")))
}

#[cfg(windows)]
pub fn open_with_apps(path: &Path) -> FsResult<Option<Vec<OpenApp>>> {
    super::openwith_win::list(path)
}

#[cfg(windows)]
pub fn open_with(path: &Path, app: Option<&str>) -> FsResult<()> {
    let _ = open_with_or_fallback(path, app)?;
    Ok(())
}

/// Windows: アプリを選んでいればそのアプリで開く。選んでいない（一覧が空）ときは `SHOpenWithDialog` を開き、
/// キャンセル以外の失敗（選択肢がない実行ファイル・未対応形式など）時は呼び出し側で通常起動へフォールバックできるよう `Ok(true)` を返す
#[cfg(windows)]
pub fn open_with_or_fallback(path: &Path, app: Option<&str>) -> FsResult<bool> {
    if let Some(id) = app {
        super::openwith_win::open(path, id)?;
        return Ok(false);
    }
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::ERROR_CANCELLED;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{SHOpenWithDialog, OAIF_ALLOW_REGISTRATION, OAIF_EXEC, OPENASINFO};

    // 対になっていないサロゲートを持つ名前も、そのまま渡す
    let Some(units) = super::name::to_wide(&super::ops::normalize_trash_key(path, false)) else { return Ok(true) };
    let wide = HSTRING::from_wide(&units);
    // SAFETY: COM をこのスレッドで初期化し、呼び出しの間生存する HSTRING ポインターを渡す
    let hr = unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let info = OPENASINFO {
            pcszFile: PCWSTR(wide.as_ptr()),
            pcszClass: PCWSTR::null(),
            oaifInFlags: OAIF_ALLOW_REGISTRATION | OAIF_EXEC,
        };
        let res = SHOpenWithDialog(None, &info);
        if initialized {
            CoUninitialize();
        }
        res
    };
    match hr {
        Ok(()) => Ok(false),
        Err(e) if e.code() == ERROR_CANCELLED.to_hresult() => Ok(false),
        Err(_) => Ok(true),
    }
}

#[cfg(not(windows))]
pub fn open_with_or_fallback(path: &Path, app: Option<&str>) -> FsResult<bool> {
    open_with(path, app)?;
    Ok(false)
}

#[cfg(not(any(target_os = "linux", windows)))]
pub fn open_with_apps(_path: &Path) -> FsResult<Option<Vec<OpenApp>>> {
    Err(super::error::FsError::new("unsupported", "このデバイスでは、アプリを選択して開けません"))
}

#[cfg(not(any(target_os = "linux", windows)))]
pub fn open_with(_path: &Path, _app: Option<&str>) -> FsResult<()> {
    Err(super::error::FsError::new("unsupported", "このデバイスでは、アプリを選択して開けません"))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn アイコンは_名前から_テーマのフォルダを探して見つける() {
        let t = tempfile::tempdir().unwrap();
        let base = t.path().to_path_buf();
        let dir = base.join("icons/hicolor/48x48/apps");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("editor.png"), b"x").unwrap();
        std::fs::create_dir_all(base.join("pixmaps")).unwrap();
        std::fs::write(base.join("pixmaps").join("old.xpm"), b"x").unwrap();
        let dirs = vec![base.clone()];
        assert_eq!(find_icon("editor", &dirs), Some(dir.join("editor.png")));
        assert_eq!(find_icon("old", &dirs), Some(base.join("pixmaps").join("old.xpm")));
        assert_eq!(find_icon("none", &dirs), None);
        assert_eq!(find_icon(dir.join("editor.png").to_str().unwrap(), &[]), Some(dir.join("editor.png")));
    }

    #[test]
    fn アイコンは_色の並びを直し_アルファが無いときはマスクを使う() {
        // アルファあり: そのまま
        assert_eq!(rgba_from_bgra(&[1, 2, 3, 200], None), vec![3, 2, 1, 200]);
        // アルファがすべて 0: マスクが黒（0）なら見える、白なら透明
        let color = [1, 2, 3, 0, 4, 5, 6, 0];
        let mask = [0, 0, 0, 0, 255, 255, 255, 0];
        assert_eq!(rgba_from_bgra(&color, Some(&mask)), vec![3, 2, 1, 255, 6, 5, 4, 0]);
        assert_eq!(rgba_from_bgra(&color, None), vec![3, 2, 1, 255, 6, 5, 4, 255]);
    }

    #[test]
    fn アイコンのファイル名は_場所が同じなら同じ() {
        let a = icon_cache_name(r"C:\Windows\System32\notepad.exe", 0);
        assert_eq!(a, icon_cache_name(r"c:\windows\system32\NOTEPAD.EXE", 0));
        assert_ne!(a, icon_cache_name(r"C:\Windows\System32\notepad.exe", 1));
        assert!(a.ends_with(".png") && a.len() == 16 + 4);
    }

    #[test]
    fn 一覧は_重ならない() {
        let apps = open_with_apps(Path::new("/tmp/a.txt")).unwrap().unwrap();
        let mut ids: Vec<&str> = apps.iter().map(|a| a.id.as_str()).collect();
        let n = ids.len();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), n);
    }

    #[test]
    fn 無いアプリは_見つからない() {
        let err = open_with(Path::new("/tmp/a.txt"), Some("no-such-app-fixplor.desktop")).unwrap_err();
        assert_eq!(err.code, "not_found");
        assert_eq!(open_with(Path::new("/tmp/a.txt"), None).unwrap_err().code, "invalid");
    }
}
