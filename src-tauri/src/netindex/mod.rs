//! The jump index of the network places. It is made here (by walking a place, or received from the Pinohub server),
//! kept per place under `cache/network-index/` (for the current user only: it holds file names) and searched here.
//!
//! - Pinohub Share: the server's list of the share. Without it (an older server), the share is walked as any place.
//! - Other places: a result which another device of the user keeps on the server is used; a walk which got
//!   everything is sent there.

mod entries;
pub mod mounts;
mod power;
mod remote;
#[cfg(test)]
mod tests;

use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::future::BoxFuture;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Notify;

pub use entries::Entries;
use entries::{child_of, Walk};
pub(crate) use entries::{skips, Stamps};
use remote::{Fetched, Server};

use crate::fs::dirindex::{DirIndex, Ignore};
use crate::fs::jump::{self, Anchor, NetworkHit};
use crate::fs::{name, FsResult, Kind};
use crate::webdav::commands::Conns;
use crate::webdav::DavEntry;

/// How long a result counts as current
const FRESH: u64 = 5 * 60_000;
/// How long after a failure a place is left alone
const RETRY: u64 = 60_000;
/// While the first walk of a place goes on, how often what it found is told
const PUBLISH: Duration = Duration::from_millis(250);
/// How often a walk which can be gone on with is saved
const SAVE_WALK: Duration = Duration::from_secs(30);

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64)
}

/// A place to search
#[derive(Debug, Clone, Deserialize)]
pub struct Target {
    pub id: String,
    pub url: String,
    /// It is known not to connect now (the account, the certificate, Pinohub): it is not walked
    #[serde(default)]
    pub held: bool,
    /// The place is on Pinohub Share: its folder there (the top of the share is empty)
    pub share: Option<String>,
}

/// The setting of this device: whether it makes the indexes of network places again
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Rebuild {
    #[default]
    On,
    /// Not while the OS saves power
    Battery,
    Off,
}

#[derive(Debug, Default, Clone, Deserialize)]
pub struct Config {
    /// The address of the server which Pinohub holds
    pub server: Option<String>,
    #[serde(default)]
    pub rebuild: Rebuild,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Status {
    /// A place which has nothing yet is being read
    pub building: bool,
    /// Places of which a part is not in the index
    pub partial: Vec<String>,
}

/// What a walk may do on this device
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub folders: Option<usize>,
    pub time: Option<Duration>,
    /// A walk which stops is saved and gone on with, and one which the OS's power saving stopped waits
    pub resume: bool,
    /// Between two listings
    pub gap: Duration,
}

impl Limits {
    /// A PC walks a place to the end. A phone does not (its connection and battery)
    pub fn device() -> Self {
        let gap = Duration::from_millis(60);
        if cfg!(target_os = "android") {
            Self { folders: Some(512), time: Some(Duration::from_secs(30)), resume: false, gap }
        } else {
            Self { folders: None, time: None, resume: true, gap }
        }
    }
}

/// A listing as the index takes it
#[derive(Debug, Default)]
pub struct Listing {
    pub dirs: Vec<String>,
    pub files: Vec<String>,
    /// What the folder looks like: the names, sizes and times of everything in it, the hidden ones too
    pub stamp: u64,
}

/// What the index asks of the app
pub trait Env: Send + Sync + 'static {
    /// The folders and files directly in `dir` of a place, without the hidden ones. A `url` without a scheme is
    /// the folder of a mount
    fn list<'a>(&'a self, place: &'a str, url: &'a str, dir: &'a str) -> BoxFuture<'a, FsResult<Listing>>;
    /// The exclusions of the local index
    fn ignored(&self) -> Vec<String>;
    /// Whether the OS saves power
    fn saving(&self) -> BoxFuture<'_, bool>;
    fn changed(&self, status: Status);
}

/// The names of a listing which belong to the index, and what the folder looks like
pub fn split(listing: &[DavEntry]) -> Listing {
    let mut out = Listing::default();
    for entry in listing.iter().filter(|e| !e.hidden && !e.name.starts_with('.')) {
        match entry.kind {
            Kind::Dir => out.dirs.push(entry.path.clone()),
            Kind::File => out.files.push(entry.path.clone()),
        }
    }
    out.stamp = stamp_of(listing);
    out
}

/// What a folder looks like (see `Listing::stamp`)
pub(crate) fn stamp_of(listing: &[DavEntry]) -> u64 {
    let mut all: Vec<&DavEntry> = listing.iter().collect();
    all.sort_by(|a, b| a.name.cmp(&b.name));
    let mut stamp = DefaultHasher::new();
    for entry in all {
        (&entry.name, matches!(entry.kind, Kind::Dir), entry.size, entry.modified).hash(&mut stamp);
    }
    stamp.finish()
}

/// Where a place is, for the exclusions which are paths: the path of its address, or the folder of a mount
pub(crate) fn base_of(url: &str) -> &str {
    match url.split_once("://") {
        Some((_, rest)) => rest.find('/').map_or("", |at| &rest[at..]),
        None => url,
    }
}

/// The exclusions for what is inside a place. Those which name the place itself are left out: `/run` is not
/// meant for a share which is mounted below it
pub(crate) fn ignore_inside(patterns: &[String], base: &str) -> Ignore {
    let base = base.trim_end_matches(['/', '\\']);
    let name = base.rsplit(['/', '\\']).next().unwrap_or(base);
    let inside: Vec<String> = patterns.iter().filter(|p| base.is_empty() || !Ignore::new(std::slice::from_ref(p)).skips(name, base)).cloned().collect();
    Ignore::new(&inside)
}

#[derive(Default)]
struct Place {
    url: String,
    held: bool,
    share: Option<String>,
    /// Another one each time what is known of the place is dropped: a walk going on then stops
    generation: u64,
    entries: Arc<Entries>,
    /// When the reading of what `entries` holds began (ms since the epoch). 0: nothing yet
    built: u64,
    /// It is not walked again before this (ms since the epoch)
    until: u64,
    partial: bool,
    /// `entries` is the server's list of the share
    from_share: bool,
    /// Of the share's list, or of the kept index last received
    etag: Option<String>,
    walking: bool,
    /// Folders opened while a walk goes on: they are newer than what it listed
    opened: BTreeMap<String, (Vec<String>, Vec<String>)>,
    /// The walk stopped because the OS saves power
    paused: bool,
}

/// The first line of the file of a place
#[derive(Serialize, Deserialize)]
struct Header {
    url: String,
    built: u64,
    until: u64,
    partial: bool,
    from_share: bool,
    etag: Option<String>,
}

#[derive(Serialize)]
struct SavedWalk<'a> {
    url: &'a str,
    walk: &'a Walk,
}

#[derive(Deserialize)]
struct LoadedWalk {
    url: String,
    walk: Walk,
}

#[derive(Default)]
struct Inner {
    places: BTreeMap<String, Place>,
    config: Config,
    queue: VecDeque<String>,
    /// The place being worked on, and which of its generations
    active: Option<(String, u64)>,
    running: bool,
    /// The server did not answer: it is not asked before this (ms since the epoch)
    server_down_until: u64,
    /// Keys whose index on the server is to be removed
    unshare: BTreeSet<String>,
    unshare_now: bool,
    /// The files of places which are no more were removed
    swept: bool,
    generation: u64,
}

impl Inner {
    fn walks(&self, place: &Place, now: u64) -> bool {
        !place.held && self.config.rebuild != Rebuild::Off && now >= place.until
    }

    /// Whether there is something to do for the place
    fn wants(&self, place: &Place, now: u64) -> bool {
        let server = self.config.server.is_some() && now >= self.server_down_until && (place.share.is_some() || remote::key_of(&place.url).is_some());
        server || self.walks(place, now)
    }
}

enum End {
    Walked,
    /// The place does not connect
    Broken,
    Paused,
    Stopped,
}

pub struct NetworkIndex {
    /// Without a folder, it is held while the app runs only
    dir: Option<PathBuf>,
    env: Box<dyn Env>,
    limits: Limits,
    inner: Mutex<Inner>,
    wake: Notify,
}

impl NetworkIndex {
    pub fn new(dir: Option<PathBuf>, env: Box<dyn Env>, limits: Limits) -> Self {
        let unshare: BTreeSet<String> = dir.as_deref().and_then(|dir| std::fs::read(dir.join("unshare.json")).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
        let inner = Inner { unshare_now: !unshare.is_empty(), unshare, ..Inner::default() };
        Self { dir, env, limits, inner: Mutex::new(inner), wake: Notify::new() }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn file(dir: &Path, id: &str, kind: &str) -> PathBuf {
        dir.join(format!("{:x}.{kind}", Sha256::digest(id.as_bytes())))
    }

    fn delete_files(&self, id: &str) {
        let Some(dir) = &self.dir else { return };
        for kind in ["idx", "walk"] {
            let _ = std::fs::remove_file(Self::file(dir, id, kind));
        }
    }

    /// Removes what is of places which are no more (removed while the app did not run)
    fn sweep(&self, targets: &[Target]) {
        let Some(dir) = &self.dir else { return };
        let kept: BTreeSet<PathBuf> = targets.iter().flat_map(|t| ["idx", "walk"].map(|kind| Self::file(dir, &t.id, kind))).collect();
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "idx" || e == "walk") && !kept.contains(&path) {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    /// What was saved of the place (nothing: none, of another address, or not readable)
    fn load(&self, target: &Target) -> Place {
        let mut place = Place { url: target.url.clone(), ..Place::default() };
        let Some(text) = self.dir.as_deref().and_then(|dir| std::fs::read_to_string(Self::file(dir, &target.id, "idx")).ok()) else { return place };
        let (first, rest) = text.split_once('\n').unwrap_or((&text, ""));
        match serde_json::from_str::<Header>(first) {
            Ok(header) if header.url == target.url => {
                place.entries = Arc::new(Entries::parse(rest));
                place.built = header.built;
                place.until = header.until.min(now_ms() + FRESH);
                place.partial = header.partial;
                place.from_share = header.from_share;
                place.etag = header.etag;
            }
            _ => self.delete_files(&target.id),
        }
        place
    }

    fn save(&self, id: &str) {
        let Some(dir) = &self.dir else { return };
        let (header, entries) = {
            let inner = self.lock();
            let Some(p) = inner.places.get(id) else { return };
            (Header { url: p.url.clone(), built: p.built, until: p.until, partial: p.partial, from_share: p.from_share, etag: p.etag.clone() }, p.entries.clone())
        };
        let Ok(mut text) = serde_json::to_string(&header) else { return };
        text.push('\n');
        entries.write(&mut text);
        // a cache: it is made again when it cannot be written
        let _ = app_paths::fs::atomic_write(&Self::file(dir, id, "idx"), text.as_bytes());
    }

    fn save_walk(&self, id: &str, url: &str, walk: &Walk) {
        let Some(dir) = &self.dir else { return };
        if let Ok(bytes) = serde_json::to_vec(&SavedWalk { url, walk }) {
            let _ = app_paths::fs::atomic_write(&Self::file(dir, id, "walk"), &bytes);
        }
    }

    fn load_walk(&self, id: &str, url: &str) -> Option<Walk> {
        let bytes = std::fs::read(Self::file(self.dir.as_deref()?, id, "walk")).ok()?;
        let saved: LoadedWalk = serde_json::from_slice(&bytes).ok()?;
        (saved.url == url && !saved.walk.done()).then_some(saved.walk)
    }

    fn delete_walk(&self, id: &str) {
        if let Some(dir) = &self.dir {
            let _ = std::fs::remove_file(Self::file(dir, id, "walk"));
        }
    }

    fn save_unshare(&self, keys: &BTreeSet<String>) {
        let Some(dir) = &self.dir else { return };
        if let Ok(bytes) = serde_json::to_vec(keys) {
            let _ = app_paths::fs::atomic_write(&dir.join("unshare.json"), &bytes);
        }
    }

    pub fn status(&self) -> Status {
        let inner = self.lock();
        let now = now_ms();
        let waits = |id: &String| inner.places.get(id).is_some_and(|p| p.built == 0 && !p.paused && (p.walking || p.share.is_some() || inner.walks(p, now)));
        let building = inner.queue.iter().chain(inner.active.as_ref().map(|(id, _)| id)).any(waits);
        Status { building, partial: inner.places.iter().filter(|(_, p)| p.partial).map(|(id, _)| id.clone()).collect() }
    }

    fn publish(&self) {
        self.env.changed(self.status());
    }

    /// The places to search are these. Whether `run` is to be started (a walk which was saved goes on)
    pub fn sync(&self, targets: Vec<Target>, config: Config) -> bool {
        let start = {
            let mut inner = self.lock();
            // a new address, or a place which connects again: the server is asked at once
            if inner.config.server != config.server || targets.iter().any(|t| !t.held && inner.places.get(&t.id).is_some_and(|p| p.held)) {
                inner.server_down_until = 0;
            }
            inner.config = config;
            let gone: Vec<String> = inner.places.iter().filter(|(id, p)| !targets.iter().any(|t| &t.id == *id && t.url == p.url)).map(|(id, _)| id.clone()).collect();
            for id in gone {
                inner.places.remove(&id);
                self.delete_files(&id);
            }
            if !inner.swept {
                inner.swept = true;
                self.sweep(&targets);
            }
            let mut saved = false;
            for target in targets {
                if !inner.places.contains_key(&target.id) {
                    let mut place = self.load(&target);
                    inner.generation += 1;
                    place.generation = inner.generation;
                    // a place which is there (again) is not removed from the server
                    if remote::key_of(&target.url).is_some_and(|key| inner.unshare.remove(&key)) {
                        self.save_unshare(&inner.unshare);
                    }
                    if self.limits.resume && self.dir.as_deref().is_some_and(|dir| Self::file(dir, &target.id, "walk").exists()) {
                        place.until = 0;
                        inner.queue.push_back(target.id.clone());
                        saved = true;
                    }
                    inner.places.insert(target.id.clone(), place);
                }
                if let Some(place) = inner.places.get_mut(&target.id) {
                    place.held = target.held;
                    place.share = target.share;
                }
            }
            saved && self.start(&mut inner)
        };
        self.publish();
        start
    }

    /// Looks again at what is due (`only`: at one place). Whether `run` is to be started
    pub fn refresh(&self, only: Option<&str>) -> bool {
        let (start, added) = {
            let mut inner = self.lock();
            let now = now_ms();
            let wanted: Vec<String> = inner
                .places
                .iter()
                .filter(|(id, p)| only.is_none_or(|only| only == id.as_str()) && inner.wants(p, now))
                .filter(|(id, p)| !inner.queue.contains(id) && !inner.active.as_ref().is_some_and(|(active, generation)| active == *id && *generation == p.generation))
                .map(|(id, _)| id.clone())
                .collect();
            let added = !wanted.is_empty();
            inner.queue.extend(wanted);
            inner.unshare_now = !inner.unshare.is_empty();
            (self.start(&mut inner), added)
        };
        if added {
            self.publish();
        }
        start
    }

    fn start(&self, inner: &mut Inner) -> bool {
        if inner.running {
            self.wake.notify_one();
            false
        } else if inner.queue.is_empty() && !inner.unshare_now {
            false
        } else {
            inner.running = true;
            true
        }
    }

    /// The place did not connect: it is left alone for a while
    pub fn suspend(&self, id: &str) {
        if let Some(place) = self.lock().places.get_mut(id) {
            place.until = place.until.max(now_ms() + RETRY);
        }
    }

    /// What is known of the place is dropped (its account or certificate changed)
    pub fn forget(&self, id: &str) {
        {
            let mut inner = self.lock();
            inner.generation += 1;
            let generation = inner.generation;
            if let Some(place) = inner.places.get_mut(id) {
                *place = Place { url: std::mem::take(&mut place.url), held: place.held, share: place.share.take(), generation, ..Place::default() };
            }
        }
        self.delete_files(id);
        self.publish();
    }

    /// The user does not have this address searched any more: what the server keeps of it goes (later, without a
    /// connection). Whether `run` is to be started
    pub fn unshare(&self, url: &str) -> bool {
        let Some(key) = remote::key_of(url) else { return false };
        let mut inner = self.lock();
        inner.unshare.insert(key);
        inner.unshare_now = true;
        self.save_unshare(&inner.unshare);
        self.start(&mut inner)
    }

    /// The exclusions changed: every place is read again when it is next looked at
    pub fn reconfigured(&self) {
        for place in self.lock().places.values_mut() {
            place.until = 0;
            place.etag = None;
        }
    }

    /// The exclusions for a place, and where the place is
    fn exclusions<'a>(&self, url: &'a str) -> (Ignore, &'a str) {
        let base = base_of(url);
        (ignore_inside(&self.env.ignored(), base), base)
    }

    /// A folder was opened: what is directly in it is so now
    pub fn opened(&self, id: &str, url: &str, dir: &str, listing: &[DavEntry]) {
        let Listing { mut dirs, mut files, .. } = split(listing);
        let (ignore, base) = self.exclusions(url);
        dirs.retain(|path| !skips(&ignore, base, path));
        files.retain(|path| !skips(&ignore, base, path));
        {
            let mut inner = self.lock();
            let Some(place) = inner.places.get_mut(id).filter(|p| p.url == url) else { return };
            // not a folder the index leaves out (hidden, or below a name with a dot)
            if !dir.is_empty() && !place.entries.dirs.contains(dir) {
                return;
            }
            if place.walking {
                place.opened.insert(dir.to_string(), (dirs.clone(), files.clone()));
            }
            if !Arc::make_mut(&mut place.entries).set_children(dir, &dirs, &files) {
                return;
            }
        }
        self.save(id);
        self.publish();
    }

    /// Does what is queued, one place after the other
    pub async fn run(&self) {
        loop {
            self.remove_from_server().await;
            let next = {
                let mut inner = self.lock();
                let next = inner.queue.pop_front();
                inner.active = next.as_ref().and_then(|id| inner.places.get(id).map(|p| (id.clone(), p.generation)));
                next
            };
            if let Some(id) = next {
                self.process(&id).await;
                self.lock().active = None;
                self.publish();
                continue;
            }
            if self.limits.resume && self.lock().places.values().any(|p| p.paused) {
                tokio::select! {
                    () = tokio::time::sleep(Duration::from_millis(RETRY)) => {
                        let mut inner = self.lock();
                        let paused: Vec<String> = inner.places.iter().filter(|(_, p)| p.paused).map(|(id, _)| id.clone()).collect();
                        inner.queue.extend(paused);
                    }
                    () = self.wake.notified() => {}
                }
                continue;
            }
            let mut inner = self.lock();
            if inner.queue.is_empty() && !inner.unshare_now {
                inner.running = false;
                return;
            }
        }
    }

    async fn remove_from_server(&self) {
        let (server, keys) = {
            let mut inner = self.lock();
            if !std::mem::take(&mut inner.unshare_now) {
                return;
            }
            (inner.config.server.as_deref().and_then(Server::new), inner.unshare.clone())
        };
        let Some(server) = server else { return };
        for key in keys {
            // without a connection it stays for later
            if !server.delete(&key).await {
                return;
            }
            let mut inner = self.lock();
            inner.unshare.remove(&key);
            self.save_unshare(&inner.unshare);
        }
    }

    /// Changes a place, unless it was dropped meanwhile
    fn change<T>(&self, id: &str, generation: u64, change: impl FnOnce(&mut Place) -> T) -> Option<T> {
        self.lock().places.get_mut(id).filter(|p| p.generation == generation).map(change)
    }

    /// The server did not answer: the other places do not wait for it each in turn
    fn server_down(&self) {
        self.lock().server_down_until = now_ms() + RETRY;
    }

    async fn process(&self, id: &str) {
        let Some((url, share, generation, server, from_share, etag)) = ({
            let inner = self.lock();
            let server = inner.config.server.clone().filter(|_| now_ms() >= inner.server_down_until);
            inner.places.get(id).map(|p| (p.url.clone(), p.share.clone(), p.generation, server, p.from_share, p.etag.clone()))
        }) else {
            return;
        };
        if let Some(server) = server.as_deref().and_then(Server::new) {
            if let Some(prefix) = &share {
                let fetched = server.share(etag.as_deref().filter(|_| from_share)).await;
                if matches!(fetched, Fetched::Unreachable) {
                    self.server_down();
                }
                match fetched {
                    Fetched::Got { entries, etag, .. } => {
                        let (ignore, base) = self.exclusions(&url);
                        let mut entries = entries.under(prefix);
                        entries.retain_wanted(&ignore, base);
                        let entries = Arc::new(entries);
                        self.change(id, generation, |p| {
                            let now = now_ms();
                            (p.entries, p.built, p.until, p.partial, p.from_share, p.etag, p.paused) = (entries, now, now + FRESH, false, true, etag, false);
                        });
                        self.delete_walk(id);
                        self.save(id);
                        return;
                    }
                    Fetched::Same => {
                        self.change(id, generation, |p| p.until = now_ms() + FRESH);
                        self.save(id);
                        return;
                    }
                    // no share there, or a server from before this API: as any other place
                    Fetched::Missing => {}
                    // what was received before stays
                    Fetched::Failed | Fetched::Unreachable if from_share => return,
                    Fetched::Failed | Fetched::Unreachable => {}
                }
            } else if let Some(key) = remote::key_of(&url) {
                let fetched = server.index(&key, etag.as_deref()).await;
                if matches!(fetched, Fetched::Unreachable) {
                    self.server_down();
                }
                if let Fetched::Got { mut entries, etag, age_ms } = fetched {
                    let (ignore, base) = self.exclusions(&url);
                    entries.retain_wanted(&ignore, base);
                    let newer = self.change(id, generation, |p| {
                        let began = now_ms().saturating_sub(age_ms);
                        p.etag = etag;
                        let newer = began > p.built;
                        if newer {
                            (p.entries, p.built, p.until, p.partial, p.from_share) = (Arc::new(entries), began, began + FRESH, false, false);
                        }
                        newer
                    });
                    if newer == Some(true) {
                        self.delete_walk(id);
                        self.publish();
                    }
                    self.save(id);
                }
            }
        }
        self.walk(id, generation).await;
    }

    async fn walk(&self, id: &str, generation: u64) {
        let Some((url, shared, first, rebuild)) = ({
            let inner = self.lock();
            let now = now_ms();
            inner.places.get(id).filter(|p| p.generation == generation && inner.walks(p, now)).map(|p| (p.url.clone(), p.share.is_some(), p.built == 0, inner.config.rebuild))
        }) else {
            // nothing to wait for
            self.change(id, generation, |p| p.paused = false);
            return;
        };
        if rebuild == Rebuild::Battery && self.env.saving().await {
            self.change(id, generation, |p| p.paused = true);
            return;
        }
        let resumed = self.limits.resume.then(|| self.load_walk(id, &url)).flatten();
        let mut walk = resumed.unwrap_or_else(|| Walk::new(now_ms()));
        self.change(id, generation, |p| {
            (p.walking, p.paused) = (true, false);
            p.opened.clear();
            if first && !walk.found.is_empty() {
                p.entries = Arc::new(walk.found.clone());
            }
        });
        let began = Instant::now();
        let (mut saved, mut published) = (Instant::now(), Instant::now());
        let (ignore, base) = self.exclusions(&url);
        let end = loop {
            let now = {
                let inner = self.lock();
                inner.places.get(id).filter(|p| p.generation == generation).map(|p| (inner.config.rebuild, p.held))
            };
            // the place was dropped: the walk goes with it
            let Some((rebuild, held)) = now else { return };
            if held || rebuild == Rebuild::Off {
                break End::Stopped;
            }
            if rebuild == Rebuild::Battery && self.env.saving().await {
                break End::Paused;
            }
            if !walk.done() && (self.limits.folders.is_some_and(|n| walk.asked >= n) || self.limits.time.is_some_and(|t| began.elapsed() >= t)) {
                walk.cut = true;
                break End::Walked;
            }
            let Some(dir) = walk.next_dir() else { break End::Walked };
            let listed = self.env.list(id, &url, &dir).await;
            match listed {
                Ok(Listing { mut dirs, mut files, stamp }) => {
                    dirs.retain(|path| !skips(&ignore, base, path));
                    files.retain(|path| !skips(&ignore, base, path));
                    let taken = walk.add(&dir, &dirs, &files, stamp);
                    // what a first walk finds can be searched while it goes on
                    if first {
                        self.change(id, generation, |p| {
                            let entries = Arc::make_mut(&mut p.entries);
                            if !dir.is_empty() {
                                entries.dirs.insert(dir.clone());
                            }
                            if taken {
                                entries.files.extend(files.into_iter().filter(|file| child_of(&dir, file)));
                            }
                        });
                        if published.elapsed() >= PUBLISH {
                            self.publish();
                            published = Instant::now();
                        }
                    }
                }
                Err(e) if dir.is_empty() || matches!(e.code, "offline" | "auth" | "tls" | "cert_changed" | "cert_expired") => {
                    walk.back(dir);
                    break End::Broken;
                }
                Err(e) if matches!(e.code, "denied" | "not_found" | "not_dir") => {
                    walk.refused(&dir);
                    // what was known of it goes at once
                    let gone = self.change(id, generation, |p| {
                        let known = p.entries.dirs.contains(&dir);
                        if known {
                            let entries = Arc::make_mut(&mut p.entries);
                            entries.dirs.remove(&dir);
                            entries.remove_below(&dir);
                        }
                        known
                    });
                    if gone == Some(true) {
                        self.publish();
                    }
                }
                // for now only: what was known below it stays
                Err(_) => walk.failed = true,
            }
            if self.limits.resume && saved.elapsed() >= SAVE_WALK {
                self.save_walk(id, &url, &walk);
                saved = Instant::now();
            }
            tokio::time::sleep(self.limits.gap).await;
        };
        // a walk which listed something can be gone on with
        let keep = self.limits.resume && walk.asked > 0;
        match end {
            End::Walked => {
                self.change(id, generation, |p| {
                    let mut entries = walk.finish(&p.entries);
                    for (dir, (dirs, files)) in std::mem::take(&mut p.opened) {
                        if dir.is_empty() || entries.dirs.contains(&dir) {
                            entries.set_children(&dir, &dirs, &files);
                        }
                    }
                    p.entries = Arc::new(entries);
                    (p.built, p.partial, p.from_share, p.walking) = (walk.started, walk.cut, false, false);
                    p.until = now_ms() + if walk.failed { RETRY } else { FRESH };
                });
                self.delete_walk(id);
                self.save(id);
                self.publish();
                // only a whole result is kept for the other devices
                if !walk.failed && !walk.cut && !shared {
                    self.send(id, generation, walk.started, began).await;
                }
                return;
            }
            End::Broken => {
                self.change(id, generation, |p| {
                    (p.walking, p.until) = (false, now_ms() + RETRY);
                    // what a first walk showed is taken back
                    if first {
                        p.entries = Arc::default();
                    }
                });
            }
            End::Paused => {
                self.change(id, generation, |p| (p.walking, p.paused) = (false, true));
            }
            End::Stopped => {
                self.change(id, generation, |p| p.walking = false);
            }
        }
        if keep {
            self.save_walk(id, &url, &walk);
        } else {
            self.delete_walk(id);
        }
        self.save(id);
        self.publish();
    }

    async fn send(&self, id: &str, generation: u64, started: u64, began: Instant) {
        let Some((url, server, entries)) = ({
            let inner = self.lock();
            inner.places.get(id).filter(|p| p.generation == generation).map(|p| (p.url.clone(), inner.config.server.clone(), p.entries.clone()))
        }) else {
            return;
        };
        let (Some(key), Some(server)) = (remote::key_of(&url), server.as_deref().and_then(Server::new)) else { return };
        // the clock on the wall runs while the device sleeps, the other one is not set back
        let age = now_ms().saturating_sub(started).max(began.elapsed().as_millis() as u64);
        if let Some(etag) = server.put(&key, age, &entries).await {
            // so that this device does not receive its own result
            self.change(id, generation, |p| p.etag = Some(etag));
            self.save(id);
        }
    }

    pub fn search(&self, req: &SearchRequest, cancel: &AtomicBool) -> SearchResponse {
        let places: Vec<(String, String, String, Arc<Entries>)> = {
            let inner = self.lock();
            req.places.iter().filter_map(|label| inner.places.get(&label.id).map(|p| (label.id.clone(), label.label.clone(), p.url.clone(), p.entries.clone()))).collect()
        };
        let places: Vec<jump::NetworkPlace<'_>> = places
            .iter()
            .map(|(id, label, url, e)| {
                let nested = places.iter().enumerate().filter_map(|(at, other)| Some((path_within(url, &other.2)?, at))).collect();
                jump::NetworkPlace { id, label, dirs: &e.dirs, files: &e.files, nested }
            })
            .collect();
        let (hits, more) = jump::search_network(&req.words, &req.anchors, &places, req.dirs_only, &req.exclude, req.limit, cancel);
        SearchResponse { hits, more }
    }
}

/// The way from the place at `outer` to the one at `inner`, as the start of the paths of `outer` (none: not inside it)
fn path_within(outer: &str, inner: &str) -> Option<String> {
    let rest = inner.strip_prefix(outer)?;
    if !(outer.ends_with('/') || rest.starts_with('/')) {
        return None;
    }
    let rest = rest.trim_matches('/');
    if rest.is_empty() {
        return None;
    }
    // an address is written with escapes, the folder of a mount is not
    let names = rest.split('/').map(|part| if outer.contains("://") { name::from_bytes(&percent_decode_str(part).collect::<Vec<u8>>()) } else { part.to_string() });
    Some(names.map(|part| part + "/").collect())
}

/// The name a place is found by
#[derive(Debug, Deserialize)]
pub struct Label {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    pub words: Vec<String>,
    #[serde(default)]
    pub dirs_only: bool,
    pub anchors: Vec<Anchor>,
    /// The places to search, with their names
    pub places: Vec<Label>,
    /// Folders which are already among the candidates (place, folder)
    pub exclude: Vec<(String, String)>,
    pub limit: usize,
}

#[derive(Debug, Serialize)]
pub struct SearchResponse {
    pub hits: Vec<NetworkHit>,
    /// There are more than `limit`
    pub more: bool,
}

struct App(AppHandle);

impl Env for App {
    fn list<'a>(&'a self, place: &'a str, url: &'a str, dir: &'a str) -> BoxFuture<'a, FsResult<Listing>> {
        Box::pin(async move {
            let conns = self.0.state::<Conns>().inner().clone();
            let listing = match url.split_once("://").map(|(scheme, _)| scheme) {
                Some("sftp") => crate::sftp::commands::index_list(&conns, place, url, dir).await?,
                Some("ftp" | "ftps") => crate::ftp::commands::index_list(&conns, place, url, dir).await?,
                Some("smb") => crate::smbnet::commands::index_list(&conns, place, url, dir).await?,
                Some(_) => conns.dav(place, url).await?.list(dir).await?,
                None => mounts::list(url, dir).await?,
            };
            Ok(split(&listing))
        })
    }

    fn ignored(&self) -> Vec<String> {
        self.0.try_state::<Arc<DirIndex>>().map(|index| index.ignore_patterns()).unwrap_or_default()
    }

    fn saving(&self) -> BoxFuture<'_, bool> {
        Box::pin(power::saving())
    }

    fn changed(&self, status: Status) {
        let _ = self.0.emit("network-index", status);
    }
}

pub type Shared = Arc<NetworkIndex>;

/// `dir`: where the places are saved
pub fn new(app: AppHandle, dir: Option<PathBuf>) -> Shared {
    Arc::new(NetworkIndex::new(dir, Box::new(App(app)), Limits::device()))
}

fn spawn(index: Shared) {
    tauri::async_runtime::spawn(async move { index.run().await });
}

#[tauri::command]
pub async fn network_index_sync(index: State<'_, Shared>, targets: Vec<Target>, config: Config) -> Result<Status, String> {
    let index = index.inner().clone();
    let shared = index.clone();
    // it reads what was saved of the places
    let start = tauri::async_runtime::spawn_blocking(move || shared.sync(targets, config)).await.map_err(|e| e.to_string())?;
    if start {
        spawn(index.clone());
    }
    Ok(index.status())
}

/// The mapped drives and network mounts, which are searched as places are
#[tauri::command]
pub async fn network_mounts(index: State<'_, Arc<DirIndex>>) -> Result<Vec<mounts::Mount>, String> {
    let ignored = index.ignore_patterns();
    tauri::async_runtime::spawn_blocking(move || mounts::found(&ignored)).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn network_index_refresh(index: State<'_, Shared>, place: Option<String>) -> Result<(), String> {
    if index.refresh(place.as_deref()) {
        spawn(index.inner().clone());
    }
    Ok(())
}

#[tauri::command]
pub async fn network_index_suspend(index: State<'_, Shared>, place: String) -> Result<(), String> {
    index.suspend(&place);
    Ok(())
}

#[tauri::command]
pub async fn network_index_forget(index: State<'_, Shared>, place: String) -> Result<(), String> {
    index.forget(&place);
    Ok(())
}

#[tauri::command]
pub async fn network_index_unshare(index: State<'_, Shared>, url: String) -> Result<(), String> {
    if index.unshare(&url) {
        spawn(index.inner().clone());
    }
    Ok(())
}
