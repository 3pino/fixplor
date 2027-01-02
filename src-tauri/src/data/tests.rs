//! The move to the unified folder and going back and forth between versions, on data in the shape
//! 0.1.77-beta.7 writes it.

use super::*;
use crate::settings::SettingsFile;
use crate::webdav::filestore::FileStore;
use crate::webdav::pin::Pins;
use crate::webdav::secret::Creds;
use serde_json::{json, Value};
use std::fs;
use std::sync::Arc;
use tempfile::TempDir;

/// The whole settings.jsonc that 0.1.77-beta.7 writes (the output of its `formatSettingsJsonc`)
const OLD_SETTINGS: &str = include_str!("old-settings.jsonc");

struct Env {
    _tmp: TempDir,
    legacy: Legacy,
    app: AppPaths,
}

impl Env {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let at = |name: &str| tmp.path().join(name);
        let legacy = Legacy { config: at("config/dev.fixplor.app"), data: at("data/dev.fixplor.app"), cache: at("cache/dev.fixplor.app"), logs: at("data/dev.fixplor.app/logs"), home: tmp.path().to_path_buf() };
        let app = WorksHome::from_root(at("works")).unwrap().app("fixplor").unwrap();
        Self { _tmp: tmp, legacy, app }
    }

    /// What 0.1.77-beta.7 leaves behind, written by its own stores
    fn with_old_data() -> Self {
        let env = Self::new();
        for dir in [&env.legacy.config, &env.legacy.data, &env.legacy.logs] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(env.old("settings.jsonc"), OLD_SETTINGS).unwrap();
        let creds = env.creds(&env.old("dav-creds.json"));
        creds.set("p1", "https://nas.example/dav/", "taro", Some("secret-1")).unwrap();
        creds.set_with_key("p2", "sftp://box.example/home/u/", "u", Some(""), Some("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n")).unwrap();
        Pins::load(Some(env.old("dav-pins.json"))).set("p1", "https://nas.example/dav/", &"ab".repeat(32)).unwrap();
        fs::write(env.old(".window-state.json"), r#"{"main":{"width":900,"height":600,"x":10,"y":20,"prev_x":0,"prev_y":0,"maximized":false,"visible":true,"decorated":false,"fullscreen":false}}"#).unwrap();
        fs::write(env.legacy.logs.join("diagnostics.log"), "1 0.1.77-beta.7 1 native-startup 0\n").unwrap();
        env
    }

    fn old(&self, name: &str) -> std::path::PathBuf {
        self.legacy.config.join(name)
    }

    fn creds(&self, path: &Path) -> Creds {
        Creds::new(Arc::new(FileStore::load(Some(path.to_path_buf()))))
    }

    fn start(&self) -> Prepared {
        prepare(&self.legacy, Some(self.app.clone()), true)
    }

    fn old_bytes(&self) -> Vec<Vec<u8>> {
        ["settings.jsonc", "dav-creds.json", "dav-pins.json", ".window-state.json"].iter().map(|n| fs::read(self.old(n)).unwrap()).collect()
    }

    /// As after a run which made the index
    fn save_new_index(&self) {
        let cache = self.app.cache_dir();
        fs::create_dir_all(&cache).unwrap();
        fs::write(cache.join("dir-index.txt"), "new").unwrap();
    }

    /// A start of the app which also removes what the versions before left
    fn launch(&self) -> Prepared {
        self.launch_with(&|_| None)
    }

    fn launch_with(&self, env: &dyn Fn(&str) -> Option<OsString>) -> Prepared {
        let mut run = self.start();
        run.remove_old(env);
        run
    }

    /// What else the versions before leave in their folders
    fn leave_other_files(&self) {
        let Legacy { config, data, cache, .. } = &self.legacy;
        for (folder, name) in [
            (config, "dav-creds.json.tmp"),
            (config, "dav-pins.json.tmp"),
            (data, "dir-index.txt"),
            (data, "dir-index.txt.tmp"),
            (cache, "dir-index.txt"),
            (data, "network-index.json"),
            (data, "network-index/ab12.walk"),
            (data, "instance.lock"),
            // On Windows a folder of a setting can be the one the program is installed in
            (data, "fixplor.exe"),
        ] {
            let path = folder.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "old").unwrap();
        }
        // Saved by a run which could not move
        fs::write(config.join("index-ignore.json"), r#"{"ignore":["node_modules"]}"#).unwrap();
    }

    /// The files left in the old folders, from the home folder
    fn left(&self) -> Vec<String> {
        let mut found = Vec::new();
        let mut folders = vec![self.legacy.config.clone(), self.legacy.data.clone(), self.legacy.cache.clone()];
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
                if entry.file_type().unwrap().is_dir() {
                    folders.push(entry.path());
                    continue;
                }
                let path = entry.path();
                let below = path.strip_prefix(&self.legacy.home).unwrap();
                found.push(below.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"));
            }
        }
        found.sort();
        found
    }
}

fn settings(path: &Path) -> Value {
    SettingsFile::new(Some(path.to_path_buf())).read().unwrap().unwrap()
}

fn ids(value: &Value) -> Vec<&str> {
    value.as_array().unwrap().iter().map(|v| v["id"].as_str().unwrap()).collect()
}

fn entries(path: &Path) -> Value {
    serde_json::from_slice::<Value>(&fs::read(path).unwrap()).unwrap()["entries"].clone()
}

fn names(events: &[(&'static str, u32)]) -> Vec<&'static str> {
    events.iter().map(|e| e.0).collect()
}

fn edit_settings(path: &Path, field: &str, value: Value) {
    app_paths::jsonc::update_file(path, field, &value).unwrap();
}

#[test]
fn android_backups_leave_out_passwords_device_state_and_the_old_files() {
    let manifest = include_str!("../../gen/android/app/src/main/AndroidManifest.xml");
    assert!(manifest.contains(r#"android:fullBackupContent="@xml/backup_rules""#));
    assert!(manifest.contains(r#"android:dataExtractionRules="@xml/data_extraction_rules""#));
    let tmp = tempfile::tempdir().unwrap();
    let app = WorksHome::from_android_files_dir(tmp.path()).unwrap().app(APP_ID).unwrap();
    let mut left_out: Vec<(&str, String)> = [app.secrets_dir(), app.local_dir(), app.logs_dir()]
        .iter()
        .map(|dir| ("file", dir.strip_prefix(tmp.path()).unwrap().components().map(|c| c.as_os_str().to_str().unwrap()).collect::<Vec<_>>().join("/")))
        .collect();
    // The files of older versions: `filesDir/secrets` and the ones in the app's data folder
    left_out.push(("file", "secrets".into()));
    left_out.extend([takeover::SETTINGS_FILE, takeover::CREDS_FILE, takeover::PINS_FILE, "logs"].map(|name| ("root", name.to_string())));
    let until_11 = include_str!("../../gen/android/app/src/main/res/xml/backup_rules.xml");
    let since_12 = include_str!("../../gen/android/app/src/main/res/xml/data_extraction_rules.xml");
    for (domain, path) in left_out {
        let rule = format!(r#"<exclude domain="{domain}" path="{path}" />"#);
        assert_eq!(until_11.matches(&rule).count(), 1, "{rule}");
        // Cloud backup and device-to-device transfer
        assert_eq!(since_12.matches(&rule).count(), 2, "{rule}");
    }
}

#[test]
fn a_new_install_uses_the_unified_folder() {
    let env = Env::new();
    let run = env.start();
    assert_eq!(run.locations, Locations::unified(&env.app, &env.legacy, true));
    assert_eq!(run.locations.creds, env.app.root().join("secrets/dav-creds.json"));
    assert_eq!(run.locations.pins, env.app.root().join("local/dav-pins.json"));
    assert_eq!(run.locations.window_state, Some(env.app.root().join("local/window-state.json")));
    assert_eq!(run.locations.logs, env.app.root().join("logs"));
    assert_eq!(names(&run.events), ["data-moved"]);
    assert!(!env.app.settings_jsonc().exists());
    let again = env.start();
    assert_eq!(again.locations, run.locations);
    assert!(again.events.is_empty(), "{:?}", again.events);
}

#[test]
fn moves_the_old_files_and_keeps_them() {
    let env = Env::with_old_data();
    let before = env.old_bytes();
    let run = env.start();
    assert_eq!(names(&run.events), ["data-moved"]);
    let now = &run.locations;
    assert_eq!(fs::read_to_string(&now.settings).unwrap(), OLD_SETTINGS);
    let creds = env.creds(&now.creds);
    assert_eq!(creds.info("p1").unwrap().unwrap().user, "taro");
    assert!(creds.info("p2").unwrap().unwrap().has_key);
    assert!(Pins::load(Some(now.pins.clone())).info("p1").is_some());
    assert_eq!(fs::read(now.window_state.as_ref().unwrap()).unwrap(), before[3]);
    assert!(fs::read_to_string(now.logs.join("diagnostics.log")).unwrap().contains("native-startup"));
    assert_eq!(env.old_bytes(), before);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&env.app.secrets_dir()), 0o700);
        assert_eq!(mode(&now.creds), 0o600);
        assert_eq!(mode(&env.app.secrets_dir().join("legacy-seen.json")), 0o600);
    }
    // Digests of the passwords are kept with the secrets, not in local/
    assert!(!fs::read_to_string(env.app.state_json()).unwrap().contains("creds"));
}

/// A later version moves what the app manages into `app/`: after going back to this version, it is read there
#[test]
fn follows_the_folders_into_app() {
    let env = Env::with_old_data();
    env.start();
    let in_app = env.app.app_dir();
    fs::create_dir(&in_app).unwrap();
    for name in ["secrets", "local", "cache", "logs"] {
        let at_top = env.app.root().join(name);
        if at_top.exists() {
            fs::rename(at_top, in_app.join(name)).unwrap();
        }
    }

    let run = env.start();
    assert!(run.events.is_empty(), "{:?}", run.events);
    assert_eq!(run.locations.settings, env.app.root().join("settings.jsonc"));
    assert_eq!(run.locations.creds, in_app.join("secrets/dav-creds.json"));
    assert_eq!(run.locations.pins, in_app.join("local/dav-pins.json"));
    assert_eq!(run.locations.index, in_app.join("cache/dir-index.txt"));
    assert_eq!(run.locations.network_index, in_app.join("cache/network-index.json"));
    assert_eq!(run.locations.logs, in_app.join("logs"));
    assert!(env.creds(&run.locations.creds).info("p1").unwrap().is_some());
    for name in ["secrets", "local", "cache", "logs"] {
        assert!(!env.app.root().join(name).exists(), "{name} is made again at the top");
    }
}

fn ignore_list(locations: &Locations) -> Option<Vec<String>> {
    let settings = SettingsFile::new(Some(locations.settings.clone()));
    crate::settings::IndexIgnoreFile(Some(locations.index_ignore.clone())).read(&settings)
}

fn moved(app: &AppPaths) -> bool {
    migrate::active_side(app, INDEX_IGNORE_ID).unwrap() == ActiveSide::New
}

#[test]
fn moves_the_index_exclusions_to_local_once() {
    let env = Env::with_old_data();
    let run = env.start();
    let mine = Some(vec!["node_modules".to_string(), "build-*".to_string()]);
    assert_eq!(run.locations.index_ignore, env.app.local_dir().join("index-ignore.json"));
    assert!(moved(&env.app));
    assert_eq!(ignore_list(&run.locations), mine);
    // the settings keep their entry for an earlier version
    assert_eq!(fs::read_to_string(&run.locations.settings).unwrap(), OLD_SETTINGS);

    // the list of another device, which arrives with its settings, is not this one's
    edit_settings(&run.locations.settings, "indexIgnore", json!(["theirs"]));
    assert_eq!(ignore_list(&env.start().locations), mine);
}

#[test]
fn a_new_install_records_the_move_and_takes_no_list_that_arrives_later() {
    let env = Env::new();
    let run = env.start();
    assert!(moved(&env.app));
    fs::write(&run.locations.settings, r#"{"indexIgnore": ["theirs"]}"#).unwrap();
    let again = env.start();
    assert!(again.events.is_empty(), "{:?}", again.events);
    assert_eq!(ignore_list(&again.locations), None);
}

#[test]
fn broken_settings_are_not_recorded_as_moved() {
    let env = Env::with_old_data();
    fs::write(env.old("settings.jsonc"), "{ broken").unwrap();
    let run = env.start();
    assert!(!moved(&env.app));
    fs::write(&run.locations.settings, OLD_SETTINGS).unwrap();
    env.start();
    assert!(moved(&env.app));
    assert_eq!(ignore_list(&run.locations).map(|list| list.len()), Some(2));
}

#[test]
fn takes_the_logs_along_into_a_folder_that_is_already_there() {
    let env = Env::with_old_data();
    let old = |name: &str| env.legacy.logs.join(name);
    // What a run that could not move has written, and a file that is not a log
    fs::write(old("app.log"), "that run").unwrap();
    fs::write(old("app.1.log"), "before that").unwrap();
    fs::write(old("crash.log"), "old crash").unwrap();
    fs::write(old("note.txt"), "").unwrap();
    // On Android the log plugin makes the folder before the move
    fs::create_dir_all(env.app.logs_dir()).unwrap();
    fs::write(env.app.logs_dir().join("crash.log"), "new crash").unwrap();
    let logs = env.start().locations.logs;
    for name in ["diagnostics.log", "app.log", "app.1.log"] {
        assert!(logs.join(name).exists(), "{name}");
    }
    assert_eq!(fs::read_to_string(logs.join("crash.log")).unwrap(), "new crash");
    assert!(!logs.join("note.txt").exists());
}

#[test]
fn the_second_start_changes_nothing() {
    let env = Env::with_old_data();
    let first = env.start();
    // Changes made after the move stay
    edit_settings(&first.locations.settings, "showHidden", json!(false));
    env.creds(&first.locations.creds).set("p1", "https://nas.example/dav/", "hanako", Some("new")).unwrap();
    Pins::load(Some(first.locations.pins.clone())).clear("p1").unwrap();
    let text = fs::read_to_string(&first.locations.settings).unwrap();
    for _ in 0..2 {
        let run = env.start();
        assert!(run.events.is_empty(), "{:?}", run.events);
        assert_eq!(fs::read_to_string(&run.locations.settings).unwrap(), text);
        assert_eq!(env.creds(&run.locations.creds).info("p1").unwrap().unwrap().user, "hanako");
        assert!(Pins::load(Some(run.locations.pins)).info("p1").is_none());
    }
}

#[test]
fn a_move_that_fails_stays_on_the_old_folders_and_is_tried_again() {
    let env = Env::with_old_data();
    // Something in the way of one file
    fs::create_dir_all(env.app.local_dir().join("dav-pins.json")).unwrap();
    let run = env.start();
    assert_eq!(run.locations, Locations::old(&env.legacy));
    assert_eq!(run.locations.window_state, None);
    assert_eq!(names(&run.events), ["data-move-failed"]);
    assert!(!env.app.settings_jsonc().exists() && !env.app.secrets_dir().join("dav-creds.json").exists());
    assert!(!env.app.migration_state_json().exists());
    // The run goes on with the old files
    env.creds(&run.locations.creds).set("p1", "https://nas.example/dav/", "later", Some("x")).unwrap();

    fs::remove_dir(env.app.local_dir().join("dav-pins.json")).unwrap();
    let run = env.start();
    assert_eq!(names(&run.events), ["data-moved"]);
    assert_eq!(env.creds(&run.locations.creds).info("p1").unwrap().unwrap().user, "later");
}

#[test]
fn a_copy_left_by_a_stopped_move_is_replaced_by_the_latest_file() {
    let env = Env::with_old_data();
    // Placed before the process stopped, then the old version saved again
    fs::create_dir_all(env.app.root()).unwrap();
    fs::write(env.app.settings_jsonc(), "{ \"showHidden\": false }").unwrap();
    let run = env.start();
    assert_eq!(fs::read_to_string(&run.locations.settings).unwrap(), OLD_SETTINGS);
    assert_eq!(names(&run.events), ["data-kept-backup", "data-moved"]);
}

#[test]
fn broken_files_are_copied_as_they_are_and_not_written_over() {
    let env = Env::with_old_data();
    fs::write(env.old("settings.jsonc"), "{ \"showHidden\": tru").unwrap();
    fs::write(env.old("dav-creds.json"), "{ broken").unwrap();
    let run = env.start();
    assert_eq!(fs::read_to_string(&run.locations.settings).unwrap(), "{ \"showHidden\": tru");
    assert!(env.creds(&run.locations.creds).info("p1").is_err());
    assert_eq!(fs::read_to_string(&run.locations.creds).unwrap(), "{ broken");
    // Still broken after going back and forth
    fs::write(env.old("dav-creds.json"), r#"{"version":1,"migrated":true,"entries":{}}"#).unwrap();
    fs::write(env.old("settings.jsonc"), OLD_SETTINGS).unwrap();
    env.start();
    assert_eq!(fs::read_to_string(&run.locations.creds).unwrap(), "{ broken");
    assert_eq!(fs::read_to_string(&run.locations.settings).unwrap(), "{ \"showHidden\": tru");
}

#[cfg(unix)]
#[test]
fn an_old_folder_that_cannot_be_reached_is_not_taken_as_empty() {
    let env = Env::new();
    fs::create_dir_all(env.legacy.config.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(env.legacy.config.with_extension("unmounted"), &env.legacy.config).unwrap();
    let run = env.start();
    assert_eq!(run.locations, Locations::old(&env.legacy));
    assert!(!env.app.migration_state_json().exists());
}

#[test]
fn an_unreadable_record_never_copies_over_the_unified_folder() {
    let env = Env::with_old_data();
    let run = env.start();
    edit_settings(&run.locations.settings, "showHidden", json!(false));
    fs::write(env.app.migration_state_json(), "not json").unwrap();
    let again = env.start();
    assert_eq!(again.locations, run.locations);
    assert_eq!(names(&again.events), ["data-record-unreadable"]);
    assert_eq!(settings(&again.locations.settings)["showHidden"], false);
}

#[test]
fn once_moved_a_failure_does_not_go_back_to_the_old_folders() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    edit_settings(&now.settings, "showHidden", json!(false));
    edit_settings(&env.old("settings.jsonc"), "haptics", json!(true));
    // The lock cannot be taken
    let lock = env.app.local_dir().join("data.lock");
    fs::remove_file(&lock).unwrap();
    fs::create_dir(&lock).unwrap();
    let run = env.start();
    assert_eq!(run.locations, now);
    assert_eq!(names(&run.events), ["data-take-over-failed"]);
    assert_eq!(settings(&now.settings)["haptics"], false);
    // What the old version changed is taken over at a later start
    fs::remove_dir(&lock).unwrap();
    env.start();
    let after = settings(&now.settings);
    assert_eq!((&after["haptics"], &after["showHidden"]), (&json!(true), &json!(false)));
}

#[cfg(unix)]
#[test]
fn once_moved_a_linked_secrets_folder_does_not_go_back_to_the_old_folders() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    let elsewhere = env.app.root().with_file_name("elsewhere");
    fs::rename(env.app.secrets_dir(), &elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, env.app.secrets_dir()).unwrap();
    edit_settings(&env.old("settings.jsonc"), "haptics", json!(true));
    let run = env.start();
    assert_eq!(run.locations, now);
    assert_eq!(names(&run.events), ["data-taken-over"]);
    assert_eq!(env.creds(&now.creds).info("p1").unwrap().unwrap().user, "taro");
}

#[test]
fn moving_one_more_file_later_keeps_what_the_old_version_changed_in_the_others() {
    let env = Env::with_old_data();
    // As a version that moves one file less: the window state stays
    let now = prepare(&env.legacy, Some(env.app.clone()), false).locations;
    edit_settings(&env.old("settings.jsonc"), "haptics", json!(true));
    let run = env.start();
    assert_eq!(names(&run.events), ["data-taken-over", "data-moved"]);
    assert_eq!(settings(&now.settings)["haptics"], true);
    assert!(run.locations.window_state.unwrap().exists());
}

#[test]
fn an_element_without_an_id_is_skipped_and_does_not_replace_the_list() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    let add = |path: &Path, place: Value| {
        let mut places = settings(path)["places"].clone();
        places.as_array_mut().unwrap().push(place);
        edit_settings(path, "places", places);
    };
    let listed = || settings(&now.settings)["places"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    // Added here after the move, one of them by hand without an id
    add(&now.settings, json!({"id": "new", "name": "new", "url": "https://new.example/"}));
    add(&now.settings, json!({"name": "mine", "url": "https://mine.example/"}));
    // One written by hand into the old file, also without an id
    add(&env.old("settings.jsonc"), json!({"name": "hand", "url": "https://hand.example/"}));
    env.start();
    assert_eq!(listed(), ["nas", "box", "new", "mine"]);
    add(&env.old("settings.jsonc"), json!({"id": "old", "name": "old", "url": "https://old.example/"}));
    env.start();
    assert_eq!(listed(), ["nas", "box", "old", "new", "mine"]);
}

#[test]
fn takes_over_what_the_old_version_changed_item_by_item() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    // In the new version: a comment by hand, a new bookmark, a changed rule, another password
    let text = fs::read_to_string(&now.settings).unwrap().replace("\"showHidden\": true,", "/* mine */ \"showHidden\": true,");
    fs::write(&now.settings, text).unwrap();
    let mut bookmarks = settings(&now.settings)["bookmarks"].clone();
    bookmarks.as_array_mut().unwrap().push(json!({"id": "new", "place": "local", "dir": "/new", "name": "new"}));
    edit_settings(&now.settings, "bookmarks", bookmarks);
    let mut rules = settings(&now.settings)["rules"].clone();
    rules[1]["look"] = json!({"hue": 200});
    edit_settings(&now.settings, "rules", rules);
    env.creds(&now.creds).set("p1", "https://nas.example/dav/", "taro", Some("changed-in-new")).unwrap();

    // Back in the old version (it still sees the data from before the update): hidden files off, one
    // bookmark removed, one place added with its password, another folder view
    let old = env.old("settings.jsonc");
    edit_settings(&old, "showHidden", json!(false));
    edit_settings(&old, "bookmarks", json!([{ "id": "b1", "place": "local", "dir": "/home/u/Documents", "name": "Documents" }]));
    let mut places = settings(&old)["places"].clone();
    places.as_array_mut().unwrap().push(json!({"id": "p3", "name": "ftp", "url": "ftp://f.example/"}));
    edit_settings(&old, "places", places);
    let mut dirs = settings(&old)["dirs"].clone();
    dirs["/tmp"] = json!({"view": "grid", "viewChosen": true, "sortKey": "name", "sortOrder": "asc"});
    edit_settings(&old, "dirs", dirs);
    env.creds(&env.old("dav-creds.json")).set("p3", "ftp://f.example/", "f", Some("p3-pass")).unwrap();
    Pins::load(Some(env.old("dav-pins.json"))).set("p2", "sftp://box.example/home/u/", &"cd".repeat(32)).unwrap();

    let run = env.start();
    assert!(names(&run.events).iter().all(|n| *n == "data-taken-over"), "{:?}", run.events);
    let after = settings(&now.settings);
    assert_eq!(after["showHidden"], false);
    assert_eq!(ids(&after["bookmarks"]), ["b1", "new"]);
    assert_eq!(after["rules"][1]["look"]["hue"], 200);
    assert_eq!(ids(&after["places"]), ["p1", "p2", "p3"]);
    assert_eq!(after["dirs"].as_object().unwrap().len(), 3);
    assert!(fs::read_to_string(&now.settings).unwrap().contains("/* mine */"));
    let creds = entries(&now.creds);
    assert_eq!(creds["p1"]["password"], "changed-in-new");
    assert_eq!(creds["p3"]["password"], "p3-pass");
    assert!(creds["p2"]["key"].as_str().unwrap().starts_with("-----BEGIN"));
    let pins = Pins::load(Some(now.pins.clone()));
    assert!(pins.info("p1").is_some() && pins.info("p2").is_some());

    // Nothing left to take over
    let text = fs::read_to_string(&now.settings).unwrap();
    assert!(env.start().events.is_empty());
    assert_eq!(fs::read_to_string(&now.settings).unwrap(), text);
}

#[test]
fn a_place_removed_in_the_old_version_is_removed_with_its_password() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    let old = env.old("settings.jsonc");
    edit_settings(&old, "places", json!([{ "id": "p1", "name": "nas", "url": "https://nas.example/dav/" }]));
    env.creds(&env.old("dav-creds.json")).clear("p2").unwrap();
    env.start();
    assert_eq!(ids(&settings(&now.settings)["places"]), ["p1"]);
    assert_eq!(entries(&now.creds).as_object().unwrap().keys().collect::<Vec<_>>(), ["p1"]);
}

#[test]
fn an_old_file_that_was_emptied_or_recreated_removes_nothing() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    let creds = entries(&now.creds);
    let settings_before = settings(&now.settings);
    // The old version recreates its files with nothing in them
    fs::write(env.old("dav-creds.json"), r#"{"version":1,"migrated":true,"entries":{}}"#).unwrap();
    fs::write(env.old("dav-pins.json"), "{}").unwrap();
    edit_settings(&env.old("settings.jsonc"), "places", json!([]));
    edit_settings(&env.old("settings.jsonc"), "bookmarks", json!([]));
    for _ in 0..2 {
        env.start();
        assert_eq!(entries(&now.creds), creds);
        assert!(Pins::load(Some(now.pins.clone())).info("p1").is_some());
        let after = settings(&now.settings);
        assert_eq!(after["places"], settings_before["places"]);
        assert_eq!(after["bookmarks"], settings_before["bookmarks"]);
    }
    // Empty and missing files say nothing either
    fs::write(env.old("settings.jsonc"), "").unwrap();
    fs::remove_file(env.old("dav-creds.json")).unwrap();
    env.start();
    assert_eq!(entries(&now.creds), creds);
    assert_eq!(settings(&now.settings)["rules"], settings_before["rules"]);
}

#[test]
fn files_the_old_version_creates_later_only_add() {
    let env = Env::new();
    let now = env.start().locations;
    let store = SettingsFile::new(Some(now.settings.clone()));
    store.create(r#"{ "showHidden": true, "bookmarks": [{"id": "n", "place": "local", "dir": "/n", "name": "n"}] }"#).unwrap();
    fs::create_dir_all(&env.legacy.config).unwrap();
    fs::write(env.old("settings.jsonc"), r#"{ "showHidden": false, "bookmarks": [{"id": "o", "place": "local", "dir": "/o", "name": "o"}] }"#).unwrap();
    env.creds(&env.old("dav-creds.json")).set("p9", "https://h.example/", "u", Some("p")).unwrap();
    env.start();
    let after = settings(&now.settings);
    assert_eq!(after["showHidden"], true);
    assert_eq!(ids(&after["bookmarks"]), ["n", "o"]);
    assert_eq!(entries(&now.creds)["p9"]["user"], "u");
}

#[test]
fn the_same_folder_bookmarked_in_both_versions_is_not_listed_twice() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    for (path, id) in [(&now.settings, "here"), (&env.old("settings.jsonc"), "there")] {
        let mut bookmarks = settings(path)["bookmarks"].clone();
        bookmarks.as_array_mut().unwrap().push(json!({"id": id, "place": "local", "dir": "/same", "name": "same"}));
        edit_settings(path, "bookmarks", bookmarks);
    }
    env.start();
    assert_eq!(ids(&settings(&now.settings)["bookmarks"]), ["b1", "b2", "here"]);
}

#[test]
fn the_list_the_old_version_reordered_is_taken_with_its_order() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    let mut rules = settings(&env.old("settings.jsonc"))["rules"].clone();
    rules.as_array_mut().unwrap().reverse();
    edit_settings(&env.old("settings.jsonc"), "rules", rules);
    env.start();
    assert_eq!(ids(&settings(&now.settings)["rules"]), ["mine", "default-hidden"]);
}

#[test]
fn the_start_after_the_move_removes_the_old_files() {
    let env = Env::with_old_data();
    env.leave_other_files();
    let before = env.left();
    assert_eq!(names(&env.launch().events), ["data-moved"]);
    assert_eq!(env.left(), before);
    env.save_new_index();

    let run = env.launch();
    assert_eq!(names(&run.events), ["data-old-removed"]);
    assert_eq!(env.left(), ["data/dev.fixplor.app/fixplor.exe", "data/dev.fixplor.app/instance.lock"]);
    // The window-state plugin makes this one again at every end of the app
    assert!(env.legacy.config.is_dir());
    assert_eq!(env.creds(&run.locations.creds).info("p1").unwrap().unwrap().user, "taro");
    assert_eq!(fs::read_to_string(&run.locations.settings).unwrap(), OLD_SETTINGS);
    assert!(Pins::load(Some(run.locations.pins)).info("p1").is_some());
    assert!(env.launch().events.is_empty());
}

#[test]
fn the_old_index_stays_until_a_new_one_is_saved() {
    let env = Env::with_old_data();
    env.leave_other_files();
    env.launch();
    let run = env.launch();
    assert_eq!(fs::read_to_string(&run.locations.index_old).unwrap(), "old");
    assert!(env.legacy.cache.join("dir-index.txt").is_file());
    env.save_new_index();
    env.launch();
    assert!(!run.locations.index_old.exists() && !env.legacy.cache.join("dir-index.txt").exists());
}

#[test]
fn an_old_file_stays_while_ours_cannot_stand_in_for_it() {
    let env = Env::with_old_data();
    let now = env.launch().locations;
    // Broken by hand, gone, and one which no version could read, so it was never taken over
    fs::write(&now.settings, "{ \"showHidden\": tru").unwrap();
    fs::remove_file(&now.creds).unwrap();
    fs::write(env.old("dav-pins.json"), "{ broken").unwrap();
    env.launch();
    for name in ["settings.jsonc", "dav-creds.json", "dav-pins.json"] {
        assert!(env.old(name).exists(), "{name}");
    }
    assert!(!env.old(".window-state.json").exists());
}

#[test]
fn the_old_files_stay_once_ours_were_seen_missing_or_broken() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    fs::remove_file(&now.creds).unwrap();
    fs::write(&now.settings, "{ broken").unwrap();
    env.launch();
    // Made anew, with only some of it entered again
    fs::write(&now.settings, "{}").unwrap();
    env.creds(&now.creds).set("p1", "https://nas.example/dav/", "taro", Some("entered-again")).unwrap();
    env.launch();
    env.launch();
    assert!(env.old("settings.jsonc").exists() && env.old("dav-creds.json").exists());
    // The rest goes
    assert!(!env.old("dav-pins.json").exists());
}

#[test]
fn a_broken_note_of_what_was_seen_brings_no_removed_password_back() {
    let env = Env::with_old_data();
    let now = env.start().locations;
    env.creds(&now.creds).clear("p1").unwrap();
    fs::write(env.app.secrets_dir().join("legacy-seen.json"), "{ broken").unwrap();
    env.launch();
    assert!(env.creds(&now.creds).info("p1").unwrap().is_none());
}

#[test]
fn nothing_is_removed_while_a_variable_replaces_the_unified_folder() {
    let env = Env::with_old_data();
    env.launch();
    let before = env.left();
    let run = env.launch_with(&|name| (name == "THREEPINO_WORKS_HOME").then(|| "elsewhere".into()));
    assert!(run.events.is_empty(), "{:?}", run.events);
    assert_eq!(env.left(), before);
    assert!(!old::retired(&env.app));
    env.launch();
    assert!(!env.old("dav-creds.json").exists());
}

#[test]
fn what_an_older_version_changed_is_taken_over_before_the_removal() {
    let env = Env::with_old_data();
    let now = env.launch().locations;
    env.creds(&env.old("dav-creds.json")).set("p3", "ftp://f.example/", "f", Some("p3-pass")).unwrap();
    // Removed here after the move: not brought back, and no reason to keep the old file
    env.creds(&now.creds).clear("p1").unwrap();
    let run = env.launch();
    assert_eq!(names(&run.events), ["data-taken-over", "data-old-removed"]);
    assert_eq!(entries(&now.creds).as_object().unwrap().keys().collect::<Vec<_>>(), ["p2", "p3"]);
    assert!(!env.old("dav-creds.json").exists());
}

#[test]
fn a_password_is_taken_over_also_without_a_note_of_what_was_seen() {
    let env = Env::with_old_data();
    let now = env.launch().locations;
    fs::remove_file(env.app.secrets_dir().join("legacy-seen.json")).unwrap();
    env.creds(&env.old("dav-creds.json")).set("p3", "ftp://f.example/", "f", Some("p3-pass")).unwrap();
    env.creds(&now.creds).set("p1", "https://nas.example/dav/", "taro", Some("changed-here")).unwrap();
    env.launch();
    assert_eq!(entries(&now.creds)["p3"]["password"], "p3-pass");
    assert_eq!(entries(&now.creds)["p1"]["password"], "changed-here");
    assert!(!env.old("dav-creds.json").exists());
}

#[test]
fn nothing_is_removed_while_the_take_over_fails() {
    let env = Env::with_old_data();
    let now = env.launch().locations;
    edit_settings(&env.old("settings.jsonc"), "haptics", json!(true));
    fs::write(&now.settings, "{ broken").unwrap();
    let before = env.left();
    let run = env.launch();
    assert_eq!(names(&run.events), ["data-take-over-failed"]);
    assert_eq!(env.left(), before);
    assert!(!old::retired(&env.app));
    // Mended: taken over. Ours was seen broken, so the old one stays
    fs::write(&now.settings, "{}").unwrap();
    env.launch();
    assert_eq!(settings(&now.settings)["haptics"], true);
    assert!(env.old("settings.jsonc").exists() && !env.old("dav-creds.json").exists());
}

#[test]
fn nothing_is_taken_over_once_the_removal_has_begun() {
    let env = Env::with_old_data();
    env.launch();
    let now = env.launch().locations;
    // An older version which runs again finds nothing and starts anew
    fs::write(env.old("settings.jsonc"), r#"{ "showHidden": false }"#).unwrap();
    env.creds(&env.old("dav-creds.json")).set("p9", "https://h.example/", "u", Some("p")).unwrap();
    let text = fs::read_to_string(&now.settings).unwrap();
    env.launch();
    assert_eq!(fs::read_to_string(&now.settings).unwrap(), text);
    assert!(env.creds(&now.creds).info("p9").unwrap().is_none());
    assert!(!env.old("settings.jsonc").exists() && !env.old("dav-creds.json").exists());
}

#[test]
fn nothing_is_removed_while_an_old_file_gives_a_read_error() {
    let env = Env::with_old_data();
    env.launch();
    // A folder in its place
    fs::remove_file(env.old("dav-pins.json")).unwrap();
    fs::create_dir(env.old("dav-pins.json")).unwrap();
    env.launch();
    assert!(env.old("dav-creds.json").exists());
    assert!(!old::retired(&env.app));
}

#[cfg(unix)]
#[test]
fn an_old_file_which_is_a_link_stays() {
    let env = Env::with_old_data();
    env.launch();
    // Kept with the user's dotfiles
    let elsewhere = env.legacy.home.join("dotfiles-creds.json");
    fs::rename(env.old("dav-creds.json"), &elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, env.old("dav-creds.json")).unwrap();
    env.launch();
    assert!(env.old("dav-creds.json").symlink_metadata().is_ok() && elsewhere.exists());
    assert!(!env.old("settings.jsonc").exists());
}

/// A link to a folder: a symlink, on Windows a junction (which needs no privilege)
fn link_dir(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    {
        // `mklink` takes a `/` as the start of an option
        let native = |path: &Path| path.components().collect::<std::path::PathBuf>();
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(native(link)).arg(native(target)).output().unwrap();
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
    }
}

#[test]
fn nothing_goes_from_an_old_folder_which_is_a_link() {
    let env = Env::with_old_data();
    env.launch();
    // Kept with the user's dotfiles
    let elsewhere = env.legacy.home.join("dotfiles");
    fs::rename(&env.legacy.config, &elsewhere).unwrap();
    link_dir(&elsewhere, &env.legacy.config);
    env.launch();
    for name in ["settings.jsonc", "dav-creds.json", "dav-pins.json", ".window-state.json"] {
        assert!(elsewhere.join(name).is_file(), "{name}");
    }
    // The data folder is no link
    assert!(!env.legacy.logs.exists());
}

#[test]
fn what_cannot_be_removed_goes_at_a_later_start() {
    let env = Env::with_old_data();
    env.leave_other_files();
    env.launch();
    env.save_new_index();
    let held = env.legacy.cache.join("dir-index.txt");
    #[cfg(unix)]
    let keep = |on: bool| {
        use std::os::unix::fs::PermissionsExt;
        let mode = if on { 0o500 } else { 0o700 };
        fs::set_permissions(&env.legacy.cache, fs::Permissions::from_mode(mode)).unwrap();
    };
    #[cfg(unix)]
    keep(true);
    #[cfg(windows)]
    let open = {
        use std::os::windows::fs::OpenOptionsExt;
        // Others may read it, not remove it
        fs::OpenOptions::new().read(true).share_mode(1).open(&held).unwrap()
    };
    let run = env.launch();
    assert_eq!(names(&run.events), ["data-old-removed", "data-old-failed"]);
    assert!(held.is_file());
    assert!(!env.old("dav-creds.json").exists());

    #[cfg(unix)]
    keep(false);
    #[cfg(windows)]
    drop(open);
    assert_eq!(names(&env.launch().events), ["data-old-removed"]);
    assert!(!held.exists());
}

#[test]
fn the_old_encrypted_credentials_go_once_ours_can_be_read_on_android() {
    let launch = |env: &Env| {
        let mut run = prepare(&env.legacy, Some(env.app.clone()), false);
        run.remove_old(&|_| None);
    };
    for with_ours in [true, false] {
        let env = if with_ours { Env::with_old_data() } else { Env::new() };
        let secrets = env.legacy.config.join("files").join("secrets");
        fs::create_dir_all(&secrets).unwrap();
        fs::write(secrets.join("0a1b.bin"), "sealed").unwrap();
        launch(&env);
        assert!(secrets.exists());
        launch(&env);
        assert_eq!(secrets.exists(), !with_ours);
    }
}
