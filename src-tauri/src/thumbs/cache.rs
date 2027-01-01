//! Where the copies are kept: `<root>/p-<place>/b-<base>/d-<folder>/…/t-<name>_<modified>_<size>_<side>`, every name
//! hashed. Hashes keep any name of any server usable on this device, while the folders still follow the source folders,
//! so a folder that went takes the copies below it with it.
//!
//! Only what is named like this is ever removed, and links are not followed: nothing outside the cache can be reached.

use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::atomic::{AtomicU64, Ordering};

/// One entry of a folder as the screen was told of it
pub struct Listed {
    pub name: String,
    pub dir: bool,
    pub modified: i64,
    pub size: u64,
}

impl From<&crate::fs::Entry> for Listed {
    fn from(e: &crate::fs::Entry) -> Self {
        Self { name: e.name.clone(), dir: e.kind == crate::fs::Kind::Dir, modified: e.modified.unwrap_or(0), size: e.size.unwrap_or(0) }
    }
}

impl From<&crate::webdav::DavEntry> for Listed {
    fn from(e: &crate::webdav::DavEntry) -> Self {
        Self { name: e.name.clone(), dir: e.kind == crate::fs::Kind::Dir, modified: e.modified.unwrap_or(0), size: e.size.unwrap_or(0) }
    }
}

fn part(kind: &str, text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    let hex: String = hash[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("{kind}-{hex}")
}

pub fn file(folder: &Path, name: &str, modified: i64, size: u64, side: u32) -> PathBuf {
    folder.join(format!("{}_{modified}_{size}_{side}", part("t", name)))
}

pub struct Cache {
    root: PathBuf,
}

impl Cache {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn top(&self, place: &str, base: &str) -> PathBuf {
        self.root.join(part("p", place)).join(part("b", base))
    }

    /// The folder for the copies of the files in `dir`. None for a path that climbs
    pub fn folder(&self, place: &str, base: &str, dir: &str) -> Option<PathBuf> {
        let mut out = self.top(place, base);
        if base == super::LOCAL {
            for component in Path::new(dir).components() {
                match component {
                    Component::Prefix(p) => match p.kind() {
                        Prefix::Disk(d) | Prefix::VerbatimDisk(d) => out.push(part("d", &format!("{}:", d.to_ascii_uppercase() as char))),
                        // a network path: never looked at unless it is opened (`sweep`)
                        _ => out.push(part("u", &p.as_os_str().to_string_lossy())),
                    },
                    Component::Normal(name) => out.push(part("d", &name.to_string_lossy())),
                    Component::RootDir => {}
                    Component::CurDir | Component::ParentDir => return None,
                }
            }
        } else {
            for name in dir.split('/').filter(|s| !s.is_empty()) {
                if name == "." || name == ".." {
                    return None;
                }
                out.push(part("d", name));
            }
        }
        Some(out)
    }

    /// Writes a copy whole or not at all
    pub fn store(&self, file: &Path, data: &[u8]) -> std::io::Result<()> {
        static COUNT: AtomicU64 = AtomicU64::new(0);
        let folder = file.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
        std::fs::create_dir_all(folder)?;
        let temporary = folder.join(format!("tmp-{}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed)));
        let stored = std::fs::write(&temporary, data).and_then(|()| std::fs::rename(&temporary, file));
        if stored.is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
        stored
    }

    pub fn forget(&self, place: &str) {
        remove_tree(&self.root.join(part("p", place)));
    }

    /// Compares the copies of files of this device with the files, and removes those that no longer match
    pub fn sweep(&self, place: &str, base: &str) {
        let top = self.top(place, base);
        if !is_dir(&top) {
            return;
        }
        #[cfg(not(any(windows, target_os = "android")))]
        sweep(&top, Path::new("/"));
        // Android lets no app list `/`: start where the storage is
        #[cfg(target_os = "android")]
        for storage in crate::fs::places() {
            if let Some(below) = self.folder(place, base, &storage.path).filter(|f| is_dir(f)) {
                sweep(&below, Path::new(&storage.path));
            }
        }
        #[cfg(windows)]
        for drive in 'A'..='Z' {
            let below = top.join(part("d", &format!("{drive}:")));
            let root = format!("{drive}:\\");
            if is_dir(&below) && !is_network_drive(&root) {
                sweep(&below, Path::new(&root));
            }
        }
    }
}

/// A mapped network drive can be slow or ask to sign in: it is only looked at when it is opened
#[cfg(windows)]
fn is_network_drive(root: &str) -> bool {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    const DRIVE_REMOTE: u32 = 4;
    // SAFETY: the string lives for the call
    unsafe { GetDriveTypeW(&HSTRING::from(root)) == DRIVE_REMOTE }
}

fn is_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

fn sweep(folder: &Path, source: &Path) {
    // A folder that cannot be read (a drive taken out, no permission) keeps its copies
    let Ok(entries) = crate::fs::list(source) else { return };
    let listed: Vec<Listed> = entries.iter().map(Listed::from).collect();
    prune(folder, &listed);
    for entry in entries.iter().filter(|e| e.kind == crate::fs::Kind::Dir) {
        let below = folder.join(part("d", &entry.name));
        if let (true, Ok(path)) = (is_dir(&below), crate::fs::abs(&entry.path)) {
            sweep(&below, &path);
        }
    }
}

/// `t-<name>`, modified and size of a copy
fn copy_of(file: &str) -> Option<(&str, i64, u64)> {
    let mut parts = file.split('_');
    let (name, modified, size) = (parts.next()?, parts.next()?, parts.next()?);
    parts.next()?.parse::<u32>().ok()?;
    (name.starts_with("t-") && parts.next().is_none()).then_some((name, modified.parse().ok()?, size.parse().ok()?))
}

/// Removes the copies in `folder` that match nothing in `listed`, and the folders of folders that are not there
pub fn prune(folder: &Path, listed: &[Listed]) {
    let files: HashSet<(String, i64, u64)> = listed.iter().filter(|e| !e.dir).map(|e| (part("t", &e.name), e.modified, e.size)).collect();
    let dirs: HashSet<String> = listed.iter().filter(|e| e.dir).map(|e| part("d", &e.name)).collect();
    let Ok(items) = std::fs::read_dir(folder) else { return };
    for item in items.flatten() {
        let (Ok(kind), Ok(name)) = (item.file_type(), item.file_name().into_string()) else { continue };
        if kind.is_file() {
            if copy_of(&name).is_some_and(|(n, modified, size)| !files.contains(&(n.to_string(), modified, size))) {
                let _ = std::fs::remove_file(item.path());
            }
        } else if kind.is_dir() && name.starts_with("d-") && !dirs.contains(&name) {
            remove_tree(&item.path());
        }
    }
}

/// Removes a folder of the cache with what was put in it. Anything else found there stays, with the folders holding it
fn remove_tree(folder: &Path) {
    if !is_dir(folder) {
        return;
    }
    let Ok(items) = std::fs::read_dir(folder) else { return };
    for item in items.flatten() {
        let (Ok(kind), Ok(name)) = (item.file_type(), item.file_name().into_string()) else { continue };
        if kind.is_dir() && ["b-", "d-", "u-"].iter().any(|k| name.starts_with(k)) {
            remove_tree(&item.path());
        } else if kind.is_file() && (copy_of(&name).is_some() || name.starts_with("tmp-")) {
            let _ = std::fs::remove_file(item.path());
        }
    }
    // fails while something is left, which is wanted
    let _ = std::fs::remove_dir(folder);
}

#[cfg(test)]
mod tests {
    use super::*;

    const SMB: &str = "smb://h/";

    fn put(cache: &Cache, dir: &str, name: &str) -> PathBuf {
        let path = file(&cache.folder("p1", SMB, dir).unwrap(), name, 10, 3, 128);
        cache.store(&path, b"x").unwrap();
        path
    }

    fn listed(name: &str, dir: bool, modified: i64, size: u64) -> Listed {
        Listed { name: name.into(), dir, modified, size }
    }

    #[test]
    fn copies_of_changed_and_gone_entries_are_removed_and_others_stay() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::new(tmp.path().join("cache"));
        let [same, changed, grown, gone] = ["same.jpg", "changed.jpg", "grown.jpg", "gone.jpg"].map(|n| put(&cache, "s", n));
        let kept_below = put(&cache, "s/kept", "a.jpg");
        let gone_below = put(&cache, "s/gone/deeper", "a.jpg");
        let folder = cache.folder("p1", SMB, "s").unwrap();
        prune(&folder, &[listed("same.jpg", false, 10, 3), listed("changed.jpg", false, 11, 3), listed("grown.jpg", false, 10, 4), listed("kept", true, 0, 0)]);
        assert!(same.exists() && kept_below.exists());
        assert!(!changed.exists() && !grown.exists() && !gone.exists() && !gone_below.exists());
        assert!(!cache.folder("p1", SMB, "s/gone").unwrap().exists());
    }

    #[test]
    fn removing_touches_only_what_the_cache_made_and_follows_no_link() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::new(tmp.path().join("cache"));
        let copy = put(&cache, "s/a", "a.jpg");
        let folder = copy.parent().unwrap().to_path_buf();
        // files that are not ours, inside the cache
        let foreign = folder.join("letter.txt");
        std::fs::write(&foreign, "mine").unwrap();
        // a folder outside, linked from inside under a name of the cache
        let outside = tmp.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        let precious = file(&outside, "a.jpg", 10, 3, 128);
        std::fs::write(&precious, "mine").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, folder.join(part("d", "link"))).unwrap();
        cache.forget("p1");
        assert!(!copy.exists());
        assert!(foreign.exists() && precious.exists());
        prune(&folder, &[]);
        assert!(foreign.exists() && precious.exists());
    }

    #[test]
    fn a_path_that_climbs_has_no_folder() {
        let cache = Cache::new(PathBuf::from("c"));
        assert_eq!(cache.folder("p", SMB, "a/../.."), None);
        assert!(cache.folder("p", SMB, "").is_some());
    }

    #[test]
    fn the_sweep_removes_copies_of_files_of_this_device_that_went() {
        let tmp = tempfile::tempdir().unwrap();
        // Windows gives the temporary folder with short names, which the sweep does not see when it lists
        let photos = tmp.path().canonicalize().unwrap().join("photos");
        std::fs::create_dir_all(photos.join("trip")).unwrap();
        for f in ["a.jpg", "trip/b.jpg"] {
            std::fs::write(photos.join(f), "123").unwrap();
        }
        let cache = Cache::new(tmp.path().join("cache"));
        let keep = |dir: &Path, name: &str| {
            let entry = crate::fs::entry_of(&dir.join(name)).unwrap();
            let path = file(&cache.folder("local", super::super::LOCAL, dir.to_str().unwrap()).unwrap(), name, entry.modified.unwrap(), 3, 128);
            cache.store(&path, b"x").unwrap();
            path
        };
        let a = keep(&photos, "a.jpg");
        let b = keep(&photos.join("trip"), "b.jpg");
        cache.sweep("local", super::super::LOCAL);
        assert!(a.exists() && b.exists());
        std::fs::remove_dir_all(photos.join("trip")).unwrap();
        cache.sweep("local", super::super::LOCAL);
        assert!(a.exists() && !b.exists());
    }
}
