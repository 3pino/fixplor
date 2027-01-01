//! The app's settings file (`settings.jsonc`, JSON with comments).
//!
//! Only the changed entries are written, so comments and the other entries stay, and a broken
//! file is never written over. What the file holds after a write by any window, or after an edit by hand,
//! is reported to every window with `works-config-changed`.

use crate::fs::{FsError, FsResult};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_kit::config_watch::{ConfigWatcher, DEFAULT_DEBOUNCE};

const EVENT_CHANGED: &str = "works-config-changed";
const EVENT_ERROR: &str = "works-config-error";

pub struct SettingsFile {
    path: Option<PathBuf>,
    lock: Mutex<()>,
    /// Numbers what is reported: a later number never carries older content
    revision: Mutex<u64>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    watcher: Mutex<Option<ConfigWatcher>>,
}

/// What the file holds
#[derive(Debug, Clone, Serialize)]
pub struct Document {
    pub value: Value,
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize)]
struct Changed {
    path: String,
    value: Value,
    revision: u64,
}

#[derive(Debug, Clone, Serialize)]
struct Failed {
    path: String,
    message: String,
}

fn broken(message: impl std::fmt::Display) -> FsError {
    FsError::new("invalid", message.to_string())
}

impl SettingsFile {
    pub fn new(path: Option<PathBuf>) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
            revision: Mutex::new(0),
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            watcher: Mutex::new(None),
        }
    }

    pub fn path_string(&self) -> Option<String> {
        self.path.as_ref().map(|p| p.to_string_lossy().into_owned())
    }

    pub fn path(&self) -> Option<&PathBuf> {
        self.path.as_ref()
    }

    fn load(&self) -> FsResult<Option<String>> {
        let Some(path) = &self.path else {
            return Ok(None);
        };
        match fs::read_to_string(path) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(FsError::io(&e, path)),
        }
    }

    /// The parsed file. `None` when there is none; `invalid` when it is not a JSON object with comments
    pub fn read(&self) -> FsResult<Option<Value>> {
        let Some(text) = self.load()? else {
            return Ok(None);
        };
        match app_paths::jsonc::parse_value(text.as_bytes()) {
            Ok(value) if value.is_object() => Ok(Some(value)),
            Ok(_) => Err(broken("expected a JSON object at top level")),
            Err(e) => Err(broken(e)),
        }
    }

    pub fn document(&self) -> FsResult<Option<Document>> {
        let mut revision = self.revision.lock().unwrap();
        Ok(self.read()?.map(|value| {
            *revision += 1;
            Document { value, revision: *revision }
        }))
    }

    /// Write `content` when there is no file yet. An existing file stays as it is
    pub fn create(&self, content: &str) -> FsResult<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let _guard = self.lock.lock().unwrap();
        if path.exists() {
            return Ok(());
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if let Some(watcher) = self.watcher.lock().unwrap().as_ref() {
            watcher.record_self_write(content.as_bytes());
        }
        app_paths::fs::atomic_write_if_unchanged(path, None, content.as_bytes()).map_err(|e| FsError::io(&e, path))?;
        Ok(())
    }

    /// Set top-level entries, keeping comments and the other entries. `false`: there is no file yet
    /// (create it with all the entries instead). A broken file is left as it is
    pub fn update(&self, fields: &Map<String, Value>) -> FsResult<bool> {
        let Some(path) = &self.path else {
            return Ok(true);
        };
        let _guard = self.lock.lock().unwrap();
        if !path.exists() {
            return Ok(false);
        }
        // Check the whole file first: nothing is written into a broken one
        self.read()?;
        for (field, value) in fields {
            self.update_field(path, field, value)?;
        }
        Ok(true)
    }

    fn update_field(&self, path: &std::path::Path, field: &str, value: &Value) -> FsResult<()> {
        // Through the watcher, so that an edit by hand made at the same moment is reported
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if let Some(watcher) = self.watcher.lock().unwrap().as_ref() {
            watcher.update_jsonc_field(field, value).map_err(broken)?;
            return Ok(());
        }
        app_paths::jsonc::update_file(path, field, value).map_err(broken)?;
        Ok(())
    }

    /// Call `on_change` when the file is edited by something else
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub fn watch(&self, on_change: impl Fn() + Send + Sync + 'static) {
        let Some(path) = &self.path else {
            return;
        };
        let on_change = std::sync::Arc::new(on_change);
        let on_error = on_change.clone();
        match ConfigWatcher::start(path.clone(), DEFAULT_DEBOUNCE, None, move |_| on_change(), move |_| on_error()) {
            Ok(watcher) => *self.watcher.lock().unwrap() = Some(watcher),
            Err(e) => eprintln!("Fixplor: edits to settings.jsonc are not watched: {e}"),
        }
    }
}

/// Tell every window what the file holds now, or why it cannot be read
pub fn notify(app: &AppHandle, store: &SettingsFile) {
    let Some(path) = store.path_string() else {
        return;
    };
    // Read and sent under one lock, so that the order of the numbers is the order of the content
    let mut revision = store.revision.lock().unwrap();
    match store.read() {
        Ok(Some(value)) => {
            *revision += 1;
            let _ = app.emit(EVENT_CHANGED, Changed { path, value, revision: *revision });
        }
        Ok(None) => {}
        Err(e) => {
            let _ = app.emit(EVENT_ERROR, Failed { path, message: e.message });
        }
    }
}

/// The index exclusions written in the settings, if any. Where older versions kept them
pub fn index_ignore(settings: &Value) -> Option<Vec<String>> {
    serde_json::from_value(settings.get("indexIgnore")?.clone()).ok()
}

/// The file of the index exclusions, this device's: the list replaces the defaults of the OS, so it does not
/// go with the settings to other devices
pub struct IndexIgnoreFile(pub Option<PathBuf>);

#[derive(Serialize, Deserialize)]
struct Saved {
    /// `None`: the defaults
    ignore: Option<Vec<String>>,
}

impl IndexIgnoreFile {
    /// The list the user changed (`None`: the defaults). While there is no file, the one in the settings
    pub fn read(&self, settings: &SettingsFile) -> Option<Vec<String>> {
        let saved = self.0.as_deref().and_then(|file| fs::read(file).ok());
        match saved.and_then(|bytes| serde_json::from_slice::<Saved>(&bytes).ok()) {
            Some(saved) => saved.ignore,
            None => settings.read().ok().flatten().as_ref().and_then(index_ignore),
        }
    }

    pub fn write(&self, ignore: Option<Vec<String>>) -> FsResult<()> {
        let Some(file) = &self.0 else {
            return Ok(());
        };
        write_index_ignore(file, ignore).map_err(|e| FsError::io(&e, file))
    }
}

/// Whether the file of [`write_index_ignore`] is there and can be read
pub fn index_ignore_readable(file: &Path) -> bool {
    fs::read(file).is_ok_and(|bytes| serde_json::from_slice::<Saved>(&bytes).is_ok())
}

pub fn write_index_ignore(file: &Path, ignore: Option<Vec<String>>) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(&Saved { ignore })?;
    app_paths::fs::atomic_write(file, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    fn fields(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn reads_the_index_exclusions() {
        assert_eq!(index_ignore(&json!({"indexIgnore": ["build-*"]})), Some(vec!["build-*".into()]));
        assert_eq!(index_ignore(&json!({"indexIgnore": []})), Some(vec![]));
        assert_eq!(index_ignore(&json!({"indexIgnore": null})), None);
        assert_eq!(index_ignore(&json!({})), None);
    }

    #[test]
    fn the_index_exclusions_of_this_device_win_over_the_settings() {
        let tmp = tempdir().unwrap();
        let settings = SettingsFile::new(Some(tmp.path().join("settings.jsonc")));
        settings.create(r#"{"indexIgnore": ["old"]}"#).unwrap();
        let file = IndexIgnoreFile(Some(tmp.path().join("local/index-ignore.json")));
        assert_eq!(file.read(&settings), Some(vec!["old".into()]));
        file.write(Some(vec!["mine".into()])).unwrap();
        assert_eq!(file.read(&settings), Some(vec!["mine".into()]));
        // back to the defaults: what the settings still hold is not used again
        file.write(None).unwrap();
        assert_eq!(file.read(&settings), None);
    }

    #[test]
    fn creates_once_and_keeps_comments_on_update() {
        let tmp = tempdir().unwrap();
        let file = tmp.path().join("cfg/settings.jsonc");
        let store = SettingsFile::new(Some(file.clone()));
        assert!(store.read().unwrap().is_none());
        assert!(!store.update(&fields(json!({"showHidden": false}))).unwrap());
        assert!(!file.exists());

        let body = "// mine\n{\n  // hidden files\n  \"showHidden\": true,\n  \"dirs\": {},\n}\n";
        store.create(body).unwrap();
        store.create("{}").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), body);

        assert!(store.update(&fields(json!({"showHidden": false, "haptics": true}))).unwrap());
        let text = fs::read_to_string(&file).unwrap();
        assert!(text.contains("// mine") && text.contains("// hidden files"), "{text}");
        assert_eq!(store.read().unwrap().unwrap(), json!({"showHidden": false, "dirs": {}, "haptics": true}));
    }

    #[test]
    fn never_writes_into_a_broken_file() {
        let tmp = tempdir().unwrap();
        let file = tmp.path().join("settings.jsonc");
        let store = SettingsFile::new(Some(file.clone()));
        for broken in ["{ \"showHidden\": tru", "", "[1]"] {
            fs::write(&file, broken).unwrap();
            assert_eq!(store.read().unwrap_err().code, "invalid", "{broken:?}");
            assert_eq!(store.update(&fields(json!({"showHidden": false}))).unwrap_err().code, "invalid", "{broken:?}");
            store.create("{}").unwrap();
            assert_eq!(fs::read_to_string(&file).unwrap(), broken);
        }
    }

    #[test]
    fn keeps_the_order_of_folder_views() {
        let tmp = tempdir().unwrap();
        let file = tmp.path().join("settings.jsonc");
        let store = SettingsFile::new(Some(file));
        store.create("{}").unwrap();
        // The folder changed longest ago comes first: that one is dropped when there are too many
        let dirs: Value = serde_json::from_str(r#"{"/z": 1, "/a": 2}"#).unwrap();
        assert!(store.update(&fields(json!({"dirs": dirs}))).unwrap());
        let order: Vec<String> = store.read().unwrap().unwrap()["dirs"].as_object().unwrap().keys().cloned().collect();
        assert_eq!(order, ["/z", "/a"]);
    }
}
