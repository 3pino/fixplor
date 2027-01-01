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
/// The page's errors as those versions named them. The shared log writes them in another form
const OLD_PAGE_EVENTS: &[&str] = &["script-error", "unhandled-rejection"];

/// Fixplor's events. Each is written with one number
const EVENTS: &[&str] = &[
    "native-startup", "startup", "settings-close", "settings-closed", "settings-frame",
    // the drag card on Android (`SHADOW_METRICS` in src/lib/androidDrop.ts)
    "drag-sdk", "drag-density", "drag-font-scale", "drag-view-width", "drag-viewport-width", "drag-dpr", "drag-text-zoom",
    "drag-row-text", "drag-row-text-ratio", "drag-row-icon", "drag-card-width", "drag-card-height", "drag-shadow-width",
    "drag-shadow-height", "drag-image",
    // a drag of items on the PC (`ExplorerHost.dragTrace`, drag_out.rs)
    "drag-os", "drag-page", "drag-end", "drag-failed", "drag-fetch", "drag-target",
    // the move of the data (data/)
    "data-no-home", "data-moved", "data-move-failed", "data-take-over-failed", "data-taken-over", "data-record-unreadable",
    "data-kept-backup", "data-app-folder-left",
    // the removal of the old folders (data/cleanup.rs)
    "data-old-removed", "data-old-failed",
    // the NTFS index service (fs/ntfs_service/)
    "ntfs-unsupported", "ntfs-msi-identity", "ntfs-msi-open", "ntfs-msi-location", "ntfs-msi-moved", "ntfs-msi-mismatch",
    "ntfs-msi-missing", "ntfs-system-dir", "ntfs-msiexec-launch", "ntfs-msiexec", "ntfs-sc-launch", "ntfs-sc-wait", "ntfs-sc",
];

// `UPDATE_STAGES` and `UPDATE_FAILURE_KINDS` of app-kit-web's `updater`, which writes a line for a failed update
const UPDATE_STAGES: &[&str] = &["check", "download", "install"];
const UPDATE_KINDS: &[&str] = &[
    "network", "http", "no_release", "bad_response", "no_platform", "signature", "package", "install", "disk", "os",
    "save", "other",
];

/// `stage=… kind=… [status=…] [code=…]`, built again from the listed words and numbers
fn update_failure(fields: &str) -> Option<String> {
    let mut fields = fields.split(' ');
    let mut word = |name: &str, list: &[&'static str]| {
        let value = fields.next()?.strip_prefix(name)?;
        list.iter().find(|w| **w == value).copied()
    };
    let stage = word("stage=", UPDATE_STAGES)?;
    let kind = word("kind=", UPDATE_KINDS)?;
    let mut line = format!("update-failed stage={stage} kind={kind}");
    for field in fields {
        match field.split_once('=')? {
            ("status", number) => line += &format!(" status={}", number.parse::<u16>().ok()?),
            ("code", number) => line += &format!(" code={}", number.parse::<i32>().ok()?),
            _ => return None,
        }
    }
    Some(line)
}

/// The line to write, built again from the parts of what is asked for; `None` to drop it
fn allowed(message: &str) -> Option<String> {
    // Tells apart the same event happening again: the plugin collapses identical lines into a count.
    // The page's errors are left to be collapsed, so that a repeating one does not push the rest out
    static SERIAL: AtomicU64 = AtomicU64::new(1);
    // All the processes write one file, so each line says which one it is from
    let from = format!("v{VERSION} pid={}", std::process::id());
    // The lines of `installDiagCapture` in allowlist mode
    if message == "unhandled-rejection" {
        return Some(format!("{message} {from}"));
    }
    if let Some(line) = message.strip_prefix("script-error line=") {
        return Some(format!("script-error line={} {from}", line.parse::<u32>().ok()?));
    }
    if let Some(count) = message.strip_prefix("suppressed ").and_then(|m| m.strip_suffix(" repeated or excessive log lines")) {
        return Some(format!("suppressed {} repeated or excessive log lines {from}", count.parse::<u32>().ok()?));
    }
    if let Some(fields) = message.strip_prefix("update-failed ") {
        return Some(format!("{} {from} #{}", update_failure(fields)?, SERIAL.fetch_add(1, Ordering::Relaxed)));
    }
    let (event, number) = message.split_once(' ')?;
    let event = EVENTS.iter().find(|e| **e == event)?;
    let number: u32 = number.parse().ok()?;
    Some(format!("{event} {number} {from} #{}", SERIAL.fetch_add(1, Ordering::Relaxed)))
}

pub(crate) fn is_log_file(name: &str) -> bool {
    [CURRENT, PREVIOUS, diag_log::APP_LOG_FILE, diag_log::APP_LOG_PREV_FILE, diag_log::CRASH_LOG_FILE].contains(&name)
}

/// `<unix ms> <version> <process id> <event> <number>`, the line of older versions
fn is_old_line(line: &str) -> bool {
    let parts: Vec<&str> = line.split(' ').collect();
    let [time, version, process, event, number] = parts[..] else { return false };
    time.parse::<u64>().is_ok()
        && version.starts_with(|c: char| c.is_ascii_digit())
        && version.chars().all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
        && process.parse::<u32>().is_ok()
        && (EVENTS.contains(&event) || OLD_PAGE_EVENTS.contains(&event))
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
        // One file for all the processes (`app.log` and `app.1.log`, 512 KiB each, taken in turns with `app.lock`):
        // a file for each process would keep the last 40 starts only
        .multi_process(false)
        .strip_crash_body(true)
        .write_filter(|_, _, message| allowed(message).map(|line| ("fixplor".to_string(), line)))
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
    use std::collections::HashSet;
    use std::fs;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};
    use tauri_plugin_diag::diag_log::{LogSource, ReportInput, ReportMeta, SingleProcessLog};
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
        "unhandled rejection: taro",
        "suppressed taro repeated or excessive log lines",
        "data-moved 0 -----BEGIN OPENSSH PRIVATE KEY-----",
        // the URLs a video is played from
        "fixdav://localhost/nas/movie.mp4",
        "http://127.0.0.1:41234/8f3a0c1d2e4b5a69",
        "script-error line=0 fixdav://localhost/nas/movie.mp4",
        "update-failed stage=check kind=taro",
        "update-failed stage=check kind=network https://nas.example/latest.json",
        "update-failed stage=install kind=os code=/home/taro",
    ];

    fn report(dir: &Path, extra: Vec<ExtraLog>) -> String {
        let mut input = ReportInput::new(ReportMeta::new("fixplor", "Fixplor", VERSION, "linux", "linux x86_64"));
        input.logs_dir = Some(dir.to_path_buf());
        input.log_source = LogSource::SingleProcess { dir: dir.to_path_buf(), max_bytes: 64 * 1024 };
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
        writer.enqueue(Level::Error, "ui", "unhandled-rejection");
        writer.enqueue(Level::Warn, "update", "update-failed stage=download kind=http status=500");
        writer.enqueue(Level::Warn, "update", "update-failed stage=install kind=os code=-5");
        writer.flush(Duration::from_secs(10));

        let text = report(tmp.path(), Vec::new());
        for private in ["taro", "秘密", "secret", "nas.example", "hunter2", "PRIVATE KEY", "fixdav", "127.0.0.1", "movie"] {
            assert!(!text.contains(private), "{private}: {text}");
        }
        for line in [
            "native-startup 0 v",
            "ntfs-msiexec 4294967295 v",
            "script-error line=12 v",
            "unhandled-rejection v",
            "update-failed stage=download kind=http status=500 v",
            "update-failed stage=install kind=os code=-5 v",
        ] {
            assert!(text.contains(line), "{line}: {text}");
        }
        assert_eq!(text.matches("settings-close 2 v").count(), 2, "{text}");
        // Every line says which process wrote it
        let pid = format!(" pid={}", std::process::id());
        assert_eq!(text.matches(&pid).count(), 8, "{text}");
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
            (include_str!("data/cleanup.rs"), "events.push((\""),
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
        assert!(!config.multi_process);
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
        fs::write(dir.join(CURRENT), "1700000000001 0.1.77-beta.7 42 native-startup 0\n/home/taro/secret.txt\n1700000000002 0.1.77-beta.7 42 opened 0\n1700000000003 taro 42 startup 0\n1700000000004 0.1.77-beta.7 42 script-error 223\n1700000000005 0.1.77-beta.7 42 unhandled-rejection 0\n").unwrap();
        let text = report(dir, old_log(dir).into_iter().collect());
        assert!(text.find("data-move-failed 0").unwrap() < text.find("native-startup 0").unwrap(), "{text}");
        assert!(text.contains("42 script-error 223") && text.contains("42 unhandled-rejection 0"), "{text}");
        assert!(!text.contains("taro") && !text.contains("opened"), "{text}");

        clear_old_log(dir);
        assert!(old_log(dir).is_none());
        assert!(dir.join(CURRENT).exists() && dir.join(PREVIOUS).exists());
    }

    // The tests below run other processes of this test program, which write to the folder named here
    const CHILD_DIR: &str = "FIXPLOR_TEST_LOG_DIR";

    fn start_process(test: &str, dir: &Path) -> Child {
        let tests = module_path!().split_once("::").unwrap().1;
        Command::new(std::env::current_exe().unwrap())
            .args([&format!("{tests}::{test}"), "--exact", "--ignored"])
            .env(CHILD_DIR, dir)
            .stdout(Stdio::null())
            .spawn()
            .unwrap()
    }

    fn wait_for(file: &Path) {
        let started = Instant::now();
        while !file.exists() {
            assert!(started.elapsed() < Duration::from_secs(60), "no {}", file.display());
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    const PROCESSES: usize = 4;
    const LINES: usize = 200;

    #[test]
    fn processes_share_one_log_through_its_rotation() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let mut processes: Vec<_> = (0..PROCESSES).map(|_| start_process("write_many_lines", dir)).collect();
        for process in &processes {
            wait_for(&dir.join(format!("ready-{}", process.id())));
        }
        fs::write(dir.join("go"), "").unwrap();
        for process in &mut processes {
            assert!(process.wait().unwrap().success());
        }

        // Rotated once, with every line of every process whole and there once
        let previous = fs::read_to_string(dir.join(diag_log::APP_LOG_PREV_FILE)).unwrap();
        let current = fs::read_to_string(dir.join(diag_log::APP_LOG_FILE)).unwrap();
        let mut seen = HashSet::new();
        for line in previous.lines().chain(current.lines()) {
            let written = line.split_once(" I [fixplor] settings-close ").expect(line).1;
            let [number, _version, pid, _serial] = written.split(' ').collect::<Vec<_>>()[..] else { panic!("{line}") };
            assert!(seen.insert((pid.to_string(), number.parse::<usize>().expect(line))), "{line}");
        }
        assert_eq!(seen.len(), PROCESSES * LINES);
    }

    #[test]
    #[ignore = "a process of processes_share_one_log_through_its_rotation"]
    fn write_many_lines() {
        let Some(dir) = std::env::var_os(CHILD_DIR).map(PathBuf::from) else { return };
        fs::write(dir.join(format!("ready-{}", std::process::id())), "").unwrap();
        wait_for(&dir.join("go"));
        // What the plugin's writer writes one file with, here with a limit that these lines pass once
        let log = SingleProcessLog::with_limit(&dir, 48 * 1024).with_lock_timeout(Duration::from_secs(60));
        for n in 0..LINES {
            log.info("fixplor", &allowed(&format!("settings-close {n}")).unwrap()).unwrap();
        }
    }

    #[test]
    fn delete_works_while_another_process_is_starting_and_writing() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let mut process = start_process("write_while_starting", dir);
        wait_for(&dir.join("ready"));
        // What the delete button does with one file. It gives up when the lock stays taken (200 ms), as on a slow
        // runner; the button can then be pressed again
        for _ in 0..3 {
            let started = Instant::now();
            while let Err(e) = diag_log::clear_logs_dir(dir) {
                assert!(started.elapsed() < Duration::from_secs(60), "{e}");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        fs::write(dir.join("deleted"), "").unwrap();
        assert!(process.wait().unwrap().success());

        let text = report(dir, Vec::new());
        assert!(!text.contains("native-startup"), "{text}");
        assert!(text.contains(" startup 1 v"), "{text}");
        assert!(text.lines().filter(|l| l.contains("[fixplor]")).all(|l| l.contains(" pid=")), "{text}");
    }

    #[test]
    #[ignore = "a process of delete_works_while_another_process_is_starting_and_writing"]
    fn write_while_starting() {
        let Some(dir) = std::env::var_os(CHILD_DIR).map(PathBuf::from) else { return };
        // The writer thread the plugin starts
        let config = config::<tauri::Wry>(None);
        let writer = BackgroundWriter::spawn(Some(dir.clone()), config.multi_process, RateLimitConfig::default(), config.write_filter.clone());
        writer.enqueue(Level::Info, "fixplor", "native-startup 0");
        writer.flush(Duration::from_secs(60));
        fs::write(dir.join("ready"), "").unwrap();
        // Goes on writing while the log is deleted
        for n in 0..40 {
            writer.enqueue(Level::Info, "fixplor", &format!("settings-close {n}"));
            std::thread::sleep(Duration::from_millis(2));
        }
        wait_for(&dir.join("deleted"));
        writer.enqueue(Level::Info, "fixplor", "startup 1");
        writer.flush(Duration::from_secs(60));
    }

    #[test]
    fn delete_removes_nothing_while_another_process_holds_the_log() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        SingleProcessLog::new(dir).info("fixplor", "startup 0").unwrap();
        let lock = fs::File::options().write(true).open(dir.join(diag_log::APP_LOG_LOCK_FILE)).unwrap();
        lock.lock().unwrap();
        assert!(diag_log::clear_logs_dir(dir).is_err());
        assert!(dir.join(diag_log::APP_LOG_FILE).exists());
        drop(lock);
        diag_log::clear_logs_dir(dir).unwrap();
        assert!(!dir.join(diag_log::APP_LOG_FILE).exists());
    }
}
