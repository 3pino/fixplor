//! 「アプリを選んで開く」。
//!  - Linux: そのファイルの種類を開けるアプリの一覧を出し、選んだアプリで開く（GIO。`.desktop` の登録から）。
//!  - Windows: OS の「プログラムから開く」の画面を出す（アプリの一覧は OS が出す）。
//!  - それ以外（Android）: 使えない（`unsupported`）。

use super::error::FsResult;
use serde::Serialize;
use std::path::Path;

/// 選べるアプリ 1 つ。`id` は、開くときに渡す（Linux は `.desktop` の名前）
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OpenApp {
    pub id: String,
    pub name: String,
}

/// 選べるアプリの一覧。OS が選ぶ画面を出す環境（Windows）は None
#[cfg(target_os = "linux")]
pub fn open_with_apps(path: &Path) -> FsResult<Option<Vec<OpenApp>>> {
    use gtk::gio::{self, prelude::*};
    let (kind, _) = gio::content_type_guess(Some(path), &[]);
    let mut out: Vec<OpenApp> = Vec::new();
    for app in gio::AppInfo::all_for_type(&kind) {
        let Some(id) = app.id() else { continue };
        if !app.should_show() || out.iter().any(|a| a.id == id.as_str()) {
            continue;
        }
        out.push(OpenApp { id: id.to_string(), name: app.display_name().to_string() });
    }
    Ok(Some(out))
}

/// アプリで開く。`app` が None のときは、OS が選ぶ画面を出す（Windows）
#[cfg(target_os = "linux")]
pub fn open_with(path: &Path, app: Option<&str>) -> FsResult<()> {
    use super::error::FsError;
    use gtk::gio::{self, prelude::*};
    let id = app.ok_or_else(|| FsError::new("invalid", "アプリを選んでください"))?;
    let found = gio::AppInfo::all().into_iter().find(|a| a.id().is_some_and(|x| x.as_str() == id));
    let found = found.ok_or_else(|| FsError::new("not_found", format!("アプリが見つかりません: {id}")))?;
    found
        .launch(&[gio::File::for_path(path)], None::<&gio::AppLaunchContext>)
        .map_err(|e| FsError::new("io", format!("開けませんでした: {e}")))
}

#[cfg(windows)]
pub fn open_with_apps(_path: &Path) -> FsResult<Option<Vec<OpenApp>>> {
    Ok(None)
}

#[cfg(windows)]
pub fn open_with(path: &Path, _app: Option<&str>) -> FsResult<()> {
    use super::error::FsError;
    std::process::Command::new("rundll32.exe")
        .arg("shell32.dll,OpenAs_RunDLL")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|e| FsError::new("io", format!("開けませんでした: {e}")))
}

#[cfg(not(any(target_os = "linux", windows)))]
pub fn open_with_apps(_path: &Path) -> FsResult<Option<Vec<OpenApp>>> {
    Err(super::error::FsError::new("unsupported", "このデバイスでは、アプリを選んで開けません"))
}

#[cfg(not(any(target_os = "linux", windows)))]
pub fn open_with(_path: &Path, _app: Option<&str>) -> FsResult<()> {
    Err(super::error::FsError::new("unsupported", "このデバイスでは、アプリを選んで開けません"))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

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
