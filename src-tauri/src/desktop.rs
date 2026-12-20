//! Desktop launches and background indexing while the windows are closed.

use std::path::Path;
use std::sync::{Mutex, OnceLock};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Emitter, EventTarget, Manager, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt;

pub const HIDDEN_ARG: &str = "--hidden";
const MAIN: &str = "main";
const TRAY: &str = "fixplor";
const LAUNCH_EVENT: &str = "fixplor-launch-folders";

// 単一インスタンスの通知が使えない場合や、以前の版と同時に起動した場合も、同じ索引に書かない。
static INSTANCE_LOCK: OnceLock<std::fs::File> = OnceLock::new();
static OPENING: Mutex<()> = Mutex::new(());

pub fn claim_instance(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join("instance.lock"))?;
    file.try_lock().map_err(std::io::Error::other)?;
    let _ = INSTANCE_LOCK.set(file);
    Ok(())
}

#[derive(Default)]
pub struct LaunchFolders(Mutex<Vec<String>>);

impl LaunchFolders {
    fn queue(&self, path: &Path) {
        let dir = path.to_string_lossy().into_owned();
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
            "tray-quit" => app.exit(0),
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
    let args: Vec<_> = std::env::args().skip(1).collect();
    let hidden = args.iter().any(|arg| arg == HIDDEN_ARG);
    let folder = crate::fs::launch_dir(args);
    if let Some(path) = &folder {
        app.state::<LaunchFolders>().queue(path);
    }
    if show_at_start(hidden, has_tray(app.handle()), folder.is_some()) {
        open_main(app.handle());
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
        static NEXT_WINDOW: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let mut config = config.clone();
        let id = NEXT_WINDOW.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        config.label = format!("win-launch-{id}");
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
    fn 画面の準備前に渡されたフォルダを順に一度だけ受け取る() {
        let dirs = LaunchFolders::default();
        dirs.queue(Path::new("first"));
        dirs.queue(Path::new("second"));
        dirs.queue(Path::new("first"));
        assert_eq!(dirs.take(), ["first", "second"]);
        assert!(dirs.take().is_empty());
    }
}
