//! Fixplor's side of the shared diagnostic log (3pino/tauri-kit `tauri-plugin-diag`, app-kit-web `diag`): what may
//! be written, where a report goes, and the log that older versions wrote. The screen, the files, the report and
//! the upload are the shared parts'.
//!
//! No file or folder name or path, search word, host or user name, password or key may get into the log or the
//! report. So only the lines that [`allowed`] builds are written, and whatever else the page or a library asks to
//! write is dropped. Panics and Android crashes are recorded without message, place or stack.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_diag::{diag_log, DiagConfig, DiagHandle, ExtraLog};

const VERSION: &str = env!("CARGO_PKG_VERSION");
/// What versions before the shared log wrote. In the report, line by line; emptied by the delete button
const CURRENT: &str = "diagnostics.log";
const PREVIOUS: &str = "diagnostics.previous.log";
const OLD_LIMIT: usize = 64 * 1024;

/// Fixplor's events. Each is written with one number
const EVENTS: &[&str] = &[
    "native-startup", "startup", "settings-close", "settings-closed", "settings-frame",
    // the drag card on Android (`SHADOW_METRICS` in src/lib/androidDrop.ts)
    "drag-sdk", "drag-density", "drag-font-scale", "drag-view-width", "drag-viewport-width", "drag-dpr", "drag-text-zoom",
    "drag-row-text", "drag-row-text-ratio", "drag-row-icon", "drag-card-width", "drag-card-height", "drag-shadow-width",
    "drag-shadow-height", "drag-image",
    // the move of the data (data/)
    "data-no-home", "data-moved", "data-move-failed", "data-take-over-failed", "data-taken-over", "data-record-unreadable",
    "data-kept-backup",
    // the NTFS index service (fs/ntfs_service/)
    "ntfs-unsupported", "ntfs-msi-identity", "ntfs-msi-open", "ntfs-msi-location", "ntfs-msi-moved", "ntfs-msi-mismatch",
    "ntfs-msi-missing", "ntfs-system-dir", "ntfs-msiexec-launch", "ntfs-msiexec", "ntfs-sc-launch", "ntfs-sc-wait", "ntfs-sc",
];

/// The fixed lines of `installDiagCapture`, besides `script-error line=N`
const PAGE_LINES: &[&str] = &[
    "unhandled-rejection", "visibility=visible", "visibility=hidden", "freeze", "resume", "pagehide persisted=true",
    "pagehide persisted=false", "online", "offline",
];

/// The line to write, built again from the parts of what is asked for; `None` to drop it
fn allowed(message: &str) -> Option<String> {
    // Tells apart the same event happening again: the plugin collapses identical lines into a count
    static SERIAL: AtomicU64 = AtomicU64::new(1);
    if let Some(line) = PAGE_LINES.iter().find(|line| **line == message) {
        return Some(format!("{line} v{VERSION}"));
    }
    if let Some(line) = message.strip_prefix("script-error line=") {
        return Some(format!("script-error line={} v{VERSION}", line.parse::<u32>().ok()?));
    }
    if let Some(count) = message.strip_prefix("suppressed ").and_then(|m| m.strip_suffix(" repeated or excessive log lines")) {
        return Some(format!("suppressed {} repeated or excessive log lines v{VERSION}", count.parse::<u32>().ok()?));
    }
    let (event, number) = message.split_once(' ')?;
    let event = EVENTS.iter().find(|e| **e == event)?;
    let number: u32 = number.parse().ok()?;
    Some(format!("{event} {number} v{VERSION} #{}", SERIAL.fetch_add(1, Ordering::Relaxed)))
}

/// The files of a log folder that the move of the data takes along (data/mod.rs)
pub(crate) fn is_log_file(name: &str) -> bool {
    [CURRENT, PREVIOUS, diag_log::CRASH_LOG_FILE].contains(&name) || (name.starts_with("p-") && name.ends_with(".log"))
}

/// `<unix ms> <version> <process id> <event> <number>`, the line of older versions
fn is_old_line(line: &str) -> bool {
    let parts: Vec<&str> = line.split(' ').collect();
    let [time, version, process, event, number] = parts[..] else { return false };
    time.parse::<u64>().is_ok()
        && version.starts_with(|c: char| c.is_ascii_digit())
        && version.chars().all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
        && process.parse::<u32>().is_ok()
        && EVENTS.contains(&event)
        && number.parse::<u32>().is_ok()
}

/// The report section with the older versions' lines. Anything that is not such a line is left out
fn old_log(dir: &Path) -> Option<ExtraLog> {
    let mut content = String::new();
    for name in [PREVIOUS, CURRENT] {
        let text = diag_log::read_file_tail(&dir.join(name), OLD_LIMIT).unwrap_or_default();
        for line in text.lines().filter(|line| is_old_line(line)) {
            content.push_str(line);
            content.push('\n');
        }
    }
    (!content.is_empty()).then(|| ExtraLog::Inline { title: "old_log".into(), content, max_bytes: None })
}

/// Emptied, not removed: the move of the data copies a file that is missing
fn clear_old_log(dir: &Path) {
    for name in [PREVIOUS, CURRENT] {
        let path = dir.join(name);
        if path.symlink_metadata().is_ok_and(|m| m.is_file()) {
            let _ = std::fs::write(path, "");
        }
    }
}

/// The log folder of this run (`data::Locations`: the old one while the data stays in the old folders)
fn run_logs<R: Runtime>(app: &AppHandle<R>, fallback: Option<&Path>) -> Option<PathBuf> {
    app.try_state::<crate::data::Locations>().map(|l| l.logs.clone()).or_else(|| fallback.map(Path::to_path_buf))
}

/// `logs`: the log folder where it is known before the app starts (desktop). Without it the plugin uses the
/// unified `logs/`, which is also where its Android parts always write
fn config<R: Runtime>(logs: Option<PathBuf>) -> DiagConfig<R> {
    let config = DiagConfig::new("fixplor", "Fixplor", VERSION)
        .multi_process(true)
        .strip_crash_body(true)
        .write_filter(|_, _, message| allowed(message).map(|line| ("fixplor".to_string(), line)))
        // The address pinohub has (desktop: its settings file, Android: asked of the app)
        .server_url(|ctx| tauri_plugin_pinohub::get_server(ctx.app).ok().map(|s| s.url).filter(|url| !url.is_empty()))
        .extra_logs(|ctx| run_logs(ctx.app, ctx.logs_dir).and_then(|dir| old_log(&dir)).into_iter().collect())
        .clear_extra(|ctx| {
            if let Some(dir) = run_logs(ctx.app, ctx.logs_dir) {
                clear_old_log(&dir);
            }
        })
        .open_saved(|path| tauri_plugin_opener::reveal_item_in_dir(path).map_err(|e| e.to_string()));
    match logs {
        Some(dir) => config.logs_dir_override(dir),
        None => config,
    }
}

pub fn plugin<R: Runtime>(logs: Option<PathBuf>) -> TauriPlugin<R> {
    tauri_plugin_diag::init(config(logs))
}

/// Writes one of [`EVENTS`]. The name is fixed in the code and the value is a number: no path or error text
pub fn record<R: Runtime>(app: &AppHandle<R>, event: &'static str, number: u32) {
    if let Some(diag) = app.try_state::<DiagHandle>() {
        diag.info("fixplor", &format!("{event} {number}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri_plugin_diag::diag_log::{LogSource, ReportInput, ReportMeta};
    use std::fs;
    use std::sync::Arc;
    use std::time::Duration;
    use tauri_plugin_diag::writer::BackgroundWriter;
    use tauri_plugin_diag::{Level, RateLimitConfig};

    /// What must never be in the log or the report
    const PRIVATE: &[&str] = &[
        "C:\\Users\\taro\\Documents\\秘密.xlsx",
        "/home/taro/secret.txt",
        "smb://nas.example/share/",
        "startup 0 /home/taro",
        "startup secret.txt",
        "settings-close nas.example",
        "script-error line=3 /home/taro/a.js",
        "unhandled-rejection: password=hunter2",
        "visibility=hidden taro",
        "suppressed taro repeated or excessive log lines",
        "data-moved 0 -----BEGIN OPENSSH PRIVATE KEY-----",
    ];

    fn report(dir: &Path, extra: Vec<ExtraLog>) -> String {
        let mut input = ReportInput::new(ReportMeta::new("fixplor", "Fixplor", VERSION, "linux", "linux x86_64"));
        input.logs_dir = Some(dir.to_path_buf());
        input.log_source = LogSource::MultiProcess { dir: dir.to_path_buf(), max_bytes: 64 * 1024 };
        input.extra_logs = extra;
        diag_log::build_report(input).unwrap().text
    }

    #[test]
    fn only_the_listed_lines_reach_the_report() {
        let tmp = tempfile::tempdir().unwrap();
        let config = config::<tauri::Wry>(None);
        let writer = BackgroundWriter::spawn(Some(tmp.path().to_path_buf()), config.multi_process, RateLimitConfig::default(), config.write_filter.clone());
        for message in PRIVATE {
            writer.enqueue(Level::Error, "ui", message);
        }
        writer.enqueue(Level::Info, "/home/taro", "native-startup 0");
        // The same event again is its own line, not a count
        writer.enqueue(Level::Info, "ui", "settings-close 2");
        writer.enqueue(Level::Info, "ui", "settings-close 2");
        writer.enqueue(Level::Info, "fixplor", "ntfs-msiexec 4294967295");
        writer.enqueue(Level::Error, "ui", "script-error line=12");
        writer.enqueue(Level::Info, "lifecycle", "visibility=hidden");
        writer.flush(Duration::from_secs(10));

        let text = report(tmp.path(), Vec::new());
        for private in ["taro", "秘密", "secret", "nas.example", "hunter2", "PRIVATE KEY"] {
            assert!(!text.contains(private), "{private}: {text}");
        }
        for line in ["native-startup 0 v", "ntfs-msiexec 4294967295 v", "script-error line=12 v", "visibility=hidden v"] {
            assert!(text.contains(line), "{line}: {text}");
        }
        assert_eq!(text.matches("settings-close 2 v").count(), 2, "{text}");
    }

    #[test]
    fn every_event_the_app_writes_is_listed() {
        fn quoted_after<'a>(source: &'a str, before: &'a str) -> impl Iterator<Item = &'a str> {
            source.split(before).skip(1).map(move |rest| rest.split(['"', '\'']).next().unwrap())
        }
        let sources = [
            (include_str!("data/mod.rs"), "events.push((\""),
            (include_str!("data/mod.rs"), "old(vec![(\""),
            (include_str!("data/takeover.rs"), "events.push((\""),
            (include_str!("fs/ntfs_service.rs"), "ActionError::new(\""),
            (include_str!("fs/ntfs_service/installer.rs"), "ActionError::new(\""),
            (include_str!("lib.rs"), "diagnostics::record(app.handle(), \""),
            (include_str!("../../src/App.svelte"), "uiTrace('"),
            (include_str!("../../src/lib/uiTrace.ts"), "uiTrace('"),
        ];
        for (source, before) in sources {
            let names: Vec<_> = quoted_after(source, before).collect();
            assert!(!names.is_empty(), "{before}");
            for name in names {
                assert!(EVENTS.contains(&name), "{name}");
            }
        }
        let drag = include_str!("../../src/lib/androidDrop.ts").split_once("const SHADOW_METRICS = [").unwrap().1;
        let names: Vec<_> = drag.split_once(']').unwrap().0.split('\'').skip(1).step_by(2).collect();
        assert_eq!(names.len(), 15);
        for name in names {
            assert!(EVENTS.contains(&format!("drag-{name}").as_str()), "{name}");
        }
    }

    #[test]
    fn crashes_are_recorded_without_their_text() {
        let config = config::<tauri::Wry>(None);
        assert!(config.strip_crash_body);
        assert!(config.install_panic_hook && config.install_android_crash_handler);
        assert!(config.multi_process);
        assert_eq!(config.logs_dir_override, None);
        let dir = PathBuf::from("logs");
        assert_eq!(super::config::<tauri::Wry>(Some(dir.clone())).logs_dir_override, Some(dir));
    }

    #[test]
    fn the_log_of_older_versions_is_in_the_report_line_by_line_until_deleted() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        assert!(old_log(dir).is_none());
        fs::write(dir.join(PREVIOUS), "1700000000000 0.1.77-beta.6 41 data-move-failed 0\n").unwrap();
        fs::write(dir.join(CURRENT), "1700000000001 0.1.77-beta.7 42 native-startup 0\n/home/taro/secret.txt\n1700000000002 0.1.77-beta.7 42 opened 0\n1700000000003 taro 42 startup 0\n").unwrap();
        let text = report(dir, old_log(dir).into_iter().collect());
        assert!(text.find("data-move-failed 0").unwrap() < text.find("native-startup 0").unwrap(), "{text}");
        assert!(!text.contains("taro") && !text.contains("opened"), "{text}");

        clear_old_log(dir);
        assert!(old_log(dir).is_none());
        assert!(dir.join(CURRENT).exists() && dir.join(PREVIOUS).exists());
    }
}
