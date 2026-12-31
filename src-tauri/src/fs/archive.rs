//! zip / 7z の圧縮とスマート解凍（純 Rust。Windows・Linux・Android 共通）。
//!
//! スマート解凍の仕様:
//! - アーカイブ内の先頭階層が 1 つのフォルダだけ（例: `a/foo.txt`, `a/bar.txt`）なら、
//!   二重フォルダ（`~/a/a/`）にせず `~/a/` 内にアイテムを揃える（`~/a` が既にあれば `~/a (2)/`）。
//! - 先頭階層に複数の項目がある、またはファイル 1 つだけなら、書庫名から拡張子を除いたフォルダ（`~/a/`）を作ってその中に展開する（親フォルダを散らかさない）。
//! - `..` や絶対パスを含む不正なエントリは展開しない（Zip Slip 対策）。
//!
//! 名前の仕様: 書庫の中にも、展開して作るものにも、UTF-8（7z は UTF-16）の名前を書く。
//! - 圧縮: UTF-8 でない名前は、画面と同じ読み（`name::shown`）で書く。7z はバイトを持てず、zip でも他の道具が別の文字に読む。
//! - 展開: UTF-8 の印の無い古い zip の名前は、日本語として読めれば読み（Shift_JIS など）、読めなければ zip の仕様（CP437）。
//!
//! 圧縮も解凍も一時の名前（`.part`）へ書き、完了してから最後の名前へ付け替える。中止・失敗のときは一時のものを削除する。

use super::entry::{entry_of, Entry};
use super::error::{FsError, FsResult};
use super::name;
use super::ops::publish;
use serde::Serialize;
use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use zip::write::SimpleFileOptions;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveFormat {
    Zip,
    SevenZ,
}

impl ArchiveFormat {
    pub fn from_ext(path_or_ext: &str) -> Option<Self> {
        let lower = path_or_ext.to_ascii_lowercase();
        if lower == "zip" || lower.ends_with(".zip") {
            Some(Self::Zip)
        } else if lower == "7z" || lower.ends_with(".7z") {
            Some(Self::SevenZ)
        } else {
            None
        }
    }

    pub fn ext(self) -> &'static str {
        match self {
            Self::Zip => "zip",
            Self::SevenZ => "7z",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ArchiveProgress {
    pub done: usize,
    pub total: usize,
}

/// アーカイブ内の相対パスを安全に分解する。空・`.` はスキップ（None）、`..` やドライブ文字は拒否
fn clean_archive_rel(raw: &str) -> FsResult<Option<PathBuf>> {
    let unsafe_path = || FsError::new("invalid", format!("安全でないパスを含む書庫は解凍できません: {raw}"));
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_start_matches('/');
    if trimmed.is_empty() {
        return Ok(None);
    }
    let mut out = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::CurDir => {}
            // On Windows, a later part such as `C:` is a normal part of the whole path, but `push` takes it for a drive
            // and drops what is before it: each part has to be a normal one by itself too
            Component::Normal(seg) if matches!(Path::new(seg).components().next(), Some(Component::Normal(_))) => out.push(seg),
            Component::Normal(_) | Component::ParentDir | Component::RootDir | Component::Prefix(_) => return Err(unsafe_path()),
        }
    }
    if out.as_os_str().is_empty() {
        Ok(None)
    } else {
        Ok(Some(out))
    }
}

fn is_macos_junk(rel: &Path) -> bool {
    rel.components()
        .next()
        .and_then(|c| c.as_os_str().to_str())
        == Some("__MACOSX")
}

/// 展開先のフォルダ名（既存とぶつからないもの）を選ぶ
pub fn unique_dest_dir(parent: &Path, desired_name: impl AsRef<OsStr>) -> PathBuf {
    let desired_name = desired_name.as_ref();
    let base = if desired_name.to_str().is_some_and(|name| name.trim().is_empty()) {
        OsStr::new("extracted")
    } else {
        desired_name
    };
    // The bytes of the archive's own name stay as they are (it need not be UTF-8)
    let with = |suffix: &str| {
        let mut name = base.to_os_string();
        name.push(suffix);
        parent.join(name)
    };
    // A name there that is not UTF-8 is, to the user, the name it reads as
    let readings: HashSet<String> = fs::read_dir(parent)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.file_name())
        .filter(|n| n.to_str().is_none())
        .map(|n| name::shown(&name::wire(n)))
        .filter(|n| !n.contains('\u{FFFD}'))
        .collect();
    let taken = |p: &Path| p.exists() || p.file_name().and_then(OsStr::to_str).is_some_and(|n| readings.contains(n));
    let first = parent.join(base);
    if !taken(&first) {
        return first;
    }
    for n in 2..10_000 {
        let cand = with(&format!(" ({n})"));
        if !taken(&cand) {
            return cand;
        }
    }
    with("-extracted")
}

/// 解凍先と剥がす先頭フォルダを決める
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractPlan {
    /// 作るフォルダの絶対パス
    pub dest_dir: PathBuf,
    /// エントリ先頭から剥がす単一フォルダ名（無ければ None）
    pub strip_top: Option<String>,
}

pub fn plan_extract(
    entries: &[(PathBuf, bool)],
    archive_stem: &str,
    dest_parent: &Path,
) -> ExtractPlan {
    let meaningful: Vec<&(PathBuf, bool)> = entries
        .iter()
        .filter(|(p, _)| !is_macos_junk(p))
        .collect();
    let list = if meaningful.is_empty() {
        entries.iter().collect::<Vec<_>>()
    } else {
        meaningful
    };
    let mut roots = HashSet::<String>::new();
    let mut top_is_dir = false;
    for (rel, is_dir) in &list {
        let mut comps = rel.components();
        if let Some(Component::Normal(first)) = comps.next() {
            let name = first.to_string_lossy().into_owned();
            if *is_dir || comps.next().is_some() {
                top_is_dir = true;
            }
            roots.insert(name);
        }
    }
    if roots.len() == 1 && top_is_dir {
        let top = roots.into_iter().next().unwrap();
        ExtractPlan {
            dest_dir: unique_dest_dir(dest_parent, &top),
            strip_top: Some(top),
        }
    } else {
        ExtractPlan {
            dest_dir: unique_dest_dir(dest_parent, archive_stem),
            strip_top: None,
        }
    }
}

fn map_entry_dest(rel: &Path, plan: &ExtractPlan) -> Option<PathBuf> {
    let stripped = match &plan.strip_top {
        Some(top) => {
            let mut comps = rel.components();
            let first = comps.next()?;
            if first.as_os_str().to_string_lossy() != top.as_str() {
                // __MACOSX など単一ルート以外の付属項目は無視
                return None;
            }
            let rest: PathBuf = comps.collect();
            if rest.as_os_str().is_empty() {
                return None;
            }
            rest
        }
        None => rel.to_path_buf(),
    };
    Some(plan.dest_dir.join(stripped))
}

/// The names that the items of one folder get inside the archive (their names, and whether each is a folder). An
/// archive holds text names: a name that is not UTF-8 is written as it reads, told apart like a copy when a sibling has
/// that name
fn archive_names(items: &[(OsString, bool)]) -> Vec<String> {
    let mut taken: HashSet<String> = items.iter().filter_map(|(n, _)| n.to_str().map(str::to_owned)).collect();
    items
        .iter()
        .map(|(n, is_dir)| match n.to_str() {
            Some(s) => s.to_owned(),
            None => {
                let free = name::free_name(&name::shown(&name::wire(n)), *is_dir, |c| taken.contains(c));
                taken.insert(free.clone());
                free
            }
        })
        .collect()
}

/// A file or folder to compress: where it is, its name inside the archive (separated by `/`), and whether it is a folder
type Source = (PathBuf, String, bool);

fn collect_sources(sources: &[PathBuf]) -> FsResult<Vec<Source>> {
    let mut roots = Vec::new();
    for src in sources {
        let meta = fs::symlink_metadata(src).map_err(|e| FsError::io(&e, src))?;
        let name = src
            .file_name()
            .ok_or_else(|| FsError::new("invalid", "ルートは圧縮できません"))?;
        if !meta.is_dir() && !meta.is_file() {
            return Err(FsError::new(
                "unsupported",
                format!("この種類の項目は圧縮できません: {}", src.display()),
            ));
        }
        roots.push((src.clone(), name.to_os_string(), meta.is_dir()));
    }
    let mut items = Vec::new();
    add_sources(roots, "", &mut items)?;
    Ok(items)
}

/// The items of one folder of the archive (`prefix` ends with `/`), and what is below them
fn add_sources(found: Vec<(PathBuf, OsString, bool)>, prefix: &str, out: &mut Vec<Source>) -> FsResult<()> {
    let names = archive_names(&found.iter().map(|(_, n, d)| (n.clone(), *d)).collect::<Vec<_>>());
    for ((path, _, is_dir), name) in found.into_iter().zip(names) {
        let rel = format!("{prefix}{name}");
        out.push((path.clone(), rel.clone(), is_dir));
        if is_dir {
            add_sources(children(&path)?, &format!("{rel}/"), out)?;
        }
    }
    Ok(())
}

/// The files and folders in `dir` (links are left out), in the order of their names
fn children(dir: &Path) -> FsResult<Vec<(PathBuf, OsString, bool)>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| FsError::io(&e, dir))? {
        let entry = entry.map_err(|e| FsError::io(&e, dir))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| FsError::io(&e, &path))?;
        if meta.is_dir() || meta.is_file() {
            found.push((path, entry.file_name(), meta.is_dir()));
        }
    }
    found.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(found)
}

fn temp_archive_path(dest: &Path) -> FsResult<PathBuf> {
    let parent = dest
        .parent()
        .ok_or_else(|| FsError::new("invalid", "親のフォルダがありません"))?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    Ok(parent.join(format!(".fixplor-arch-{}-{nanos}.part", std::process::id())))
}

/// 複数のファイル・フォルダを `.zip` または `.7z` に圧縮する。途中経過を `on_progress` に伝える
pub fn compress(
    sources: &[PathBuf],
    dest: &Path,
    format: ArchiveFormat,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(ArchiveProgress),
) -> FsResult<Entry> {
    if sources.is_empty() {
        return Err(FsError::new("invalid", "圧縮する項目がありません"));
    }
    if dest.exists() {
        return Err(FsError::new(
            "exists",
            format!("同じ名前がすでにあります: {}", dest.display()),
        ));
    }
    let parent = dest
        .parent()
        .ok_or_else(|| FsError::new("invalid", "親のフォルダがありません"))?;
    if !parent.is_dir() {
        return Err(FsError::new("parent_missing", "保存先のフォルダがありません"));
    }

    let items = collect_sources(sources)?;
    let total = items.len().max(1);
    on_progress(ArchiveProgress { done: 0, total });

    let tmp = temp_archive_path(dest)?;
    let res = match format {
        ArchiveFormat::Zip => compress_zip(&items, &tmp, cancel, &mut on_progress),
        ArchiveFormat::SevenZ => compress_7z(&items, &tmp, cancel, &mut on_progress),
    };
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp, dest) {
        let _ = fs::remove_file(&tmp);
        return Err(FsError::io(&e, dest));
    }
    entry_of(dest)
}

fn aborted() -> FsError {
    FsError::new("aborted", "中止しました")
}

/// 中止の旗が立ったら、読み手を失敗させる（1 つの大きな項目の途中でも止める）
struct Cancellable<'a, R> {
    inner: R,
    cancel: &'a AtomicBool,
}

impl<R: Read> Read for Cancellable<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(io::Error::other("cancelled"));
        }
        self.inner.read(buf)
    }
}

fn compress_zip(
    items: &[Source],
    tmp: &Path,
    cancel: &AtomicBool,
    on_progress: &mut impl FnMut(ArchiveProgress),
) -> FsResult<()> {
    let file = File::create(tmp).map_err(|e| FsError::io(&e, tmp))?;
    let mut writer = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let total = items.len().max(1);
    let mut buf = vec![0u8; 64 * 1024];
    for (idx, (src, name, is_dir)) in items.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(FsError::new("aborted", "中止しました"));
        }
        if *is_dir {
            writer
                .add_directory(format!("{name}/"), opts)
                .map_err(|e| FsError::new("io", format!("zip に書けませんでした: {e}")))?;
        } else {
            writer
                .start_file(name, opts)
                .map_err(|e| FsError::new("io", format!("zip に書けませんでした: {e}")))?;
            let mut f = File::open(src).map_err(|e| FsError::io(&e, src))?;
            loop {
                if cancel.load(Ordering::Relaxed) {
                    return Err(FsError::new("aborted", "中止しました"));
                }
                let n = f.read(&mut buf).map_err(|e| FsError::io(&e, src))?;
                if n == 0 {
                    break;
                }
                writer
                    .write_all(&buf[..n])
                    .map_err(|e| FsError::new("io", format!("zip に書けませんでした: {e}")))?;
            }
        }
        on_progress(ArchiveProgress {
            done: idx + 1,
            total,
        });
    }
    writer
        .finish()
        .map_err(|e| FsError::new("io", format!("zip を閉じられませんでした: {e}")))?;
    Ok(())
}

fn compress_7z(
    items: &[Source],
    tmp: &Path,
    cancel: &AtomicBool,
    on_progress: &mut impl FnMut(ArchiveProgress),
) -> FsResult<()> {
    let mut writer = sevenz_rust2::ArchiveWriter::create(tmp)
        .map_err(|e| FsError::new("io", format!("7z を作れませんでした: {e}")))?;
    let total = items.len().max(1);
    for (idx, (src, name, is_dir)) in items.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(FsError::new("aborted", "中止しました"));
        }
        let entry = sevenz_rust2::ArchiveEntry::from_path(src, name.clone());
        if *is_dir {
            writer
                .push_archive_entry::<File>(entry, None)
                .map_err(|e| FsError::new("io", format!("7z に書けませんでした: {e}")))?;
        } else {
            let reader = Cancellable { inner: File::open(src).map_err(|e| FsError::io(&e, src))?, cancel };
            writer
                .push_archive_entry(entry, Some(reader))
                .map_err(|e| if cancel.load(Ordering::Relaxed) { aborted() } else { FsError::new("io", format!("7z に書けませんでした: {e}")) })?;
        }
        on_progress(ArchiveProgress {
            done: idx + 1,
            total,
        });
    }
    writer
        .finish()
        .map_err(|e| FsError::new("io", format!("7z を閉じられませんでした: {e}")))?;
    Ok(())
}

/// `.zip` または `.7z` をスマートに解凍し、作ったフォルダの `Entry` を返す
pub fn extract(
    archive: &Path,
    dest_parent: Option<&Path>,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(ArchiveProgress),
) -> FsResult<Entry> {
    let fmt = archive
        .extension()
        .and_then(|s| s.to_str())
        .and_then(ArchiveFormat::from_ext)
        .ok_or_else(|| FsError::new("unsupported", "zip・7z 以外の書庫には対応していません"))?;
    let parent = match dest_parent {
        Some(p) => p,
        None => archive
            .parent()
            .ok_or_else(|| FsError::new("invalid", "親のフォルダがありません"))?,
    };
    if !parent.is_dir() {
        return Err(FsError::new("parent_missing", "解凍先のフォルダがありません"));
    }
    // The folder made for the archive is a new name: in UTF-8 even when the archive's own name is not
    let stem = archive.file_stem().unwrap_or(OsStr::new("extracted"));
    let read = stem.to_str().is_none().then(|| OsString::from(name::shown(&name::wire(stem))));
    let stem = read.as_deref().unwrap_or(stem);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let staging = parent.join(format!(".fixplor-extract-{}-{nanos}.part", std::process::id()));
    fs::create_dir(&staging).map_err(|e| FsError::io(&e, &staging))?;
    let written = match fmt {
        ArchiveFormat::Zip => extract_zip(archive, stem, parent, &staging, cancel, &mut on_progress),
        ArchiveFormat::SevenZ => extract_7z(archive, stem, parent, &staging, cancel, &mut on_progress),
    };
    let published = written.and_then(|name| publish_dir(&staging, parent, &name));
    if published.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    entry_of(&published?)
}

/// 解凍し終えたフォルダを、既存と重ならない名前へ付け替える
fn publish_dir(staging: &Path, parent: &Path, name: &OsStr) -> FsResult<PathBuf> {
    let mut tries = 0;
    loop {
        let dest = unique_dest_dir(parent, name);
        match publish(staging, &dest, false) {
            Ok(()) => return Ok(dest),
            // ウイルス対策などが開いているあいだは、付け替えられないことがある
            Err(e) if tries < 50 && (e.kind() == io::ErrorKind::AlreadyExists || cfg!(windows) && e.kind() == io::ErrorKind::PermissionDenied) => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            Err(e) => return Err(FsError::io(&e, &dest)),
        }
    }
}

/// `staging` へ解凍して、最後に付ける名前を返す
fn extract_zip(
    archive: &Path,
    stem: &OsStr,
    parent: &Path,
    staging: &Path,
    cancel: &AtomicBool,
    on_progress: &mut impl FnMut(ArchiveProgress),
) -> FsResult<OsString> {
    let file = File::open(archive).map_err(|e| FsError::io(&e, archive))?;
    let mut zr = zip::ZipArchive::new(file)
        .map_err(|e| FsError::new("io", format!("zip を読み込めませんでした: {e}")))?;
    let len = zr.len();
    // The bytes of each name, and how the library reads them
    let mut listed = Vec::with_capacity(len);
    for i in 0..len {
        let e = zr
            .by_index_raw(i)
            .map_err(|e| FsError::new("io", format!("zip を読み込めませんでした: {e}")))?;
        let fallback = e
            .name()
            .map_err(|e| FsError::new("io", format!("zip の項目名を読み込めませんでした: {e}")))?
            .into_owned();
        listed.push((e.name_raw().to_vec(), fallback));
    }
    let names = zip_names(listed.iter().map(|(raw, fallback)| (raw.as_slice(), fallback.as_str())));
    let mut parsed = Vec::with_capacity(len);
    for (i, name) in names.iter().enumerate() {
        if let Some(rel) = clean_archive_rel(name)? {
            // A folder ends with a separator. The name as read tells that: in Shift_JIS, the second byte of characters
            // such as 表, 能 and ソ is that of `\`, so the bytes of a file name can end in it
            parsed.push((i, rel, name.ends_with(['/', '\\'])));
        }
    }
    let rels: Vec<(PathBuf, bool)> = parsed.iter().map(|(_, r, d)| (r.clone(), *d)).collect();
    let (name, plan) = stage(plan_extract(&rels, &stem.to_string_lossy(), parent), stem, staging);

    let total = parsed.len().max(1);
    on_progress(ArchiveProgress { done: 0, total });
    for (step, (idx, rel, is_dir)) in parsed.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(aborted());
        }
        let Some(target) = map_entry_dest(rel, &plan) else {
            on_progress(ArchiveProgress {
                done: step + 1,
                total,
            });
            continue;
        };
        if *is_dir {
            fs::create_dir_all(&target).map_err(|e| FsError::io(&e, &target))?;
        } else {
            if let Some(p) = target.parent() {
                fs::create_dir_all(p).map_err(|e| FsError::io(&e, p))?;
            }
            let entry = zr
                .by_index(*idx)
                .map_err(|e| FsError::new("io", format!("zip の項目を読み込めませんでした: {e}")))?;
            let mut out = create_new(&target).map_err(|e| FsError::io(&e, &target))?;
            io::copy(&mut Cancellable { inner: entry, cancel }, &mut out)
                .map_err(|e| if cancel.load(Ordering::Relaxed) { aborted() } else { FsError::io(&e, &target) })?;
        }
        on_progress(ArchiveProgress {
            done: step + 1,
            total,
        });
    }
    Ok(name)
}

/// The names of a zip's items. Those of an old zip have no UTF-8 flag: they are read as Japanese when they can be
/// (one encoding for the whole archive, so that short names have the others to go by), otherwise as the format says
/// (CP437, which `fallback` is)
fn zip_names<'a>(listed: impl Iterator<Item = (&'a [u8], &'a str)> + Clone) -> Vec<String> {
    let unflagged: Vec<&[u8]> = listed.clone().map(|(raw, _)| raw).filter(|raw| std::str::from_utf8(raw).is_err()).collect();
    let whole = name::japanese(&unflagged.join(&b'/')).map(|(_, encoding)| encoding);
    listed
        .map(|(raw, fallback)| {
            if std::str::from_utf8(raw).is_ok() {
                return fallback.to_owned();
            }
            whole
                .and_then(|e| e.decode_without_bom_handling_and_without_replacement(raw).map(std::borrow::Cow::into_owned))
                .or_else(|| name::japanese(raw).map(|(text, _)| text))
                .unwrap_or_else(|| fallback.to_owned())
        })
        .collect()
}

/// Creates a file of the extraction. Two items can come to the same name (read anew, or names that differ only in case
/// on a disk that does not tell them apart): the later one gets another name instead of replacing the first
fn create_new(target: &Path) -> io::Result<File> {
    let new = |p: &Path| fs::OpenOptions::new().write(true).create_new(true).open(p);
    match new(target) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            let name = target.file_name().and_then(OsStr::to_str).unwrap_or("file");
            let free = name::free_name(name, false, |c| target.with_file_name(c).symlink_metadata().is_ok());
            new(&target.with_file_name(free))
        }
        done => done,
    }
}

/// 計画の解凍先を一時のフォルダへ差し替えて、最後に付ける名前と分ける
fn stage(plan: ExtractPlan, stem: &OsStr, staging: &Path) -> (OsString, ExtractPlan) {
    let name = plan.strip_top.as_ref().map_or_else(|| stem.to_os_string(), OsString::from);
    (name, ExtractPlan { dest_dir: staging.to_owned(), ..plan })
}

fn extract_7z(
    archive: &Path,
    stem: &OsStr,
    parent: &Path,
    staging: &Path,
    cancel: &AtomicBool,
    on_progress: &mut impl FnMut(ArchiveProgress),
) -> FsResult<OsString> {
    let file = File::open(archive).map_err(|e| FsError::io(&e, archive))?;
    let mut reader = sevenz_rust2::ArchiveReader::new(file, sevenz_rust2::Password::empty())
        .map_err(|e| FsError::new("io", format!("7z を読み込めませんでした: {e}")))?;
    let mut parsed = Vec::new();
    for e in &reader.archive().files {
        if let Some(rel) = clean_archive_rel(e.name())? {
            parsed.push((rel, e.is_directory()));
        }
    }
    let (name, plan) = stage(plan_extract(&parsed, &stem.to_string_lossy(), parent), stem, staging);

    let total = reader.archive().files.len().max(1);
    on_progress(ArchiveProgress { done: 0, total });
    let mut done = 0usize;
    let mut err_seen: Option<FsError> = None;
    let res = reader.for_each_entries(|entry, data| {
        if cancel.load(Ordering::Relaxed) {
            err_seen = Some(aborted());
            return Ok(false);
        }
        done += 1;
        let rel = match clean_archive_rel(entry.name()) {
            Ok(Some(r)) => r,
            Ok(None) => {
                on_progress(ArchiveProgress { done, total });
                return Ok(true);
            }
            Err(e) => {
                err_seen = Some(e);
                return Ok(false);
            }
        };
        let Some(target) = map_entry_dest(&rel, &plan) else {
            on_progress(ArchiveProgress { done, total });
            return Ok(true);
        };
        if entry.is_directory() {
            if let Err(e) = fs::create_dir_all(&target) {
                err_seen = Some(FsError::io(&e, &target));
                return Ok(false);
            }
        } else {
            if let Some(p) = target.parent() {
                if let Err(e) = fs::create_dir_all(p) {
                    err_seen = Some(FsError::io(&e, p));
                    return Ok(false);
                }
            }
            let mut out = match create_new(&target) {
                Ok(f) => f,
                Err(e) => {
                    err_seen = Some(FsError::io(&e, &target));
                    return Ok(false);
                }
            };
            if let Err(e) = io::copy(&mut Cancellable { inner: data, cancel }, &mut out) {
                err_seen = Some(if cancel.load(Ordering::Relaxed) { aborted() } else { FsError::io(&e, &target) });
                return Ok(false);
            }
        }
        on_progress(ArchiveProgress { done, total });
        Ok(true)
    });
    if let Some(e) = err_seen {
        return Err(e);
    }
    res.map_err(|e| FsError::new("io", format!("7z を解凍できませんでした: {e}")))?;
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn smart_extract_unwraps_single_top_dir_and_wraps_multiple_items() {
        let tmp = tempdir().unwrap();
        // 単一トップディレクトリ a/ -> ~/a/（二重の ~/a/a/ にしない）
        let p1 = plan_extract(
            &[
                (PathBuf::from("a/one.txt"), false),
                (PathBuf::from("a/sub/two.txt"), false),
            ],
            "a",
            tmp.path(),
        );
        assert_eq!(p1.dest_dir, tmp.path().join("a"));
        assert_eq!(p1.strip_top.as_deref(), Some("a"));

        // ルート直下に複数ファイル -> ~/a/ の中に展開
        let p2 = plan_extract(
            &[
                (PathBuf::from("one.txt"), false),
                (PathBuf::from("two.txt"), false),
            ],
            "a",
            tmp.path(),
        );
        assert_eq!(p2.dest_dir, tmp.path().join("a"));
        assert_eq!(p2.strip_top, None);

        // ルート直下に単一ファイル -> ~/a/ の中に展開
        let p3 = plan_extract(&[(PathBuf::from("one.txt"), false)], "a", tmp.path());
        assert_eq!(p3.dest_dir, tmp.path().join("a"));
        assert_eq!(p3.strip_top, None);
    }

    /// A zip whose names are these bytes, without the UTF-8 flag (as old tools write them). Each holds its own number
    fn old_zip(path: &Path, names: &[&[u8]]) {
        // The library writes text only: write ASCII names of the same length, then put the bytes in their place
        let placeholders: Vec<String> = names.iter().enumerate().map(|(i, n)| format!("{i:0>width$}", width = n.len())).collect();
        let mut writer = zip::ZipWriter::new(File::create(path).unwrap());
        for (i, p) in placeholders.iter().enumerate() {
            writer.start_file(p.as_str(), SimpleFileOptions::default()).unwrap();
            writer.write_all(i.to_string().as_bytes()).unwrap();
        }
        writer.finish().unwrap();
        let mut data = fs::read(path).unwrap();
        for (name, p) in names.iter().zip(&placeholders) {
            while let Some(at) = data.windows(p.len()).position(|w| w == p.as_bytes()) {
                data[at..at + name.len()].copy_from_slice(name);
            }
        }
        fs::write(path, data).unwrap();
    }

    /// The paths of the files below `dir`, with their contents, in order
    fn files_below(dir: &Path) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let mut todo = vec![dir.to_owned()];
        while let Some(d) = todo.pop() {
            for e in fs::read_dir(d).unwrap() {
                let path = e.unwrap().path();
                if path.is_dir() {
                    todo.push(path);
                } else {
                    let rel = path.strip_prefix(dir).unwrap().components().map(|c| c.as_os_str().to_str().expect("UTF-8").to_owned()).collect::<Vec<_>>().join("/");
                    out.push((rel, fs::read_to_string(&path).unwrap()));
                }
            }
        }
        out.sort();
        out
    }

    #[test]
    fn the_japanese_names_of_an_old_zip_are_written_in_utf8() {
        let tmp = tempdir().unwrap();
        let zip_path = tmp.path().join("old.zip");
        // 「表」(95 5C: its second byte is `\`), 「テスト.txt」, 「ﶾ﷞.txt」 in half-width kana
        old_zip(&zip_path, &[b"\x95\x5c/\x83e\x83X\x83g.txt", b"\x95\x5c/a.txt", b"\x95\x5c/\xd2\xd3.txt"]);
        let out = extract(&zip_path, None, &AtomicBool::new(false), |_| {}).unwrap();
        assert_eq!(out.name, "表");
        let want = [("a.txt", "1"), ("テスト.txt", "0"), ("ﾒﾓ.txt", "2")].map(|(n, c)| (n.to_string(), c.to_string()));
        assert_eq!(files_below(&tmp.path().join("表")), want);
    }

    #[test]
    fn a_name_that_ends_in_the_byte_of_a_backslash_is_a_file() {
        let tmp = tempdir().unwrap();
        let zip_path = tmp.path().join("list.zip");
        // 「一覧表」「性能」「ソ」 in Shift_JIS (each ends in 5C), the folder 「表」, and 「能」 in it
        old_zip(&zip_path, &[b"\x88\xea\x97\x97\x95\x5c", b"\x90\xab\x94\x5c", b"\x83\x5c", b"\x95\x5c/", b"\x95\x5c/\x94\x5c"]);
        extract(&zip_path, None, &AtomicBool::new(false), |_| {}).unwrap();
        let want = [("ソ", "2"), ("一覧表", "0"), ("性能", "1"), ("表/能", "4")].map(|(n, c)| (n.to_string(), c.to_string()));
        assert_eq!(files_below(&tmp.path().join("list")), want);
    }

    #[test]
    fn names_that_are_not_japanese_are_read_as_the_zip_format_says() {
        let tmp = tempdir().unwrap();
        let zip_path = tmp.path().join("west.zip");
        // é in CP437
        old_zip(&zip_path, &[b"caf\x82.txt", b"b.txt"]);
        extract(&zip_path, None, &AtomicBool::new(false), |_| {}).unwrap();
        let names: Vec<String> = files_below(&tmp.path().join("west")).into_iter().map(|(n, _)| n).collect();
        assert_eq!(names, ["b.txt", "café.txt"]);
    }

    #[test]
    fn two_items_that_come_to_one_name_are_both_extracted() {
        let tmp = tempdir().unwrap();
        let zip_path = tmp.path().join("two.zip");
        // 「テスト」 in UTF-8 and in Shift_JIS
        old_zip(&zip_path, &["テスト.txt".as_bytes(), b"\x83e\x83X\x83g.txt"]);
        extract(&zip_path, None, &AtomicBool::new(false), |_| {}).unwrap();
        let want = [("テスト copy.txt", "1"), ("テスト.txt", "0")].map(|(n, c)| (n.to_string(), c.to_string()));
        assert_eq!(files_below(&tmp.path().join("two")), want);
    }

    #[cfg(unix)]
    #[test]
    fn names_that_are_not_utf8_are_compressed_as_they_read() {
        use std::os::unix::ffi::OsStrExt;
        let tmp = tempdir().unwrap();
        // 「テスト」 in Shift_JIS
        let sjis = OsStr::from_bytes(b"\x83e\x83X\x83g");
        let dir = tmp.path().join(sjis);
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(sjis), "sjis").unwrap();
        fs::write(dir.join("テスト"), "utf8").unwrap();
        for fmt in [ArchiveFormat::Zip, ArchiveFormat::SevenZ] {
            let arch = tmp.path().join(format!("a.{}", fmt.ext()));
            compress(std::slice::from_ref(&dir), &arch, fmt, &AtomicBool::new(false), |_| {}).unwrap();
            let out = tmp.path().join(format!("out-{}", fmt.ext()));
            fs::create_dir(&out).unwrap();
            assert_eq!(extract(&arch, Some(&out), &AtomicBool::new(false), |_| {}).unwrap().name, "テスト");
            let want = [("テスト", "utf8"), ("テスト copy", "sjis")].map(|(n, c)| (n.to_string(), c.to_string()));
            assert_eq!(files_below(&out.join("テスト")), want);
        }
        // The folder for an archive whose own name is not UTF-8 is named in UTF-8, beside a folder that reads alike
        let arch = tmp.path().join(OsStr::from_bytes(b"\x83e\x83X\x83g.zip"));
        old_zip(&arch, &[b"a.txt", b"b.txt"]);
        let out = tmp.path().join("beside");
        fs::create_dir(&out).unwrap();
        fs::create_dir(out.join(sjis)).unwrap();
        assert_eq!(extract(&arch, Some(&out), &AtomicBool::new(false), |_| {}).unwrap().name, "テスト (2)");
    }

    #[test]
    fn rejects_zip_slip_paths() {
        assert_eq!(clean_archive_rel("../etc/passwd").unwrap_err().code, "invalid");
        assert_eq!(clean_archive_rel("a/../../b").unwrap_err().code, "invalid");
    }

    /// `C:` in the middle of a name is a drive on Windows: pushed onto the folders before it, it would replace them
    #[test]
    fn a_drive_letter_in_the_middle_of_a_name_never_leads_outside() {
        let tmp = tempdir().unwrap();
        // On Windows, `X:name` is below the current folder of drive X: with the drive of this process's current folder,
        // a file written outside shows up there
        let cwd = std::env::current_dir().unwrap();
        let drive = cwd.to_str().filter(|p| p.get(1..2) == Some(":")).map_or("C:", |p| &p[..2]).to_string();
        let name = format!("fixplor-outside-{}", std::process::id());
        let zip_path = tmp.path().join("z.zip");
        old_zip(&zip_path, &[format!("a/{drive}/{name}").as_bytes()]);
        let got = extract(&zip_path, None, &AtomicBool::new(false), |_| {});
        let outside = cwd.join(&name);
        let escaped = outside.exists();
        let _ = fs::remove_file(&outside);
        assert!(!escaped, "written outside the destination: {}", outside.display());
        if cfg!(windows) {
            assert_eq!(got.unwrap_err().code, "invalid");
            assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1, "only the archive is left");
        } else {
            // An ordinary folder name elsewhere
            got.unwrap();
            assert_eq!(files_below(&tmp.path().join("a")), [(format!("{drive}/{name}"), "0".to_string())]);
        }
    }

    #[test]
    fn compress_and_smart_extract_zip_and_7z_roundtrip() {
        let tmp = tempdir().unwrap();
        let src_dir = tmp.path().join("pkg");
        fs::create_dir_all(src_dir.join("sub")).unwrap();
        fs::write(src_dir.join("hello.txt"), "hello world").unwrap();
        fs::write(src_dir.join("sub/nested.txt"), "nested").unwrap();
        let extra = tmp.path().join("root.txt");
        fs::write(&extra, "root").unwrap();

        for (fmt, name) in [
            (ArchiveFormat::Zip, "bundle.zip"),
            (ArchiveFormat::SevenZ, "bundle.7z"),
        ] {
            let arch = tmp.path().join(name);
            let mut last = ArchiveProgress { done: 0, total: 0 };
            compress(
                &[src_dir.clone(), extra.clone()],
                &arch,
                fmt,
                &AtomicBool::new(false),
                |p| last = p,
            )
            .unwrap();
            assert!(arch.is_file());
            assert_eq!(last.done, last.total);

            let out_parent = tmp.path().join(format!("out-{}", fmt.ext()));
            fs::create_dir_all(&out_parent).unwrap();
            let extracted =
                extract(&arch, Some(&out_parent), &AtomicBool::new(false), |_| {}).unwrap();
            assert_eq!(extracted.name, "bundle");
            assert_eq!(
                fs::read_to_string(out_parent.join("bundle/root.txt")).unwrap(),
                "root"
            );
            assert_eq!(
                fs::read_to_string(out_parent.join("bundle/pkg/sub/nested.txt")).unwrap(),
                "nested"
            );
        }
    }

    #[test]
    fn interrupted_extract_leaves_nothing() {
        let tmp = tempdir().unwrap();
        let folder = tmp.path().join("a");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("one.txt"), "one").unwrap();
        fs::write(folder.join("two.txt"), "two").unwrap();
        for fmt in [ArchiveFormat::Zip, ArchiveFormat::SevenZ] {
            let arch = tmp.path().join(format!("b.{}", fmt.ext()));
            compress(std::slice::from_ref(&folder), &arch, fmt, &AtomicBool::new(false), |_| {}).unwrap();
            let out = tmp.path().join(format!("out-{}", fmt.ext()));
            fs::create_dir(&out).unwrap();
            let cancel = AtomicBool::new(false);
            // 最初の項目の後に中止する
            let err = extract(&arch, Some(&out), &cancel, |p| cancel.store(p.done > 0, Ordering::Relaxed)).unwrap_err();
            assert_eq!(err.code, "aborted");
            assert_eq!(fs::read_dir(&out).unwrap().count(), 0, "途中のフォルダを残さない");
            // 同じ名前があれば別の名前へ、一時の名前は残らない
            fs::create_dir(out.join("a")).unwrap();
            assert_eq!(extract(&arch, Some(&out), &AtomicBool::new(false), |_| {}).unwrap().name, "a (2)");
            assert_eq!(fs::read_dir(&out).unwrap().count(), 2);
        }
    }

    #[test]
    fn smart_extract_does_not_double_nest_single_folder_archive() {
        let tmp = tempdir().unwrap();
        let folder = tmp.path().join("a");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("item.txt"), "ok").unwrap();
        let zip_path = tmp.path().join("a.zip");
        compress(
            std::slice::from_ref(&folder),
            &zip_path,
            ArchiveFormat::Zip,
            &AtomicBool::new(false),
            |_| {},
        )
        .unwrap();
        // 元のフォルダを消してから解凍すると、~/a/item.txt に揃う（~/a/a/item.txt にならない）
        fs::remove_dir_all(&folder).unwrap();
        let extracted = extract(&zip_path, None, &AtomicBool::new(false), |_| {}).unwrap();
        assert_eq!(extracted.name, "a");
        assert_eq!(fs::read_to_string(tmp.path().join("a/item.txt")).unwrap(), "ok");
        assert!(!tmp.path().join("a/a").exists());
    }
}
