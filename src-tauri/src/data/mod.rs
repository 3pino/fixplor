//! Where Fixplor keeps its data.
//!
//! The unified folder is `~/.3pino-works/fixplor/` (Android: `filesDir/3pino-works/fixplor/`):
//! `settings.jsonc`, `secrets/dav-creds.json`, `local/` (certificate fingerprints, window state and the
//! index exclusions), `cache/dir-index.txt`, `cache/wsl-index.txt`, `cache/network-index.json` and `logs/`.
//!
//! The files of the folders that older versions use are copied once. When the move fails, the whole run stays
//! on the old folders and the next start tries again. A later start removes the old files (`cleanup.rs`). Until
//! then, after going back to an older version and updating again, what that version changed is taken over item
//! by item (`takeover.rs`).

mod cleanup;
mod takeover;

use app_paths::fs::FileLock;
use app_paths::migrate::{self, ActiveSide, ItemOutcome, MigrateItem};
use app_paths::old::{self, Earlier};
use app_paths::{AppPaths, WorksHome};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

const APP_ID: &str = "fixplor";

/// The folders that older versions use (tauri's `app_config_dir` and so on)
#[derive(Debug, Clone)]
pub struct Legacy {
    pub config: PathBuf,
    pub data: PathBuf,
    pub cache: PathBuf,
    pub logs: PathBuf,
    /// The folder all of them are in: the user's home folder, on Android the app's data folder
    pub home: PathBuf,
}

impl Legacy {
    /// The folders tauri resolves for `identifier` on Linux and Windows
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    fn desktop(identifier: &str) -> Option<Self> {
        Some(Self {
            config: dirs::config_dir()?.join(identifier),
            data: dirs::data_dir()?.join(identifier),
            cache: dirs::cache_dir()?.join(identifier),
            logs: dirs::data_local_dir()?.join(identifier).join("logs"),
            home: dirs::home_dir()?,
        })
    }
}

/// The files and folders of one run
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Locations {
    pub settings: PathBuf,
    pub creds: PathBuf,
    pub pins: PathBuf,
    pub index_ignore: PathBuf,
    /// `None`: the place tauri-plugin-window-state chooses itself
    pub window_state: Option<PathBuf>,
    pub index: PathBuf,
    /// Read while `index` does not exist yet
    pub index_old: PathBuf,
    pub network_index: PathBuf,
    pub logs: PathBuf,
    /// ネットワークの場所から開いたファイルのコピー
    pub edits: PathBuf,
}

impl Locations {
    fn old(legacy: &Legacy) -> Self {
        Self {
            settings: legacy.config.join(takeover::SETTINGS_FILE),
            creds: legacy.config.join(takeover::CREDS_FILE),
            pins: legacy.config.join(takeover::PINS_FILE),
            index_ignore: legacy.config.join(INDEX_IGNORE_FILE),
            window_state: None,
            index: legacy.data.join(INDEX_FILE),
            index_old: legacy.cache.join(INDEX_FILE),
            network_index: legacy.data.join(NETWORK_INDEX_FILE),
            logs: legacy.logs.clone(),
            // Android: 他のアプリへ渡せるのは `files` の下（`file_paths.xml`）
            edits: if cfg!(target_os = "android") { legacy.data.join("files/edits") } else { legacy.data.join("edits") },
        }
    }

    fn unified(app: &AppPaths, legacy: &Legacy, desktop: bool) -> Self {
        let old_index = legacy.data.join(INDEX_FILE);
        Self {
            settings: app.settings_jsonc(),
            creds: app.secrets_dir().join(takeover::CREDS_FILE),
            pins: app.local_dir().join(takeover::PINS_FILE),
            index_ignore: app.local_dir().join(INDEX_IGNORE_FILE),
            // The window-state plugin takes the path as a string
            window_state: Some(app.window_state_json()).filter(|p| desktop && p.to_str().is_some()),
            index: app.cache_dir().join(INDEX_FILE),
            index_old: if old_index.exists() { old_index } else { legacy.cache.join(INDEX_FILE) },
            network_index: app.cache_dir().join(NETWORK_INDEX_FILE),
            logs: app.logs_dir(),
            edits: app.local_dir().join("edits"),
        }
    }
}

const INDEX_FILE: &str = "dir-index.txt";
const NETWORK_INDEX_FILE: &str = "network-index.json";
const INDEX_IGNORE_FILE: &str = "index-ignore.json";
/// Recorded in `migration-state.json`: never change or drop it. Pinohub synchronises Fixplor's settings only when
/// it is recorded
const INDEX_IGNORE_ID: &str = "index-ignore";

pub struct Prepared {
    pub locations: Locations,
    /// Diagnostic events (name and value) to record once the log folder is known
    pub events: Vec<(&'static str, u32)>,
    /// `None`: nothing of the old folders is removed in this run
    cleanup: Option<cleanup::Cleanup>,
}

impl Prepared {
    /// Removes what the versions before left in the old folders, when this run may, and adds what happened to
    /// `events`. For after the instance lock is taken: a second start removes nothing. `env`: the process's variables
    pub fn remove_old(&mut self, env: &dyn Fn(&str) -> Option<OsString>) {
        if let Some(cleanup) = self.cleanup.take() {
            cleanup.run(env, &mut self.events);
        }
    }
}

/// Moves what Fixplor manages into `app/` of the unified folder ([`app_paths::layout::move_into_app`]), when no other
/// process uses it. For the start, before [`hold`] and before any path of the folder is kept. What cannot be moved is
/// used where it is, and a later start tries again: then this returns the event for the diagnostic log
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn move_into_app(identifier: &str) -> Option<&'static str> {
    let app = WorksHome::resolve().and_then(|home| home.app(APP_ID)).ok()?;
    let stop = || {
        // A version which does not mark the folder holds its instance lock only
        #[cfg(any(windows, target_os = "linux"))]
        if let Some(legacy) = Legacy::desktop(identifier) {
            if crate::desktop::another_runs(&legacy.data)? {
                return Err(std::io::Error::other("another Fixplor runs"));
            }
        }
        app_paths::layout::alone()
    };
    // The errors can hold paths with the user name, so only the names and the kind go to standard error
    match app_paths::layout::move_into_app(&app, &[], stop) {
        Ok(done) if done.left.is_empty() => return None,
        Ok(done) => {
            let names: Vec<&str> = done.left.iter().map(|(name, _)| name.as_str()).collect();
            eprintln!("Fixplor: not moved into app/: {}", names.join(", "));
        }
        Err(e) => eprintln!("Fixplor: not moved into app/: {}", e.kind()),
    }
    Some("data-app-folder-left")
}

/// Marks that this process uses the unified folder ([`app_paths::layout::hold`]). For the start, before any path of
/// the folder is kept; keep the result while the app runs
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn hold() -> Option<app_paths::layout::InUse> {
    let app = WorksHome::resolve().and_then(|home| home.app(APP_ID)).ok()?;
    app_paths::layout::hold(&app)
        .map_err(|e| eprintln!("Fixplor: could not mark the data folder in use: {}", e.kind()))
        .ok()
}

/// Linux and Windows. `None` only when the user has no home folder
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn prepare_desktop(identifier: &str) -> Option<Prepared> {
    let app = WorksHome::resolve().and_then(|home| home.app(APP_ID));
    // The errors of the move can hold paths with the user name, so only what happened goes to standard error
    if app.is_err() {
        eprintln!("Fixplor: the data stays in the old folders: no unified folder");
    }
    Some(prepare(&Legacy::desktop(identifier)?, app.ok(), true))
}

/// Android. `data_dir` is tauri's `app_data_dir` (the old files were in it); the unified folder is in `filesDir`
#[cfg(target_os = "android")]
pub fn prepare_android(data_dir: PathBuf, cache_dir: PathBuf) -> Prepared {
    let app = WorksHome::from_android_files_dir(data_dir.join("files")).and_then(|home| home.app(APP_ID));
    let legacy = Legacy { config: data_dir.clone(), data: data_dir.clone(), cache: cache_dir, logs: data_dir.join("logs"), home: data_dir };
    prepare(&legacy, app.ok(), false)
}

/// Move the data to `app` (or take over what an older version changed) and say where this run reads and writes
fn prepare(legacy: &Legacy, app: Option<AppPaths>, desktop: bool) -> Prepared {
    let old = |events| Prepared { locations: Locations::old(legacy), events, cleanup: None };
    let Some(app) = app else {
        return old(vec![("data-no-home", 0)]);
    };
    let mut events = Vec::new();
    // Asked before the move: what this run moves itself is removed by a later one
    let earlier = takeover::files(legacy, &app, desktop).last().map(|file| Earlier::read(&app, file.id()));
    let ignore_moved = matches!(migrate::active_side(&app, INDEX_IGNORE_ID), Ok(ActiveSide::New));
    match adopt(legacy, &app, desktop, &mut events) {
        Ok(taken_over) => {
            // Nothing is lost when it fails: the list is read from the settings until a later start moves it
            if let Err(e) = move_index_ignore(&app, &Locations::old(legacy).index_ignore) {
                eprintln!("Fixplor: could not move the index exclusions: {}", e.kind());
            }
            let cleanup = earlier.filter(|_| taken_over).map(|earlier| cleanup::Cleanup {
                app: app.clone(),
                legacy: legacy.clone(),
                desktop,
                earlier,
                ignore_moved,
            });
            Prepared { locations: Locations::unified(&app, legacy, desktop), events, cleanup }
        }
        Err(e) => {
            eprintln!("Fixplor: the data stays in the old folders: {}", e.kind());
            events.push(("data-move-failed", 0));
            old(events)
        }
    }
}

/// `Ok(true)`: the data was moved before this run, and what older versions changed since is in the unified folder
fn adopt(legacy: &Legacy, app: &AppPaths, desktop: bool, events: &mut Vec<(&'static str, u32)>) -> std::io::Result<bool> {
    let files = takeover::files(legacy, app, desktop);
    // Asked before anything else: once the data is in the unified folder, the old folders hold what it was
    // before the update, so the run stays on the unified folder even when what follows fails
    match split(app, &files) {
        Ok((moved, rest)) if rest.is_empty() => Ok(match lock(app) {
            Ok(_lock) => {
                if let Err(e) = prepare_secrets(app) {
                    eprintln!("Fixplor: could not prepare the secrets folder: {}", e.kind());
                }
                // Before the take-over: also when that fails
                let noted = note_lost(app, &moved);
                take_over(app, &moved, events) && noted
            }
            // Nothing is lost: what an older version changed is taken over at a later start
            Err(e) => {
                eprintln!("Fixplor: could not take over the old files: {}", e.kind());
                events.push(("data-take-over-failed", 0));
                false
            }
        }),
        Ok(_) => move_in(legacy, app, &files, events).map(|()| false),
        // The record of the move cannot be read: never copy over the unified folder. Use it when it holds data
        Err(e) if app.settings_jsonc().exists() || app.secrets_dir().join(takeover::CREDS_FILE).exists() => {
            eprintln!("Fixplor: the record of the move cannot be read: {}", e.kind());
            events.push(("data-record-unreadable", 0));
            Ok(false)
        }
        Err(e) => Err(e),
    }
}

/// [`takeover::note_lost`]. `false`: it could not, so nothing is removed in this run
fn note_lost(app: &AppPaths, files: &[takeover::DataFile]) -> bool {
    takeover::note_lost(app, files).map_err(|e| eprintln!("Fixplor: could not note a lost file: {}", e.kind())).is_ok()
}

/// Takes over what an older version changed in the old files, unless their removal has begun. `false`: to be tried
/// again
fn take_over(app: &AppPaths, files: &[takeover::DataFile], events: &mut Vec<(&'static str, u32)>) -> bool {
    old::retired(app) || takeover::run(app, files, events)
}

/// Older versions kept the index exclusions in `settings.jsonc`: move them to `local/`, once. The entry in the
/// settings stays, for going back to an earlier version
fn move_index_ignore(app: &AppPaths, saved_on_the_old_folders: &Path) -> std::io::Result<()> {
    if migrate::active_side(app, INDEX_IGNORE_ID)? == ActiveSide::New {
        return Ok(());
    }
    let _lock = lock(app)?;
    let file = app.local_dir().join(INDEX_IGNORE_FILE);
    // one which is there is from a run that did not get to the record: it is newer
    // A run which could not move saves its list on the old folders: that one is newer than the settings
    if !file.exists() && !saved_on_the_old_folders.exists() {
        let ignore = match std::fs::read(app.settings_jsonc()) {
            // A broken file: tried again at a later start
            Ok(bytes) => crate::settings::index_ignore(&app_paths::jsonc::parse_value(&bytes).map_err(std::io::Error::other)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        // also the defaults are written: a list which arrives with another device's settings is not read
        crate::settings::write_index_ignore(&file, ignore)?;
    }
    // copies the list of such a run, and records the move
    migrate::migrate_files(app, &[MigrateItem::new(INDEX_IGNORE_ID, [saved_on_the_old_folders], file)])?;
    Ok(())
}

/// The files already moved to the unified folder, and the ones not moved yet
fn split(app: &AppPaths, files: &[takeover::DataFile]) -> std::io::Result<(Vec<takeover::DataFile>, Vec<takeover::DataFile>)> {
    let mut sides = (Vec::new(), Vec::new());
    for file in files {
        match migrate::active_side(app, file.id())? {
            ActiveSide::New => sides.0.push(file.clone()),
            ActiveSide::Legacy => sides.1.push(file.clone()),
        }
    }
    Ok(sides)
}

/// `local/`, and the lock that makes two starts do this one after the other
fn lock(app: &AppPaths) -> std::io::Result<FileLock> {
    app_paths::fs::ensure_dir(&app.local_dir())?;
    FileLock::acquire(&app.local_dir().join("data.lock"))
}

/// `secrets/`, only for the current user, without the temporary files that a stopped write left
fn prepare_secrets(app: &AppPaths) -> std::io::Result<()> {
    app_paths::fs::ensure_secret_dir(&app.secrets_dir())?;
    let _ = app_paths::fs::cleanup_stale_temps(&app.secrets_dir(), Duration::from_secs(3600));
    Ok(())
}

/// Copy the old files not moved yet. Nothing is recorded unless every one of them can be copied
fn move_in(legacy: &Legacy, app: &AppPaths, files: &[takeover::DataFile], events: &mut Vec<(&'static str, u32)>) -> std::io::Result<()> {
    let _lock = lock(app)?;
    prepare_secrets(app)?;
    // Asked again under the lock: another start may have moved them while this one waited
    let (moved, rest) = split(app, files)?;
    // What the old files hold now: after going back to an older version, only what that changes is taken over.
    // Not of the files moved before: what an older version changed in those is still to be taken over
    takeover::remember(app, &rest)?;
    let items: Vec<_> = files.iter().map(takeover::DataFile::item).collect();
    let report = migrate::migrate_files(app, &items)?;
    if !report.completed {
        let why: Vec<String> = report
            .items
            .iter()
            .filter_map(|item| match &item.outcome {
                ItemOutcome::Failed { message } => Some(format!("{}: {message}", item.id)),
                _ => None,
            })
            .collect();
        return Err(std::io::Error::other(why.join(", ")));
    }
    for item in &report.items {
        if let ItemOutcome::Copied { backed_up_to: Some(_) } = &item.outcome {
            eprintln!("Fixplor: a file that was already there is kept as a backup");
            events.push(("data-kept-backup", 0));
        }
    }
    note_lost(app, &moved);
    take_over(app, &moved, events);
    copy_logs(&legacy.logs, &app.logs_dir());
    events.push(("data-moved", 0));
    Ok(())
}

/// The diagnostic log, so that the report still shows what happened before the move (also in a run that could
/// not move). Best effort. A file already there stays: on Android the log plugin has made the folder by now
fn copy_logs(old: &Path, new: &Path) {
    if app_paths::fs::ensure_dir(new).is_err() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(old) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let to = new.join(&name);
        if entry.file_type().is_ok_and(|t| t.is_file()) && name.to_str().is_some_and(crate::diagnostics::is_log_file) && !to.exists() {
            let _ = std::fs::copy(entry.path(), to);
        }
    }
}

#[cfg(test)]
mod tests;
