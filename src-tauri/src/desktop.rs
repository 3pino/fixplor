//! Desktop launches and background indexing while the windows are closed.

use std::fs::TryLockError;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Emitter, EventTarget, Manager, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_update_restart::{RestoredWindow, UpdateRestartExt};

pub const HIDDEN_ARG: &str = "--hidden";
const MAIN: &str = "main";
const TRAY: &str = "fixplor";
const LAUNCH_EVENT: &str = "fixplor-launch-folders";

// 単一インスタンスの通知が使えない場合や、以前の版と同時に起動した場合も、同じ索引に書かない。
static INSTANCE_LOCK: OnceLock<std::fs::File> = OnceLock::new();
static OPENING: Mutex<()> = Mutex::new(());
/// 再起動では、前のプロセスが終わる前に新しいほうが始まる。その終わりを待つ時間
const LOCK_WAIT: Duration = Duration::from_secs(10);

/// このプロセスが先に動く 1 つになる。別のプロセスが動き続けていれば false
pub fn claim_instance(dir: &Path) -> std::io::Result<bool> {
    let Some(file) = lock_instance(dir, LOCK_WAIT)? else { return Ok(false) };
    let _ = INSTANCE_LOCK.set(file);
    Ok(true)
}

/// 別のプロセスが、`dir` の排他を持ち続けているか（再起動する前のプロセスは、待つ間に手放す）。ここでは持ち続けない
pub fn another_runs(dir: &Path) -> std::io::Result<bool> {
    Ok(lock_instance(dir, LOCK_WAIT)?.is_none())
}

/// 排他を取ったファイル。`wait` 待っても空かなければ None
fn lock_instance(dir: &Path, wait: Duration) -> std::io::Result<Option<std::fs::File>> {
    std::fs::create_dir_all(dir)?;
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join("instance.lock"))?;
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(Some(file)),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Error(e)) => return Err(e),
        }
    }
}

#[derive(Default)]
pub struct LaunchFolders(Mutex<Vec<String>>);

impl LaunchFolders {
    fn queue(&self, path: &Path) {
        let dir = crate::fs::name::wire(path);
        let mut dirs = self.0.lock().unwrap();
        if !dirs.contains(&dir) && dirs.len() < 64 {
            dirs.push(dir);
        }
    }

    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

#[tauri::command]
pub fn fs_launch_dirs(window: WebviewWindow, folders: tauri::State<'_, LaunchFolders>) -> Vec<String> {
    if window.label() == MAIN { folders.take() } else { Vec::new() }
}

#[tauri::command]
pub fn autostart_enabled(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let launcher = app.autolaunch();
    let result = if enabled { launcher.enable() } else { launcher.disable() };
    result.map_err(|e| e.to_string())
}

fn build_tray(app: &App) -> tauri::Result<()> {
    let open = MenuItemBuilder::with_id("tray-open", "開く").build(app)?;
    let quit = MenuItemBuilder::with_id("tray-quit", "終了").build(app)?;
    let menu = MenuBuilder::new(app).items(&[&open, &quit]).build()?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .tooltip("Fixplor")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "linux"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open" => open_main(app),
            "tray-quit" => match app.try_state::<crate::edits::Edits>().filter(|e| e.has_unsent()) {
                Some(edits) => {
                    edits.ask_quit();
                    open_main(app);
                }
                None => app.exit(0),
            },
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                open_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

pub fn has_tray(app: &AppHandle) -> bool {
    app.tray_by_id(TRAY).is_some()
}

fn show_at_start(hidden: bool, tray: bool, has_folder: bool) -> bool {
    !hidden || !tray || has_folder
}

pub fn setup(app: &App) {
    // Linux ではトレイに要るライブラリが無くても、ウィンドウから使えるようにする。
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build_tray(app)));
    // 更新の後の起動は、前のウィンドウを戻す。引き継がれた引数（`--hidden`・フォルダ）は使わない
    if let Some(windows) = app.update_restart().restored() {
        open_restored(app.handle(), restored_labels(&windows, has_tray(app.handle())));
        return;
    }
    // `args` panics on a folder whose name is not UTF-8
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let hidden = args.iter().any(|arg| arg.as_os_str() == HIDDEN_ARG);
    let folder = crate::fs::launch_dir(args);
    if let Some(path) = &folder {
        app.state::<LaunchFolders>().queue(path);
    }
    if show_at_start(hidden, has_tray(app.handle()), folder.is_some()) {
        open_main(app.handle());
    }
}

/// 更新の後に作り直すウィンドウ: 表示していたもの（メインは最後に作って前に出す）。1 つも無く、トレイも使えないときはメイン
fn restored_labels(windows: &[RestoredWindow], tray: bool) -> Vec<String> {
    let mut labels: Vec<String> = windows.iter().filter(|w| w.visible).map(|w| w.label.clone()).collect();
    labels.sort_by_key(|label| label == MAIN);
    if labels.is_empty() && !tray {
        labels.push(MAIN.to_string());
    }
    labels
}

fn open_restored(app: &AppHandle, labels: Vec<String>) {
    let app = app.clone();
    std::thread::spawn(move || {
        let _opening = OPENING.lock().unwrap();
        let Some(main) = app.config().app.windows.iter().find(|w| w.label == MAIN) else { return };
        for label in labels {
            if app.get_webview_window(&label).is_some() {
                continue;
            }
            let mut config = main.clone();
            if label != MAIN {
                // 別のウィンドウ。場所は指定しない（タブは保存されたものが戻る）
                config.label = label;
                config.url = tauri::WebviewUrl::App("index.html?launch=new".into());
            }
            if let Err(e) = WebviewWindowBuilder::from_config(&app, &config).and_then(WebviewWindowBuilder::build) {
                eprintln!("Fixplor: failed to restore a window: {e}");
            }
        }
    });
}

/// 2 回目の起動で開くウィンドウの名前。更新の後に戻すウィンドウの名前は使わない（前の大きさ・位置・タブが付くため）
#[cfg(windows)]
fn launch_label(app: &AppHandle) -> String {
    static NEXT_WINDOW: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let restored = app.update_restart().restored().unwrap_or_default();
    free_label(&NEXT_WINDOW, |label| app.get_webview_window(label).is_some() || restored.iter().any(|w| w.label == label))
}

#[cfg(any(windows, test))]
fn free_label(next: &std::sync::atomic::AtomicU64, taken: impl Fn(&str) -> bool) -> String {
    loop {
        let label = format!("win-launch-{}", next.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        if !taken(&label) {
            return label;
        }
    }
}

pub fn second_launch(app: &AppHandle, args: Vec<String>) {
    let args = args.into_iter().skip(1).collect::<Vec<_>>();
    if args.iter().any(|arg| arg == HIDDEN_ARG) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let plain_launch = args.is_empty();
        // The plugin sends the arguments as text: on Windows an unpaired surrogate arrives as U+FFFD, which may name
        // another folder. (On Linux such paths are sent as `file://` URLs, `lib.rs`)
        #[cfg(windows)]
        let args = args.into_iter().filter(|arg| !arg.contains('\u{FFFD}')).collect::<Vec<_>>();
        if let Some(path) = crate::fs::launch_dir(args) {
            app.state::<LaunchFolders>().queue(&path);
        }
        show_launch(&app, plain_launch);
    });
}

fn open_main(app: &AppHandle) {
    let app = app.clone();
    // Creating a WebView directly in the Windows event handler can deadlock.
    std::thread::spawn(move || show_launch(&app, false));
}

fn show_launch(app: &AppHandle, plain_launch: bool) {
    let _opening = OPENING.lock().unwrap();
    let main_config = app.config().app.windows.iter().find(|w| w.label == MAIN);
    let main_open = app.get_webview_window(MAIN).is_some();
    #[cfg(windows)]
    if let Some(config) = main_config.filter(|_| plain_launch && main_open) {
        let mut config = config.clone();
        config.label = launch_label(app);
        config.url = tauri::WebviewUrl::App("index.html?launch=new".into());
        match WebviewWindowBuilder::from_config(app, &config).and_then(WebviewWindowBuilder::build) {
            Ok(_) => return,
            Err(e) => eprintln!("Fixplor: failed to open a new window: {e}"),
        }
    }
    #[cfg(not(windows))]
    let _ = plain_launch;
    if main_open {
        tauri_kit::show_main_window(app);
    } else if let Some(config) = main_config {
        if let Err(e) = WebviewWindowBuilder::from_config(app, config).and_then(WebviewWindowBuilder::build) {
            eprintln!("Fixplor: failed to open the main window: {e}");
        }
    }
    // A window that is still starting can pick up the pending folders once it is ready.
    let _ = app.emit_to(EventTarget::webview_window(MAIN), LAUNCH_EVENT, ());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn トレイが使えないときやフォルダ指定があるときはウィンドウを出す() {
        assert!(!show_at_start(true, true, false));
        assert!(show_at_start(true, false, false));
        assert!(show_at_start(true, true, true));
        assert!(show_at_start(false, true, false));
    }

    #[test]
    fn 他のプロセスが動いている間は待ち空けば取る() {
        let dir = tempfile::tempdir().unwrap();
        let first = lock_instance(dir.path(), Duration::ZERO).unwrap().unwrap();
        assert!(lock_instance(dir.path(), Duration::from_millis(100)).unwrap().is_none());
        let ending = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            drop(first);
        });
        assert!(lock_instance(dir.path(), Duration::from_secs(5)).unwrap().is_some());
        ending.join().unwrap();
    }

    #[test]
    fn 更新の後は表示していたウィンドウを作る() {
        let window = |label: &str, visible| RestoredWindow { label: label.into(), visible };
        let windows = [window("main", true), window("win-a", true), window("win-b", false)];
        assert_eq!(restored_labels(&windows, true), ["win-a", "main"]);
        assert!(restored_labels(&[window("main", false)], true).is_empty());
        assert!(restored_labels(&[], true).is_empty());
        assert_eq!(restored_labels(&[], false), ["main"]);
    }

    #[test]
    fn 新しいウィンドウの名前は使われているものを避ける() {
        let next = std::sync::atomic::AtomicU64::new(0);
        assert_eq!(free_label(&next, |label| label == "win-launch-0" || label == "win-launch-1"), "win-launch-2");
        assert_eq!(free_label(&next, |_| false), "win-launch-3");
    }

    #[test]
    fn 画面の準備前に渡されたフォルダを順に一度だけ受け取る() {
        let dirs = LaunchFolders::default();
        dirs.queue(Path::new("first"));
        dirs.queue(Path::new("second"));
        dirs.queue(Path::new("first"));
        assert_eq!(dirs.take(), ["first", "second"]);
        assert!(dirs.take().is_empty());
    }
}
