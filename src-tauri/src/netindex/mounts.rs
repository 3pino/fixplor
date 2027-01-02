//! Network folders which the OS shows as its own: mapped drives on Windows, network mounts on Linux. The local
//! index leaves them out, so they are read as network places are, by their paths.

use std::collections::BTreeSet;
use std::io;
use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;

use crate::fs::dirindex::{default_ignore, Ignore};
use crate::fs::{is_network_fs, name as names, unescape_mount, FsError, FsResult, Kind};
use crate::webdav::DavEntry;

/// How long one folder may take, as one request of a network place may
const LISTING_WAIT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mount {
    /// The folder it shows at (`Z:\`, `/mnt/nas`)
    pub path: String,
}

/// The mounts to search. Not those which the user's own exclusions name: the ones which come with the app are
/// for the local tree (`/run` is not meant for a share mounted below it)
pub fn found(ignored: &[String]) -> Vec<Mount> {
    let defaults = default_ignore();
    let own: Vec<String> = ignored.iter().filter(|p| !defaults.contains(p)).cloned().collect();
    let own = Ignore::new(&own);
    all()
        .into_iter()
        .filter(|path| {
            let trimmed = path.trim_end_matches(['/', '\\']);
            let name = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
            !own.skips(name, trimmed)
        })
        .map(|path| Mount { path })
        .collect()
}

#[cfg(windows)]
fn all() -> Vec<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    const DRIVE_REMOTE: u32 = 4;
    ('A'..='Z')
        .map(|c| format!("{c}:\\"))
        .filter(|path| {
            let wide: Vec<u16> = std::ffi::OsStr::new(path).encode_wide().chain(std::iter::once(0)).collect();
            // SAFETY: a null-terminated UTF-16 string which lives through the call
            unsafe { GetDriveTypeW(PCWSTR(wide.as_ptr())) == DRIVE_REMOTE }
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn all() -> Vec<String> {
    std::fs::read_to_string("/proc/self/mounts").map(|text| network_mounts(&text)).unwrap_or_default()
}

#[cfg(not(any(windows, target_os = "linux")))]
fn all() -> Vec<String> {
    Vec::new()
}

/// The mount points of network file systems in `/proc/self/mounts`. Not `/`: a system which boots from the
/// network has it in the local index
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn network_mounts(text: &str) -> Vec<String> {
    let mut out = BTreeSet::new();
    for line in text.lines() {
        let mut fields = line.split(' ');
        let (Some(_), Some(point), Some(kind)) = (fields.next(), fields.next(), fields.next()) else { continue };
        let point = unescape_mount(point);
        if point != "/" && is_network_fs(kind) {
            out.insert(point);
        }
    }
    out.into_iter().collect()
}

/// A connection which is gone: the walk stops, and what is known stays
fn offline(e: &io::Error) -> bool {
    use io::ErrorKind as K;
    // Windows: the errors of a network which is not there, some of which look like a missing folder
    let windows = cfg!(windows) && matches!(e.raw_os_error(), Some(51 | 53 | 54 | 55 | 59 | 64 | 67 | 121 | 1231 | 1232 | 1236 | 2250));
    windows || matches!(e.kind(), K::NotConnected | K::TimedOut | K::HostUnreachable | K::NetworkUnreachable | K::NetworkDown | K::ConnectionReset | K::ConnectionAborted | K::StaleNetworkFileHandle)
}

fn failure(e: io::Error) -> FsError {
    let code = if offline(&e) {
        "offline"
    } else {
        match e.kind() {
            io::ErrorKind::PermissionDenied => "denied",
            io::ErrorKind::NotFound => "not_found",
            io::ErrorKind::NotADirectory => "not_dir",
            _ => "failed",
        }
    };
    FsError::new(code, e.to_string())
}

/// What is directly in `dir` of the mount at `root`. Links are not followed
fn read(root: &Path, dir: &str) -> FsResult<Vec<DavEntry>> {
    let mut folder = root.to_path_buf();
    for segment in dir.split('/').filter(|s| !s.is_empty()) {
        folder.push(names::os(segment).ok_or_else(|| FsError::new("not_found", "not a name of this system"))?);
    }
    let mut out = Vec::new();
    for entry in std::fs::read_dir(folder).map_err(failure)? {
        let entry = entry.map_err(failure)?;
        let name = names::wire(entry.file_name());
        let kind = entry.file_type().map_err(failure)?;
        if kind.is_symlink() || !(kind.is_dir() || kind.is_file()) {
            continue;
        }
        // what cannot be looked at is still named
        let meta = entry.metadata().ok();
        #[cfg(windows)]
        let hidden = {
            use std::os::windows::fs::MetadataExt;
            name.starts_with('.') || meta.as_ref().is_some_and(|m| m.file_attributes() & 0x2 != 0)
        };
        #[cfg(not(windows))]
        let hidden = name.starts_with('.');
        out.push(DavEntry {
            path: if dir.is_empty() { name.clone() } else { format!("{dir}/{name}") },
            name,
            kind: if kind.is_dir() { Kind::Dir } else { Kind::File },
            size: meta.as_ref().filter(|_| kind.is_file()).map(std::fs::Metadata::len),
            modified: meta.and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64),
            hidden,
            mime: None,
            etag: None,
        });
    }
    Ok(out)
}

/// The mounts of which a folder is still being read: a server which is gone can hold a read for ever, and no
/// second thread is left waiting behind it
static READING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

pub async fn list(root: &str, dir: &str) -> FsResult<Vec<DavEntry>> {
    let reading = || READING.lock().unwrap_or_else(PoisonError::into_inner);
    let gone = || FsError::new("offline", "the mount does not answer");
    if !reading().insert(root.to_string()) {
        return Err(gone());
    }
    let (root, dir) = (root.to_string(), dir.to_string());
    let (answer, answered) = tokio::sync::oneshot::channel();
    // not a thread of the pool, which the file operations of the app need
    std::thread::spawn(move || {
        let path = names::os(&root);
        let listing = path.ok_or_else(gone).and_then(|path| read(Path::new(&path), &dir));
        READING.lock().unwrap_or_else(PoisonError::into_inner).remove(&root);
        let _ = answer.send(listing);
    });
    match tokio::time::timeout(LISTING_WAIT, answered).await {
        Ok(Ok(listing)) => listing,
        _ => Err(gone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_mounts_are_those_of_network_file_systems() {
        let text = "/dev/sda1 / ext4 rw 0 0\n//nas/share /mnt/my\\040nas cifs rw 0 0\nme@host: /home/me/remote fuse.sshfs rw 0 0\nportal /run/user/1000/doc fuse.portal rw 0 0\ngvfsd-fuse /run/user/1000/gvfs fuse.gvfsd-fuse rw 0 0\n/dev/sdb1 /media/me/disk fuseblk rw 0 0\nserver:/ / nfs4 rw 0 0\n";
        assert_eq!(network_mounts(text), ["/home/me/remote", "/mnt/my nas", "/run/user/1000/gvfs"]);
    }

    #[tokio::test]
    async fn a_folder_of_a_mount_is_listed_without_following_links() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("a/b")).unwrap();
        std::fs::write(dir.path().join("a/f.txt"), "12345").unwrap();
        std::fs::write(dir.path().join("a/.hidden"), "").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.path(), dir.path().join("a/round")).unwrap();
        let root = names::wire(dir.path());
        let mut listed = list(&root, "a").await.unwrap();
        listed.sort_by(|x, y| x.name.cmp(&y.name));
        let seen: Vec<_> = listed.iter().map(|e| (e.path.as_str(), e.kind == Kind::Dir, e.size, e.hidden)).collect();
        assert_eq!(seen, [("a/.hidden", false, Some(0), true), ("a/b", true, None, false), ("a/f.txt", false, Some(5), false)]);
        assert_eq!(list(&root, "a/none").await.unwrap_err().code, "not_found");
    }
}
