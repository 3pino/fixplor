//! Removes what the versions before left in their folders. The conditions which hold for every file are
//! `app_paths::old`'s; this names the files and judges what replaced them.

use super::takeover::{self, DataFile, Kind};
use super::{lock, Legacy, INDEX_FILE, INDEX_IGNORE_FILE, NETWORK_INDEX_FILE};
use app_paths::old::{self, Earlier, Item, Places, Refused};
use app_paths::AppPaths;
use std::ffi::OsString;
use std::io;

/// What the removal needs from the start of this run
#[derive(Debug)]
pub(super) struct Cleanup {
    pub app: AppPaths,
    pub legacy: Legacy,
    pub desktop: bool,
    /// Whether the move was recorded before this run
    pub earlier: Earlier,
    /// The same for the index exclusions, which are moved on their own
    pub ignore_moved: bool,
}

impl Cleanup {
    pub fn run(&self, env: &dyn Fn(&str) -> Option<OsString>, events: &mut Vec<(&'static str, u32)>) {
        // Not while another start takes over or removes
        let Ok(_lock) = lock(&self.app) else { return };
        let files = takeover::files(&self.legacy, &self.app, self.desktop);
        // Once the removal begins nothing is taken over any more, so what is there now is taken over first
        if !old::retired(&self.app) && !takeover::run(&self.app, &files, events) {
            return;
        }
        // A read error may pass: nothing is retired while there is one
        let unreadable = |file: &DataFile| matches!(std::fs::read(&file.old), Err(e) if e.kind() != io::ErrorKind::NotFound);
        if files.iter().any(unreadable) {
            return;
        }
        let places = Places { app: &self.app, earlier: self.earlier, home: &self.legacy.home, overrides: &[], env };
        match old::remove(&places, &self.items(&files)) {
            Ok(done) => {
                if done.removed > 0 {
                    events.push(("data-old-removed", done.removed as u32));
                }
                if !done.failed.is_empty() {
                    events.push(("data-old-failed", done.failed.len() as u32));
                }
            }
            Err(Refused::Replaced | Refused::NotMoved) => {}
            Err(_) => events.push(("data-old-failed", 0)),
        }
    }

    /// In the order they go
    fn items(&self, files: &[DataFile]) -> Vec<Item> {
        let Legacy { config, data, cache, logs, .. } = &self.legacy;
        let carried = |kind| files.iter().any(|f| f.kind == kind && takeover::carried(f) && !takeover::lost(&self.app, f));
        let creds = carried(Kind::Creds);
        let pins = carried(Kind::Pins);
        let ignore = self.ignore_moved && crate::settings::index_ignore_readable(&self.app.local_dir().join(INDEX_IGNORE_FILE));

        // The `.tmp` ones are of writes which a version before did not finish
        let mut items: Vec<Item> = [
            (takeover::SETTINGS_FILE, carried(Kind::Settings)),
            (takeover::CREDS_FILE, creds),
            ("dav-creds.json.tmp", creds),
            (takeover::PINS_FILE, pins),
            ("dav-pins.json.tmp", pins),
            (INDEX_IGNORE_FILE, ignore),
            // A window position is no loss
            (takeover::WINDOW_FILE, true),
        ]
        .into_iter()
        .map(|(name, ready)| Item::file(config, config.join(name), ready))
        .collect();
        // What is made again. The old index is searched until a new one is saved: with every drive left to the index
        // service, that can be many starts later
        let indexed = self.app.cache_dir().join(INDEX_FILE).is_file();
        for (top, name, ready) in [(data, INDEX_FILE, indexed), (cache, INDEX_FILE, indexed), (data, NETWORK_INDEX_FILE, true)] {
            items.push(Item::file(top, top.join(name), ready));
        }
        for top in [data, cache] {
            items.push(Item::file(top, top.join(INDEX_FILE).with_extension("txt.tmp"), true));
        }
        // A run which could not move keeps the network index there
        items.push(Item::folder(data, data.join("network-index"), true));
        if let Some(top) = logs.parent() {
            items.push(Item::folder(top, logs, true));
        }
        // The folders stay: they hold the web view's data and the instance lock, and the window-state plugin makes
        // the one of the settings again at every end of the app
        if !self.desktop {
            // Up to 0.1.24 the credentials were kept here, encrypted. No version reads them any more
            let secrets = config.join("files").join("secrets");
            let replaced = takeover::readable(Kind::Creds, &self.app.secrets_dir().join(takeover::CREDS_FILE))
                && !files.iter().any(|f| f.kind == Kind::Creds && takeover::lost(&self.app, f));
            items.push(Item::folder(config, &secrets, replaced));
            items.push(Item::empty_folder(config, secrets));
        }
        items
    }
}
