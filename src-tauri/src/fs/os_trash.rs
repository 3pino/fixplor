//! The trash of the OS on the desktop (Linux: the freedesktop.org trash, Windows: the Recycle Bin): what is in it,
//! putting an item back and deleting it for good. Items that other apps put there are listed too.
//! Moving into it is `ops::trash_many` (the `trash` crate).
//!
//! The crate can also list and restore, but it recreates missing folders, can leave an empty file behind when the two
//! places are on different drives, lets Windows replace a file without asking, and cannot list a Recycle Bin that holds
//! one name that is not valid Unicode. So the records are read here.
//!
//! - Restore never replaces anything (`exists`) and never creates folders (`parent_missing`): a folder that was trashed
//!   too could not come back once its name is taken
//! - The record of an item is removed only after the item has arrived, or is gone
//! - An id holds a stamp of the record, checked right before an item is moved or deleted: after an item left the trash,
//!   another one can get the same record name
//! - A trash of a drive is only used when it is ours and nothing in it leads elsewhere (`sys::usable` on Linux)
//! - On a FUSE mount that only this user can reach, the shown owner need not be ours (sshfs): items are listed and
//!   restored there, but never deleted for good, because the owner was not checked

use super::error::{FsError, FsResult};
use super::name;
use super::ops::{restore_collision_message, BatchPathResult};
use serde::Serialize;
#[cfg(any(windows, target_os = "linux"))]
use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// One item of the trash, as the screen gets it
#[derive(Debug, Clone, Serialize)]
pub struct OsTrashItem {
    /// `<stamp>:<path>`, with the path of the `.trashinfo` (Linux) or of the `$R…` file (Windows)
    pub id: String,
    /// Where the trashed file or folder is now
    pub data: String,
    pub original_path: String,
    /// `file` or `dir`
    pub kind: &'static str,
    /// Bytes of a file (0 for a folder)
    pub size: u64,
    /// Milliseconds since the epoch (0 when not recorded)
    pub deleted_at: i64,
}

/// One record of a trash: `info` describes the item, `data` is the item itself
#[derive(Debug)]
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
pub(super) struct Record {
    pub info: PathBuf,
    pub data: PathBuf,
    pub original: PathBuf,
    pub deleted_at: i64,
    /// A drive's own trash (`$topdir/.Trash…`) must not restore out of that drive
    pub within: Option<PathBuf>,
    /// Of the content of the record (Linux: and of the time it was written)
    pub stamp: String,
    /// Whether it may be deleted for good (not where the owner of the trash could not be checked)
    pub deletable: bool,
}

impl Record {
    pub(super) fn id(&self) -> String {
        format!("{}:{}", self.stamp, name::wire(sys::key(self)))
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn stamp(parts: &[&[u8]]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part);
    }
    hash.finalize()[..8].iter().map(|b| format!("{b:02x}")).collect()
}

/// The stamp and the path of an id
#[cfg(any(windows, target_os = "linux"))]
fn split_id(id: &str) -> FsResult<(&str, &str)> {
    id.split_once(':').filter(|(stamp, _)| stamp.len() == 16).ok_or_else(not_an_item)
}

#[cfg(any(windows, target_os = "linux"))]
fn not_an_item() -> FsError {
    FsError::new("invalid", "ゴミ箱の項目ではありません")
}

pub fn list() -> FsResult<Vec<OsTrashItem>> {
    Ok(items(records()?))
}

pub(super) fn records() -> FsResult<Vec<Record>> {
    sys::all()
}

/// Newest first
pub(super) fn items(records: Vec<Record>) -> Vec<OsTrashItem> {
    let mut out: Vec<OsTrashItem> = records
        .into_iter()
        .filter_map(|r| {
            // A record without its item (left over, or being removed right now) is not listed
            let meta = fs::symlink_metadata(&r.data).ok()?;
            Some(OsTrashItem {
                id: r.id(),
                data: name::wire(&r.data),
                original_path: name::wire(&r.original),
                kind: if meta.is_dir() { "dir" } else { "file" },
                size: if meta.is_file() { meta.len() } else { 0 },
                deleted_at: r.deleted_at,
            })
        })
        .collect();
    out.sort_by(|a, b| b.deleted_at.cmp(&a.deleted_at).then_with(|| a.id.cmp(&b.id)));
    out
}

fn gone() -> FsError {
    FsError::new("not_found", "ゴミ箱に見つかりません")
}

/// Puts an item back where it was, and gives that path
pub fn restore(id: &str) -> FsResult<String> {
    put_back(&sys::finder()?(id)?)
}

pub fn restore_many(ids: &[String]) -> FsResult<Vec<BatchPathResult>> {
    // Refused as a whole where there is no OS trash
    Ok(restore_each(ids, sys::finder()?))
}

/// Each record is read right before its item is moved
pub(super) fn restore_each(ids: &[String], find: impl Fn(&str) -> FsResult<Record>) -> Vec<BatchPathResult> {
    ids.iter()
        .map(|id| match find(id) {
            Ok(r) => match put_back(&r) {
                Ok(path) => BatchPathResult { path: Some(path), error: None },
                Err(e) => BatchPathResult { path: None, error: Some(reason(&e, &r.original)) },
            },
            Err(e) => BatchPathResult { path: None, error: Some(e.message) },
        })
        .collect()
}

/// Why an item of a batch stayed in the trash
fn reason(e: &FsError, original: &Path) -> String {
    let name = original.file_name().map_or_else(|| name::wire(original), name::wire);
    match e.code {
        "exists" => restore_collision_message(original),
        "parent_missing" => format!("「{name}」は元のフォルダがないため、戻せません"),
        "denied" => format!("「{name}」は権限がないため、戻せません"),
        "not_found" => gone().message,
        _ => format!("「{name}」を戻せませんでした: {}", e.message),
    }
}

pub(super) fn put_back(r: &Record) -> FsResult<String> {
    fs::symlink_metadata(&r.data).map_err(|e| if e.kind() == io::ErrorKind::NotFound { gone() } else { FsError::io(&e, &r.data) })?;
    if let (Some(top), Some(parent)) = (&r.within, r.original.parent()) {
        // Also through links. A parent that is not there is reported by the move itself
        if let (Ok(parent), Ok(top)) = (fs::canonicalize(parent), fs::canonicalize(top)) {
            if !parent.starts_with(&top) {
                return Err(FsError::new("unsupported", format!("このディスクの外へは戻せません: {}", r.original.display())));
            }
        }
    }
    // Refuses a taken name in the move itself. Another drive: copy, compare, then remove
    super::ops::rename_new(&r.data, &r.original)?;
    if let Err(e) = fs::remove_file(&r.info) {
        // A record without an item is not listed. ログ（標準エラー）にパスを書かない
        eprintln!("[fs] ゴミ箱の記録を削除できませんでした: {}", e.kind());
    }
    sys::left(&r.data, Some(&r.original));
    Ok(name::wire(&r.original))
}

/// Deletes an item of the trash for good
pub fn purge(id: &str) -> FsResult<()> {
    delete(&sys::finder()?(id)?)
}

pub(super) fn delete(r: &Record) -> FsResult<()> {
    if !r.deletable {
        return Err(FsError::new("unsupported", "この場所は所有者を確認できないため、完全削除できません"));
    }
    match fs::symlink_metadata(&r.data) {
        Ok(meta) => remove_item(&r.data, &meta).map_err(|e| FsError::io(&e, &r.data))?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(FsError::io(&e, &r.data)),
    }
    // The record stays until the item is gone, so that a failed delete can be tried again
    fs::remove_file(&r.info).map_err(|e| FsError::io(&e, &r.info))?;
    sys::left(&r.data, None);
    Ok(())
}

/// Never through a link
fn remove_item(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
    if meta.file_type().is_symlink() {
        // Windows: a link to a folder is removed as a folder
        return fs::remove_file(path).or_else(|e| fs::remove_dir(path).map_err(|_| e));
    }
    if meta.is_dir() {
        return fs::remove_dir_all(path);
    }
    #[cfg(windows)]
    {
        let mut perms = meta.permissions();
        if perms.readonly() {
            // Windows only: clears FILE_ATTRIBUTE_READONLY, without which the file cannot be deleted
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            fs::set_permissions(path, perms)?;
        }
    }
    fs::remove_file(path)
}

#[cfg(target_os = "linux")]
pub(super) mod sys {
    use super::{gone, Record};
    use crate::fs::error::{FsError, FsResult};
    use percent_encoding::percent_decode;
    use std::collections::HashSet;
    use std::ffi::{OsStr, OsString};
    use std::fs;
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::path::{Component, Path, PathBuf};

    /// What may be done with a trash folder that is used
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub enum Use {
        All,
        /// The owner could not be checked: listed and restored from, never deleted from
        Restore,
    }

    /// What is in the home trash and in the trash folders of the mounted drives
    pub fn all() -> FsResult<Vec<Record>> {
        let mut folders = found()?;
        // One folder can be mounted at two places
        let mut seen = HashSet::new();
        folders.sort();
        folders.retain(|f| fs::metadata(f).is_ok_and(|m| seen.insert((m.dev(), m.ino()))));
        Ok(folders.iter().flat_map(|folder| records(folder)).collect())
    }

    /// The home trash and what looks like a trash on the mounted drives (before `usable`)
    fn found() -> FsResult<Vec<PathBuf>> {
        match trash::os_limited::trash_folders() {
            Ok(folders) => Ok(folders.into_iter().collect()),
            // Nothing was ever trashed
            Err(_) if !home().is_some_and(|h| h.exists()) => Ok(Vec::new()),
            Err(e) => Err(FsError::new("io", format!("ゴミ箱を読めませんでした: {e}"))),
        }
    }

    /// The home trash is the choice of the user. A trash of a drive can be made by anyone who can write there (another
    /// user on `/dev/shm`, a prepared USB stick), so it must be ours, and nothing in it may lead elsewhere.
    ///
    /// sshfs shows the owners of the other side (root, or another number), so ours does not look like ours. On a mount
    /// that `private_mount` accepts, a trash folder with the same owner as the top of the drive is restored from too.
    /// Nothing is deleted there: the owner can be the same for everyone (a Windows server), and with `follow_symlinks`,
    /// which the mount table does not show, a link looks like what it points to
    pub fn usable(folder: &Path) -> Option<Use> {
        if home().as_deref() == Some(folder) {
            return Some(Use::All);
        }
        // SAFETY: getuid has no preconditions
        let uid = unsafe { libc::getuid() };
        // `.Trash/$uid`: `.Trash` is a folder with the sticky bit, not a link
        let shared = folder.parent().filter(|p| p.file_name() == Some(OsStr::new(".Trash")));
        if shared.is_some_and(|p| !fs::symlink_metadata(p).is_ok_and(|m| m.is_dir() && m.mode() & libc::S_ISVTX != 0)) {
            return None;
        }
        // Held open until the end: its mount stays, and the number of the mount is not given to another one
        let held = fs::OpenOptions::new().read(true).custom_flags(libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW).open(folder).ok()?;
        let dev = held.metadata().ok()?.dev();
        let parts = [folder.to_path_buf(), folder.join("info"), folder.join("files")].map(|p| fs::symlink_metadata(p).ok().filter(fs::Metadata::is_dir));
        let [Some(own), Some(info), Some(files)] = parts else { return None };
        let parts = [own, info, files];
        if parts.iter().all(|m| m.uid() == uid) {
            return Some(Use::All);
        }
        let top = fs::symlink_metadata(shared.unwrap_or(folder).parent()?).ok()?;
        let same = top.dev() == dev && parts.iter().all(|m| m.dev() == dev && m.uid() == top.uid());
        (same && private_mount(&held, uid)).then_some(Use::Restore)
    }

    /// A FUSE mount that this user made and that no other local user can reach
    fn private_mount(held: &fs::File, uid: u32) -> bool {
        let Ok(info) = fs::read_to_string(format!("/proc/self/fdinfo/{}", held.as_raw_fd())) else { return false };
        let Some(id) = info.lines().find_map(|line| line.strip_prefix("mnt_id:")) else { return false };
        fs::read("/proc/self/mountinfo").is_ok_and(|table| private_fuse(&table, id.trim(), uid))
    }

    /// Whether the line of `/proc/self/mountinfo` for this mount is a FUSE mount of this user without `allow_other` and
    /// `allow_root`. Not `fuseblk`: that is a disk, which someone else may have prepared
    pub fn private_fuse(table: &[u8], mount_id: &str, uid: u32) -> bool {
        let user = format!("user_id={uid}");
        table.split(|&b| b == b'\n').any(|line| {
            // Spaces in names are written as `\040`
            let mut fields = line.split(|&b| b == b' ');
            if fields.next() != Some(mount_id.as_bytes()) {
                return false;
            }
            // After the optional fields: `-`, the type, the source and the options of the filesystem
            let mut fields = fields.skip_while(|&f| f != b"-").skip(1);
            let (Some(kind), Some(_), Some(options)) = (fields.next(), fields.next(), fields.next()) else { return false };
            let has = |name: &str| options.split(|&b| b == b',').any(|o| o == name.as_bytes());
            (kind == b"fuse" || kind.starts_with(b"fuse.")) && has(&user) && !has("allow_other") && !has("allow_root")
        })
    }

    /// `$XDG_DATA_HOME/Trash`
    fn home() -> Option<PathBuf> {
        let set = |key: &str| std::env::var_os(key).filter(|v| !v.is_empty()).map(PathBuf::from);
        set("XDG_DATA_HOME").map(|d| d.join("Trash")).or_else(|| set("HOME").map(|h| h.join(".local/share/Trash")))
    }

    pub fn records(folder: &Path) -> Vec<Record> {
        let Some(allowed) = usable(folder) else { return Vec::new() };
        let Ok(dir) = fs::read_dir(folder.join("info")) else { return Vec::new() };
        dir.filter_map(|entry| read(entry.ok()?.path(), folder, allowed)).collect()
    }

    /// Looks items up by their id, in the trash folders that are there now
    pub fn finder() -> FsResult<impl Fn(&str) -> FsResult<Record>> {
        let known = found()?;
        Ok(move |id: &str| record_in(id, &known))
    }

    /// The record of one item of these trash folders, by its id
    pub fn record_in(id: &str, known: &[PathBuf]) -> FsResult<Record> {
        let (stamp, info) = super::split_id(id)?;
        let info = crate::fs::entry::abs(info)?;
        fs::symlink_metadata(&info).map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { gone() } else { FsError::io(&e, &info) })?;
        let (folder, allowed) = info
            .parent()
            .filter(|p| p.file_name() == Some(OsStr::new("info")))
            .and_then(Path::parent)
            .filter(|f| known.iter().any(|k| k == f))
            .and_then(|f| Some((f.to_path_buf(), usable(f)?)))
            .ok_or_else(super::not_an_item)?;
        read(info, &folder, allowed).filter(|r| r.stamp == stamp).ok_or_else(gone)
    }

    pub fn key(r: &Record) -> &Path {
        &r.info
    }

    /// File managers watch the folders themselves
    pub fn left(_data: &Path, _to: Option<&Path>) {}

    fn read(info: PathBuf, folder: &Path, allowed: Use) -> Option<Record> {
        let meta = fs::symlink_metadata(&info).ok()?;
        if info.extension()? != "trashinfo" || !meta.is_file() {
            return None;
        }
        // `...trashinfo` and `..trashinfo` would stand for the folder that holds `files`, and for `files` itself
        let stem = info.file_stem()?;
        if stem == ".." || stem == "." {
            return None;
        }
        let text = fs::read(&info).ok()?;
        let mut lines = text.split(|&b| b == b'\n');
        if lines.next()?.trim_ascii() != b"[Trash Info]" {
            return None;
        }
        let (mut path, mut date) = (None, None);
        for line in lines {
            let Some(at) = line.iter().position(|&b| b == b'=') else { continue };
            let value = line[at + 1..].trim_ascii();
            match line[..at].trim_ascii() {
                b"Path" if path.is_none() => path = Some(PathBuf::from(OsString::from_vec(percent_decode(value).collect()))),
                b"DeletionDate" if date.is_none() => date = Some(local_millis(value).unwrap_or(0)),
                _ => {}
            }
        }
        let path = path?;
        if path.file_name().is_none() || path.as_os_str().as_bytes().contains(&0) {
            return None;
        }
        // A relative path starts at the folder that holds the trash folder (`.Trash/$uid`: the one that holds `.Trash`)
        let holder = folder.parent()?;
        let top = if holder.file_name() == Some(OsStr::new(".Trash")) { holder.parent()? } else { holder };
        let original = if path.is_absolute() {
            path
        } else if path.components().any(|c| c == Component::ParentDir) {
            return None;
        } else {
            top.join(path)
        };
        Some(Record {
            data: folder.join("files").join(stem),
            within: (home().as_deref() != Some(folder)).then(|| top.to_path_buf()),
            stamp: super::stamp(&[&text, &meta.mtime().to_le_bytes(), &meta.mtime_nsec().to_le_bytes()]),
            info,
            original,
            deleted_at: date.unwrap_or(0),
            deletable: allowed == Use::All,
        })
    }

    /// `2026-01-31T12:34:56` in local time
    #[allow(clippy::unnecessary_cast)] // `time_t` is narrower on 32 bit
    fn local_millis(text: &[u8]) -> Option<i64> {
        let s = std::str::from_utf8(text).ok()?;
        let number = |from: usize, to: usize| s.get(from..to)?.parse::<i32>().ok();
        // SAFETY: a `tm` of zeros is valid
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        tm.tm_year = number(0, 4)? - 1900;
        tm.tm_mon = number(5, 7)? - 1;
        tm.tm_mday = number(8, 10)?;
        tm.tm_hour = number(11, 13)?;
        tm.tm_min = number(14, 16)?;
        tm.tm_sec = number(17, 19)?;
        tm.tm_isdst = -1;
        // SAFETY: `tm` is filled in above
        let seconds = unsafe { libc::mktime(&mut tm) };
        (seconds != -1).then(|| seconds as i64 * 1000)
    }
}

/// The `$I…` record of the Recycle Bin: version (1: up to Windows 8, 2: since 10), size, time of deletion (FILETIME),
/// and the original path (version 2 has its length first). Gives the path in UTF-16 and the time in ms since the epoch
#[cfg(any(windows, test))]
pub(super) fn bin_record(bytes: &[u8]) -> Option<(Vec<u16>, i64)> {
    let number = |at: usize| Some(u64::from_le_bytes(bytes.get(at..at + 8)?.try_into().ok()?));
    let path = match number(0)? {
        1 => bytes.get(24..24 + 520)?,
        2 => {
            let units = u32::from_le_bytes(bytes.get(24..28)?.try_into().ok()?) as usize;
            bytes.get(28..units.checked_mul(2)?.checked_add(28)?)?
        }
        _ => return None,
    };
    let path: Vec<u16> = path.as_chunks::<2>().0.iter().map(|&c| u16::from_le_bytes(c)).take_while(|&u| u != 0).collect();
    // 100 ns since 1601
    let deleted = (number(16)? / 10_000) as i64 - 11_644_473_600_000;
    (!path.is_empty()).then_some((path, deleted.max(0)))
}

#[cfg(windows)]
pub(super) mod sys {
    use super::{bin_record, gone, Record};
    use crate::fs::error::{FsError, FsResult};
    use std::ffi::OsString;
    use std::fs;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Path, PathBuf};

    pub fn all() -> FsResult<Vec<Record>> {
        let data = in_the_bin().map_err(|e| FsError::new("io", format!("ゴミ箱を読めませんでした: {e}")))?;
        Ok(data
            .into_iter()
            .filter_map(|data| {
                let info = renamed(&data, b'R', b'I')?;
                read(info, data)
            })
            .collect())
    }

    /// The `$R…` paths of what the shell shows in the Recycle Bin of this user. The shell knows where the bin of every
    /// drive is (also of a drive without a letter), and paths in UTF-16 keep names that are not valid Unicode
    fn in_the_bin() -> windows::core::Result<Vec<PathBuf>> {
        use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED};
        use windows::Win32::UI::Shell::{BHID_EnumItems, FOLDERID_RecycleBinFolder, IEnumShellItems, IShellItem, SHGetKnownFolderItem, KF_FLAG_DEFAULT, SIGDN_FILESYSPATH};
        struct Com(bool);
        impl Drop for Com {
            fn drop(&mut self) {
                if self.0 {
                    // SAFETY: paired with the call that succeeded, on the same thread
                    unsafe { CoUninitialize() };
                }
            }
        }
        // SAFETY: undone by `Com` on this thread, after the interfaces below are gone (dropped in reverse order)
        let _com = Com(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok());
        let mut out = Vec::new();
        // SAFETY: the interfaces are used on this thread only, and every text of the shell is freed after it was copied
        unsafe {
            let bin: IShellItem = SHGetKnownFolderItem(&FOLDERID_RecycleBinFolder, KF_FLAG_DEFAULT, None)?;
            let items: IEnumShellItems = bin.BindToHandler(None, &BHID_EnumItems)?;
            loop {
                let mut next = [None];
                let mut fetched = 0u32;
                items.Next(&mut next, Some(&mut fetched))?;
                let Some(item) = next[0].take().filter(|_| fetched > 0) else { break };
                let Ok(text) = item.GetDisplayName(SIGDN_FILESYSPATH) else { continue };
                out.push(PathBuf::from(OsString::from_wide(text.as_wide())));
                CoTaskMemFree(Some(text.0.cast_const().cast()));
            }
        }
        Ok(out)
    }

    /// Looks items up by their id
    pub fn finder() -> FsResult<fn(&str) -> FsResult<Record>> {
        Ok(record)
    }

    fn record(id: &str) -> FsResult<Record> {
        let (stamp, data) = super::split_id(id)?;
        let data = crate::fs::entry::abs(data)?;
        // `$Recycle.Bin\<user>\$R…` (without the folder of the user on a drive that has no users)
        let is_bin = |p: Option<&Path>| p.and_then(Path::file_name).is_some_and(|n| n.eq_ignore_ascii_case("$Recycle.Bin"));
        let inside = is_bin(data.parent()) || is_bin(data.parent().and_then(Path::parent));
        let info = renamed(&data, b'R', b'I').filter(|_| inside).ok_or_else(super::not_an_item)?;
        read(info, data).filter(|r| r.stamp == stamp).ok_or_else(gone)
    }

    pub fn key(r: &Record) -> &Path {
        &r.data
    }

    /// `$Ixxxxxx.ext` and `$Rxxxxxx.ext` go together
    fn renamed(path: &Path, from: u8, to: u8) -> Option<PathBuf> {
        let mut units: Vec<u16> = path.file_name()?.encode_wide().collect();
        if units.len() < 2 || units[0] != u16::from(b'$') || units[1] != u16::from(from) {
            return None;
        }
        units[1] = u16::from(to);
        Some(path.with_file_name(OsString::from_wide(&units)))
    }

    pub fn read(info: PathBuf, data: PathBuf) -> Option<Record> {
        let bytes = fs::read(&info).ok()?;
        let (path, deleted_at) = bin_record(&bytes)?;
        let original = PathBuf::from(OsString::from_wide(&path));
        let stamp = super::stamp(&[&bytes]);
        (original.is_absolute() && original.file_name().is_some()).then_some(Record { info, data, original, deleted_at, within: None, stamp, deletable: true })
    }

    /// Tells Explorer that an item left the bin (moved `to`, or deleted), so that its window and icon follow
    pub fn left(data: &Path, to: Option<&Path>) {
        use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_DELETE, SHCNE_RENAMEITEM, SHCNF_PATHW};
        let wide = |p: &Path| -> Vec<u16> { p.as_os_str().encode_wide().chain(std::iter::once(0)).collect() };
        let from = wide(data);
        let to = to.map(wide);
        let event = if to.is_some() { SHCNE_RENAMEITEM } else { SHCNE_DELETE };
        // SAFETY: both texts end with 0 and live during the call
        unsafe { SHChangeNotify(event, SHCNF_PATHW, Some(from.as_ptr().cast()), to.as_ref().map(|t| t.as_ptr().cast())) };
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
pub(super) mod sys {
    use super::Record;
    use crate::fs::error::{FsError, FsResult};
    use std::path::Path;

    fn unsupported() -> FsError {
        FsError::new("unsupported", "この OS のゴミ箱は、アプリからは扱えません")
    }

    pub fn all() -> FsResult<Vec<Record>> {
        Err(unsupported())
    }

    pub fn finder() -> FsResult<fn(&str) -> FsResult<Record>> {
        Err(unsupported())
    }

    pub fn key(r: &Record) -> &Path {
        &r.info
    }

    pub fn left(_data: &Path, _to: Option<&Path>) {}
}
