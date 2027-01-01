//! The files that move to the unified folder, and taking over what an older version changed in the old
//! ones after a rollback.
//!
//! An item is one settings entry, or one bookmark, place, rule, folder view, credential or certificate
//! fingerprint. At every start the old files are compared with what they held the last time:
//! - an item the older version added or changed replaces ours (it was used later than we were);
//! - an item it removed is removed here too, unless we changed it since;
//! - a file that keeps none of the items it had (reset or recreated) removes nothing;
//! - a missing or unreadable file says nothing.
//!
//! What was seen is kept as digests: of the credentials in `secrets/`, of the others in `local/state.json`.

use super::Legacy;
use app_paths::migrate::MigrateItem;
use app_paths::AppPaths;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::io;
use std::path::{Path, PathBuf};

pub const SETTINGS_FILE: &str = "settings.jsonc";
pub const CREDS_FILE: &str = "dav-creds.json";
pub const PINS_FILE: &str = "dav-pins.json";
/// The name tauri-plugin-window-state gives its file
pub const WINDOW_FILE: &str = ".window-state.json";

/// Entries of `settings.jsonc` that are maps: each key is an item
const MAPS: [&str; 6] = ["foldersFirst", "columns", "menus", "hotkeys", "views", "dirs"];
/// Entries of `settings.jsonc` that are lists of items with an `id`
const LISTS: [&str; 3] = ["bookmarks", "places", "rules"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Settings,
    Creds,
    Pins,
    Window,
}

#[derive(Debug, Clone)]
pub struct DataFile {
    pub kind: Kind,
    pub old: PathBuf,
    pub new: PathBuf,
}

impl DataFile {
    /// Recorded in `migration-state.json`: never change it
    pub fn id(&self) -> &'static str {
        match self.kind {
            Kind::Settings => "settings",
            Kind::Creds => "creds",
            Kind::Pins => "pins",
            Kind::Window => "window",
        }
    }

    pub fn item(&self) -> MigrateItem {
        if self.kind == Kind::Creds {
            MigrateItem::secret(self.id(), [self.old.clone()], self.new.clone())
        } else {
            MigrateItem::new(self.id(), [self.old.clone()], self.new.clone())
        }
    }
}

pub fn files(legacy: &Legacy, app: &AppPaths, desktop: bool) -> Vec<DataFile> {
    let file = |kind, name: &str, new| DataFile { kind, old: legacy.config.join(name), new };
    let mut out = vec![
        file(Kind::Settings, SETTINGS_FILE, app.settings_jsonc()),
        file(Kind::Creds, CREDS_FILE, app.secrets_dir().join(CREDS_FILE)),
        file(Kind::Pins, PINS_FILE, app.local_dir().join(PINS_FILE)),
    ];
    if desktop {
        out.push(file(Kind::Window, WINDOW_FILE, app.window_state_json()));
    }
    out
}

/// One part of a file: a single value, or items by key in their order
#[derive(Debug, Clone, PartialEq)]
enum Part {
    Value(Value),
    Items(Vec<(String, Value)>),
}

type Document = Vec<(String, Part)>;

enum Read {
    Missing,
    Unreadable,
    Found(Document),
}

/// Digests of what an old file held
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Seen {
    Value(String),
    Items(Vec<(String, String)>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Record {
    /// Whether the old file existed
    present: bool,
    #[serde(default)]
    parts: BTreeMap<String, Seen>,
}

fn keyed(map: &Map<String, Value>) -> Part {
    Part::Items(map.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
}

/// By key: the order of these says nothing, and the app writes them in any order
fn sorted(map: &Map<String, Value>) -> Part {
    let mut items: Vec<(String, Value)> = map.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    items.sort_by(|a, b| a.0.cmp(&b.0));
    Part::Items(items)
}

/// A list by the `id` of its elements. No version reads an element without one: from an old file it is not
/// taken (`ours` false), in ours it stays as it is, under a key that no `id` can be
fn by_id(value: &Value, ours: bool) -> Option<Part> {
    let items = value.as_array()?.iter().enumerate().filter_map(|(i, v)| match v.get("id").and_then(Value::as_str) {
        Some(id) => Some((id.to_string(), v.clone())),
        None => ours.then(|| (format!("\0{i}"), v.clone())),
    });
    Some(Part::Items(items.collect()))
}

/// `ours`: the file in the unified folder, not an old one
fn document(kind: Kind, bytes: &[u8], ours: bool) -> Option<Document> {
    match kind {
        Kind::Settings => {
            let Value::Object(map) = app_paths::jsonc::parse_value(bytes).ok()? else { return None };
            Some(
                map.iter()
                    .filter(|(key, _)| key.as_str() != "version")
                    .map(|(key, value)| {
                        let part = match value {
                            Value::Object(m) if MAPS.contains(&key.as_str()) => Some(keyed(m)),
                            _ if LISTS.contains(&key.as_str()) => by_id(value, ours),
                            _ => None,
                        };
                        (key.clone(), part.unwrap_or_else(|| Part::Value(value.clone())))
                    })
                    .collect(),
            )
        }
        Kind::Creds => {
            let Value::Object(map) = serde_json::from_slice(bytes).ok()? else { return None };
            let mut out = Vec::new();
            match map.get("entries") {
                Some(Value::Object(entries)) => out.push(("entries".to_string(), sorted(entries))),
                Some(_) => return None,
                None => out.push(("entries".to_string(), Part::Items(Vec::new()))),
            }
            Some(out)
        }
        Kind::Pins => {
            let Value::Object(map) = serde_json::from_slice(bytes).ok()? else { return None };
            Some(vec![("pins".to_string(), sorted(&map))])
        }
        Kind::Window => {
            serde_json::from_slice::<Value>(bytes).ok()?;
            let text = String::from_utf8(bytes.to_vec()).ok()?;
            Some(vec![("window".to_string(), Part::Value(Value::String(text)))])
        }
    }
}

fn read(kind: Kind, path: &Path, ours: bool) -> Read {
    match std::fs::read(path) {
        Ok(bytes) => document(kind, &bytes, ours).map_or(Read::Unreadable, Read::Found),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Read::Missing,
        Err(_) => Read::Unreadable,
    }
}

/// Independent of the order of the keys
fn canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for key in keys {
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                canonical(&map[key.as_str()], out);
                out.push(',');
            }
            out.push('}');
        }
        Value::Array(list) => {
            out.push('[');
            for v in list {
                canonical(v, out);
                out.push(',');
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

fn digest(value: &Value) -> String {
    let mut text = String::new();
    canonical(value, &mut text);
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn digests(items: &[(String, Value)]) -> Vec<(String, String)> {
    items.iter().map(|(k, v)| (k.clone(), digest(v))).collect()
}

fn record_of(doc: &Document) -> Record {
    let parts = doc
        .iter()
        .map(|(name, part)| {
            let seen = match part {
                Part::Value(v) => Seen::Value(digest(v)),
                Part::Items(items) => Seen::Items(digests(items)),
            };
            (name.clone(), seen)
        })
        .collect();
    Record { present: true, parts }
}

const ABSENT: Record = Record { present: false, parts: BTreeMap::new() };

fn record_path(app: &AppPaths, kind: Kind) -> PathBuf {
    if kind == Kind::Creds {
        app.secrets_dir().join("legacy-seen.json")
    } else {
        app.state_json()
    }
}

/// The whole file of records (`local/state.json` may hold other things). A broken one is started over
fn read_state(path: &Path) -> Map<String, Value> {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// What is noted of an old file. `Broken` is not `Never`: a file seen before must not be taken for a new one
enum Noted {
    Never,
    Broken,
    Seen(Record),
}

fn noted(app: &AppPaths, file: &DataFile) -> Noted {
    let bytes = match std::fs::read(record_path(app, file.kind)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Noted::Never,
        Err(_) => return Noted::Broken,
    };
    let Ok(state) = serde_json::from_slice::<Map<String, Value>>(&bytes) else { return Noted::Broken };
    match state.get("legacy") {
        None => Noted::Never,
        Some(Value::Object(legacy)) => legacy.get(file.id()).map_or(Noted::Never, |record| serde_json::from_value(record.clone()).map_or(Noted::Broken, Noted::Seen)),
        Some(_) => Noted::Broken,
    }
}

/// The mark that an old file stays for good. A file of its own, so that nothing which breaks can take it back
fn mark(app: &AppPaths, file: &DataFile) -> PathBuf {
    app.local_dir().join(format!("keep-old-{}", file.id()))
}

/// Our settings or credentials were seen missing or broken while the old file is there: what that one holds may be
/// the only copy, also once ours is made anew. Noted for good. Not when the old file did not exist at the last look
pub fn note_lost(app: &AppPaths, files: &[DataFile]) -> io::Result<()> {
    for file in files.iter().filter(|f| matches!(f.kind, Kind::Settings | Kind::Creds)) {
        let expected = !matches!(noted(app, file), Noted::Seen(Record { present: false, .. }));
        if expected && !lost(app, file) && file.old.try_exists().unwrap_or(true) && !readable(file.kind, &file.new) {
            app_paths::fs::atomic_write(&mark(app, file), b"")?;
        }
    }
    Ok(())
}

/// Whether the old file of `file` stays for good
pub fn lost(app: &AppPaths, file: &DataFile) -> bool {
    mark(app, file).try_exists().unwrap_or(true)
}

fn write_record(app: &AppPaths, file: &DataFile, record: &Record) -> io::Result<()> {
    let path = record_path(app, file.kind);
    let mut state = read_state(&path);
    let legacy = state.entry("legacy").or_insert_with(|| Value::Object(Map::new()));
    if !legacy.is_object() {
        *legacy = Value::Object(Map::new());
    }
    legacy[file.id()] = serde_json::to_value(record).map_err(io::Error::other)?;
    let bytes = serde_json::to_vec_pretty(&state).map_err(io::Error::other)?;
    if file.kind == Kind::Creds {
        app_paths::fs::atomic_write_secret(&path, &bytes)
    } else {
        app_paths::fs::atomic_write(&path, &bytes)
    }
}

/// Before the move: what the old files hold
pub fn remember(app: &AppPaths, files: &[DataFile]) -> io::Result<()> {
    for file in files {
        match read(file.kind, &file.old, false) {
            Read::Found(doc) => write_record(app, file, &record_of(&doc))?,
            Read::Missing => write_record(app, file, &ABSENT)?,
            // The move copies it as it is; it is remembered once it can be read
            Read::Unreadable => {}
        }
    }
    Ok(())
}

/// Take over what an older version changed. A failure leaves that file for the next start, and returns `false`
pub fn run(app: &AppPaths, files: &[DataFile], events: &mut Vec<(&'static str, u32)>) -> bool {
    let mut all = true;
    for file in files {
        match take_over(app, file) {
            Ok(0) => {}
            Ok(parts) => events.push(("data-taken-over", parts)),
            Err(e) => {
                eprintln!("Fixplor: could not take over the old {}: {}", file.id(), e.kind());
                events.push(("data-take-over-failed", 0));
                all = false;
            }
        }
    }
    all
}

/// Whether the file in the unified folder is there and can be read
pub fn readable(kind: Kind, new: &Path) -> bool {
    matches!(read(kind, new, true), Read::Found(_))
}

/// Whether, once taken over, nothing of the old file is needed any more: it can be read (what cannot be was not
/// taken over), and so can ours. True also when the old one is gone
pub fn carried(file: &DataFile) -> bool {
    !matches!(read(file.kind, &file.old, false), Read::Unreadable) && readable(file.kind, &file.new)
}

/// Returns the number of changed parts
fn take_over(app: &AppPaths, file: &DataFile) -> io::Result<u32> {
    let noted = noted(app, file);
    let old = match read(file.kind, &file.old, false) {
        Read::Found(doc) => doc,
        Read::Missing => {
            if !matches!(noted, Noted::Seen(_)) {
                write_record(app, file, &ABSENT)?;
            }
            return Ok(0);
        }
        Read::Unreadable => return Ok(0),
    };
    let now = record_of(&old);
    let record = match noted {
        Noted::Seen(record) => record,
        // Never looked at it. Of the credentials what we do not have is added: the old file is removed later, and
        // must not be the only one to hold a password
        Noted::Never if file.kind == Kind::Creds => ABSENT,
        // Of the others: only remember it. The same when what was seen cannot be read: adding could bring back what
        // was removed here
        Noted::Never | Noted::Broken => {
            write_record(app, file, &now)?;
            return Ok(0);
        }
    };
    if record == now {
        return Ok(0);
    }
    let new = match read(file.kind, &file.new, true) {
        Read::Found(doc) => doc,
        Read::Missing => Vec::new(),
        Read::Unreadable => return Err(io::Error::other("the file in the unified folder cannot be read")),
    };
    let new: HashMap<&str, &Part> = new.iter().map(|(name, part)| (name.as_str(), part)).collect();
    let changes: Document = old
        .iter()
        .filter_map(|(name, part)| merge(&record, name, part, new.get(name.as_str()).copied()).map(|m| (name.clone(), m)))
        .collect();
    if !changes.is_empty() {
        write(file, &changes)?;
    }
    write_record(app, file, &now)?;
    Ok(changes.len() as u32)
}

/// What `ours` becomes after the older version's part `old`. `None`: unchanged
fn merge(record: &Record, name: &str, old: &Part, ours: Option<&Part>) -> Option<Part> {
    let seen = record.parts.get(name).filter(|_| record.present);
    let Some(seen) = seen else {
        // New to the old file (or the file is): add what we do not have, keep the rest
        return match (old, ours) {
            (old, None) => Some(old.clone()),
            (Part::Items(old), Some(Part::Items(ours))) => {
                let mut out = ours.clone();
                for (i, (key, value)) in old.iter().enumerate() {
                    if !out.iter().any(|(k, _)| k == key) && !has_same(name, &out, value) {
                        insert_after(&mut out, old, i);
                    }
                }
                (out.len() != ours.len()).then_some(Part::Items(out))
            }
            _ => None,
        };
    };
    match (seen, old) {
        (Seen::Value(seen), Part::Value(value)) => (digest(value) != *seen && ours != Some(old)).then(|| old.clone()),
        (Seen::Items(seen), Part::Items(items)) => {
            let ours = match ours {
                Some(Part::Items(ours)) => ours.as_slice(),
                None => &[],
                // Edited by hand into another shape: leave it
                Some(Part::Value(_)) => return None,
            };
            merge_items(name, seen, items, ours).map(Part::Items)
        }
        // The old version wrote another shape
        _ => Some(old.clone()),
    }
}

fn merge_items(name: &str, seen: &[(String, String)], old: &[(String, Value)], ours: &[(String, Value)]) -> Option<Vec<(String, Value)>> {
    if digests(old) == seen {
        return None;
    }
    let in_old: HashMap<&str, &Value> = old.iter().map(|(k, v)| (k.as_str(), v)).collect();
    let was: HashMap<&str, &str> = seen.iter().map(|(k, d)| (k.as_str(), d.as_str())).collect();
    // None of the items it had are left: a reset or recreated file, not removals
    let reset = !seen.is_empty() && !seen.iter().any(|(k, _)| in_old.contains_key(k.as_str()));
    // We did not touch it: take the older version's list as it is, with its order
    if !reset && digests(ours) == seen {
        return Some(old.to_vec());
    }
    let mut out = ours.to_vec();
    for (i, (key, value)) in old.iter().enumerate() {
        if was.get(key.as_str()).is_some_and(|d| *d == digest(value)) {
            continue;
        }
        match out.iter().position(|(k, _)| k == key) {
            Some(at) => out[at].1 = value.clone(),
            None if !has_same(name, &out, value) => insert_after(&mut out, old, i),
            None => {}
        }
    }
    if !reset {
        out.retain(|(key, value)| in_old.contains_key(key.as_str()) || was.get(key.as_str()).is_none_or(|d| *d != digest(value)));
    }
    (out != ours).then_some(out)
}

/// The older version may add what we already have under another id (the fixed share, a bookmark of the
/// same folder): not twice
fn has_same(name: &str, items: &[(String, Value)], value: &Value) -> bool {
    let fields = match name {
        "places" => ["url", "name"],
        "bookmarks" => ["place", "dir"],
        _ => return false,
    };
    // One without an `id` is not read: it does not stand for the item
    items.iter().any(|(_, v)| v.get("id").is_some() && fields.iter().all(|f| v.get(f) == value.get(f)))
}

/// Put `old[i]` after the item that precedes it there, or at the end
fn insert_after(out: &mut Vec<(String, Value)>, old: &[(String, Value)], i: usize) {
    let at = old[..i].iter().rev().find_map(|(key, _)| out.iter().position(|(k, _)| k == key)).map_or(out.len(), |p| p + 1);
    out.insert(at, old[i].clone());
}

fn value_of(name: &str, part: &Part) -> Value {
    match part {
        Part::Value(v) => v.clone(),
        Part::Items(items) if LISTS.contains(&name) => Value::Array(items.iter().map(|(_, v)| v.clone()).collect()),
        Part::Items(items) => Value::Object(items.iter().cloned().collect()),
    }
}

fn write(file: &DataFile, changes: &Document) -> io::Result<()> {
    match file.kind {
        Kind::Settings => {
            for (name, part) in changes {
                // Comments and the other entries stay
                app_paths::jsonc::update_file(&file.new, name, &value_of(name, part)).map_err(io::Error::other)?;
            }
            Ok(())
        }
        Kind::Creds => {
            let mut data = read_state(&file.new);
            data.entry("version").or_insert_with(|| Value::from(1));
            for (name, part) in changes {
                data.insert(name.clone(), value_of(name, part));
            }
            app_paths::fs::atomic_write_secret(&file.new, &serde_json::to_vec_pretty(&data).map_err(io::Error::other)?)
        }
        Kind::Pins => {
            let Some((name, part)) = changes.first() else { return Ok(()) };
            app_paths::fs::atomic_write(&file.new, &serde_json::to_vec_pretty(&value_of(name, part)).map_err(io::Error::other)?)
        }
        Kind::Window => match changes.first() {
            Some((_, Part::Value(Value::String(text)))) => app_paths::fs::atomic_write(&file.new, text.as_bytes()),
            _ => Ok(()),
        },
    }
}
