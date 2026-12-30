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

use super::error::{FsError, FsResult};
use super::name;
use super::ops::{restore_collision_message, BatchPathResult};
use serde::Serialize;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

/// One item of the trash, as the screen gets it
#[derive(Debug, Clone, Serialize)]
pub struct OsTrashItem {
    /// Linux: the `.trashinfo` file. Windows: the `$R…` file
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
}

impl Record {
    pub(super) fn id(&self) -> String {
        name::wire(sys::key(self))
    }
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
    put_back(&sys::record(id)?)
}

pub fn restore_many(ids: &[String]) -> FsResult<Vec<BatchPathResult>> {
    // Refused as a whole where there is no OS trash
    sys::supported()?;
    Ok(ids
        .iter()
        .map(|id| match sys::record(id) {
            Ok(r) => match put_back(&r) {
                Ok(path) => BatchPathResult { path: Some(path), error: None },
                Err(e) => BatchPathResult { path: None, error: Some(reason(&e, &r.original)) },
            },
            Err(e) => BatchPathResult { path: None, error: Some(e.message) },
        })
        .collect())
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
    // Refuses a taken name in the rename itself. Another drive: copy, compare, then remove
    super::ops::rename_until(&r.data, &r.original, false, &AtomicBool::new(false))?;
    if let Err(e) = fs::remove_file(&r.info) {
        // A record without an item is not listed. ログ（標準エラー）にパスを書かない
        eprintln!("[fs] ゴミ箱の記録を削除できませんでした: {}", e.kind());
    }
    sys::left(&r.data, Some(&r.original));
    Ok(name::wire(&r.original))
}

/// Deletes an item of the trash for good
pub fn purge(id: &str) -> FsResult<()> {
    delete(&sys::record(id)?)
}

pub(super) fn delete(r: &Record) -> FsResult<()> {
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
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::os::unix::fs::MetadataExt;
    use std::path::{Component, Path, PathBuf};

    pub fn supported() -> FsResult<()> {
        Ok(())
    }

    /// What is in the home trash and in the trash folders of the mounted drives
    pub fn all() -> FsResult<Vec<Record>> {
        Ok(folders()?.iter().flat_map(|folder| records(folder)).collect())
    }

    fn folders() -> FsResult<Vec<PathBuf>> {
        let mut found: Vec<PathBuf> = match trash::os_limited::trash_folders() {
            Ok(folders) => folders.into_iter().collect(),
            // Nothing was ever trashed
            Err(_) if !home().is_some_and(|h| h.exists()) => Vec::new(),
            Err(e) => return Err(FsError::new("io", format!("ゴミ箱を読めませんでした: {e}"))),
        };
        // One folder can be mounted at two places
        let mut seen = HashSet::new();
        found.sort();
        found.retain(|f| fs::metadata(f).is_ok_and(|m| seen.insert((m.dev(), m.ino()))));
        Ok(found)
    }

    /// `$XDG_DATA_HOME/Trash`
    fn home() -> Option<PathBuf> {
        let set = |key: &str| std::env::var_os(key).filter(|v| !v.is_empty()).map(PathBuf::from);
        set("XDG_DATA_HOME").map(|d| d.join("Trash")).or_else(|| set("HOME").map(|h| h.join(".local/share/Trash")))
    }

    pub fn records(folder: &Path) -> Vec<Record> {
        let Ok(dir) = fs::read_dir(folder.join("info")) else { return Vec::new() };
        dir.filter_map(|entry| read(entry.ok()?.path(), folder)).collect()
    }

    /// The record of one item, by the path of its `.trashinfo`
    pub fn record(id: &str) -> FsResult<Record> {
        let info = crate::fs::entry::abs(id)?;
        let folder = info.parent().filter(|p| p.file_name() == Some(OsStr::new("info"))).and_then(Path::parent).filter(|f| is_trash(f));
        let Some(folder) = folder.map(Path::to_path_buf) else {
            return Err(FsError::new("invalid", "ゴミ箱の項目ではありません"));
        };
        read(info, &folder).ok_or_else(gone)
    }

    /// `$XDG_DATA_HOME/Trash`, `$topdir/.Trash-$uid` or `$topdir/.Trash/$uid`
    fn is_trash(folder: &Path) -> bool {
        // SAFETY: getuid has no preconditions
        let uid = unsafe { libc::getuid() }.to_string();
        let name = folder.file_name();
        home().as_deref() == Some(folder)
            || name == Some(OsStr::new(&format!(".Trash-{uid}")))
            || (name == Some(OsStr::new(&uid)) && folder.parent().and_then(Path::file_name) == Some(OsStr::new(".Trash")))
    }

    pub fn key(r: &Record) -> &Path {
        &r.info
    }

    /// File managers watch the folders themselves
    pub fn left(_data: &Path, _to: Option<&Path>) {}

    fn read(info: PathBuf, folder: &Path) -> Option<Record> {
        if info.extension()? != "trashinfo" || !fs::symlink_metadata(&info).ok()?.is_file() {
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
            data: folder.join("files").join(info.file_stem()?),
            within: (home().as_deref() != Some(folder)).then(|| top.to_path_buf()),
            info,
            original,
            deleted_at: date.unwrap_or(0),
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
    let path: Vec<u16> = path.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|&u| u != 0).collect();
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

    pub fn supported() -> FsResult<()> {
        Ok(())
    }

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

    /// The record of one item, by the path of its `$R…`
    pub fn record(id: &str) -> FsResult<Record> {
        let data = crate::fs::entry::abs(id)?;
        // `$Recycle.Bin\<user>\$R…` (without the folder of the user on a drive that has no users)
        let is_bin = |p: Option<&Path>| p.and_then(Path::file_name).is_some_and(|n| n.eq_ignore_ascii_case("$Recycle.Bin"));
        let inside = is_bin(data.parent()) || is_bin(data.parent().and_then(Path::parent));
        let Some(info) = renamed(&data, b'R', b'I').filter(|_| inside) else {
            return Err(FsError::new("invalid", "ゴミ箱の項目ではありません"));
        };
        read(info, data).ok_or_else(gone)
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

    fn read(info: PathBuf, data: PathBuf) -> Option<Record> {
        let (path, deleted_at) = bin_record(&fs::read(&info).ok()?)?;
        let original = PathBuf::from(OsString::from_wide(&path));
        (original.is_absolute() && original.file_name().is_some()).then_some(Record { info, data, original, deleted_at, within: None })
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

    pub fn supported() -> FsResult<()> {
        Err(FsError::new("unsupported", "この OS のゴミ箱は、アプリからは扱えません"))
    }

    pub fn all() -> FsResult<Vec<Record>> {
        supported().map(|()| Vec::new())
    }

    pub fn record(_id: &str) -> FsResult<Record> {
        supported()?;
        Err(super::gone())
    }

    pub fn key(r: &Record) -> &Path {
        &r.info
    }

    pub fn left(_data: &Path, _to: Option<&Path>) {}
}
