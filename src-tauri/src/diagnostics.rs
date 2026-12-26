use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Manager};

// 許可したイベントだけを保存し、古いログは 1 世代だけ残す。
const LIMIT: u64 = 64 * 1024;
pub(crate) const CURRENT: &str = "diagnostics.log";
pub(crate) const PREVIOUS: &str = "diagnostics.previous.log";

fn now_ms() -> u128 {
    UNIX_EPOCH.elapsed().map_or(0, |d| d.as_millis())
}

fn lock(dir: &Path) -> io::Result<File> {
    fs::create_dir_all(dir)?;
    let f = OpenOptions::new().create(true).truncate(false).write(true).open(dir.join("diagnostics.lock"))?;
    // 複数の Fixplor が同じファイルに書くときも、切り替えと読み出しは重ねない。
    f.lock()?;
    Ok(f)
}

fn record(dir: &Path, event: &'static str, detail: u32) -> io::Result<()> {
    let _lock = lock(dir)?;
    let path = dir.join(CURRENT);
    let line = format!("{} {} {} {event} {detail}\n", now_ms(), env!("CARGO_PKG_VERSION"), std::process::id());
    if path.metadata().is_ok_and(|m| m.len() + line.len() as u64 > LIMIT) {
        fs::rename(&path, dir.join(PREVIOUS))?;
    }
    OpenOptions::new().create(true).append(true).open(path)?.write_all(line.as_bytes())
}

fn report(dir: &Path) -> io::Result<String> {
    let _lock = lock(dir)?;
    let mut out = format!("Fixplor 診断ログ\n版: {}\nOS: {} ({})\n\n時刻 (Unix ms) / 版 / プロセス / イベント / 値\n",
        env!("CARGO_PKG_VERSION"), std::env::consts::OS, std::env::consts::ARCH);
    for name in [PREVIOUS, CURRENT] {
        let file = match File::open(dir.join(name)) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        file.take(LIMIT).read_to_string(&mut out)?;
    }
    Ok(out)
}

/// The log folder of this run (`data::Locations`)
fn log_dir(app: &AppHandle) -> Result<PathBuf, String> {
    match app.try_state::<crate::data::Locations>() {
        Some(locations) => Ok(locations.logs.clone()),
        None => app.path().app_log_dir().map_err(|e| e.to_string()),
    }
}

pub fn startup(app: &AppHandle) {
    if let Ok(dir) = log_dir(app) {
        let _ = record(&dir, "native-startup", 0);
    }
}

/// 操作の失敗の原因。名前はコードで決めたもののみで、パスやエラーの本文は受け取らない
pub fn failure(app: &AppHandle, event: &'static str, code: u32) {
    if let Ok(dir) = log_dir(app) {
        let _ = record(&dir, event, code);
    }
}

fn ui_event(event: &str) -> Option<&'static str> {
    Some(match event {
        "startup" => "startup",
        "script-error" => "script-error",
        "unhandled-rejection" => "unhandled-rejection",
        "settings-close" => "settings-close",
        "settings-closed" => "settings-closed",
        "settings-frame" => "settings-frame",
        // Android のドラッグのカードの大きさ（src/lib/androidDrop.ts の SHADOW_METRICS）
        "drag-sdk" => "drag-sdk",
        "drag-density" => "drag-density",
        "drag-font-scale" => "drag-font-scale",
        "drag-view-width" => "drag-view-width",
        "drag-viewport-width" => "drag-viewport-width",
        "drag-dpr" => "drag-dpr",
        "drag-text-zoom" => "drag-text-zoom",
        "drag-row-text" => "drag-row-text",
        "drag-row-text-ratio" => "drag-row-text-ratio",
        "drag-row-icon" => "drag-row-icon",
        "drag-card-width" => "drag-card-width",
        "drag-card-height" => "drag-card-height",
        "drag-shadow-width" => "drag-shadow-width",
        "drag-shadow-height" => "drag-shadow-height",
        "drag-image" => "drag-image",
        _ => return None,
    })
}

#[tauri::command]
pub async fn ui_trace(app: AppHandle, event: String, detail: u32) {
    let (Some(event), Ok(dir)) = (ui_event(&event), log_dir(&app)) else { return };
    let _ = tauri::async_runtime::spawn_blocking(move || record(&dir, event, detail)).await;
}

#[tauri::command]
pub async fn diagnostics_report(app: AppHandle) -> Result<String, String> {
    let dir = log_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || report(&dir))
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

/// Windows・Linux はダウンロードフォルダに保存。Android は共有シートに渡す。
#[tauri::command]
pub async fn diagnostics_export(app: AppHandle) -> Result<(), String> {
    let text = diagnostics_report(app.clone()).await?;
    #[cfg(target_os = "android")]
    tauri::async_runtime::spawn_blocking(move || tauri_plugin_fixplor_storage::share_log(&text))
        .await.map_err(|e| e.to_string())??;
    #[cfg(not(target_os = "android"))]
    {
        use tauri_plugin_opener::OpenerExt;
        let downloads = app.path().download_dir().or_else(|_| app.path().home_dir().map(|dir| dir.join("Downloads")))
            .map_err(|e| e.to_string())?;
        let path = tauri::async_runtime::spawn_blocking(move || save(&downloads, &text))
            .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
        // 保存は完了しているので、一覧を開けなかった場合も保存失敗にはしない。
        let _ = app.opener().reveal_item_in_dir(path);
    }
    Ok(())
}

#[cfg(not(target_os = "android"))]
fn save(dir: &Path, text: &str) -> io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    let path = dir.join(format!("fixplor-log-{}-{}.txt", now_ms(), std::process::id()));
    let mut file = OpenOptions::new().write(true).create_new(true).open(&path)?;
    if let Err(e) = file.write_all(text.as_bytes()) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(e);
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 再起動しても記録を読み出せる() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        record(dir, "settings-close", 2).unwrap();
        record(dir, "native-startup", 0).unwrap();
        let text = report(dir).unwrap();
        assert!(text.find("settings-close 2").unwrap() < text.find("native-startup 0").unwrap());
        assert!(ui_event("C:\\private\\file.txt").is_none());
    }

    #[test]
    fn 上限を超えると直近二世代だけ残す() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        fs::write(dir.join(PREVIOUS), "discarded").unwrap();
        fs::write(dir.join(CURRENT), "x".repeat(LIMIT as usize)).unwrap();
        record(dir, "startup", 0).unwrap();
        let text = report(dir).unwrap();
        assert!(!text.contains("discarded"));
        assert!(text.contains(&"x".repeat(LIMIT as usize)));
        assert!(text.ends_with("startup 0\n"));
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn ダウンロードにレポートを保存する() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("Downloads");
        let path = save(&dir, "Fixplor 診断ログ\n").unwrap();
        assert_eq!(path.parent(), Some(dir.as_path()));
        assert_eq!(path.extension().unwrap(), "txt");
        assert_eq!(fs::read_to_string(path).unwrap(), "Fixplor 診断ログ\n");
    }
}
