//! zip / 7z の圧縮とスマート解凍（純 Rust。Windows・Linux・Android 共通）。
//!
//! スマート解凍の仕様:
//! - アーカイブ内の先頭階層が 1 つのフォルダだけ（例: `a/foo.txt`, `a/bar.txt`）なら、
//!   二重フォルダ（`~/a/a/`）にせず `~/a/` 内にアイテムを揃える（`~/a` が既にあれば `~/a (2)/`）。
//! - 先頭階層に複数の項目がある、またはファイル 1 つだけなら、書庫名から拡張子を除いたフォルダ（`~/a/`）を作ってその中に展開する（親フォルダを散らかさない）。
//! - `..` や絶対パスを含む不正なエントリは展開しない（Zip Slip 対策）。
//!
//! 圧縮も解凍も一時の名前（`.part`）へ書き、完了してから最後の名前へ付け替える。中止・失敗のときは一時のものを削除する。

use super::entry::{entry_of, Entry};
use super::error::{FsError, FsResult};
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
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_start_matches('/');
    if trimmed.is_empty() {
        return Ok(None);
    }
    let mut out = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => out.push(seg),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(FsError::new(
                    "invalid",
                    format!("安全でないパスを含む書庫は解凍できません: {raw}"),
                ));
            }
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
    let first = parent.join(base);
    if !first.exists() {
        return first;
    }
    for n in 2..10_000 {
        let cand = with(&format!(" ({n})"));
        if !cand.exists() {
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

fn collect_sources(sources: &[PathBuf]) -> FsResult<Vec<(PathBuf, PathBuf, bool)>> {
    let mut items = Vec::new();
    for src in sources {
        let meta = fs::symlink_metadata(src).map_err(|e| FsError::io(&e, src))?;
        let name = src
            .file_name()
            .ok_or_else(|| FsError::new("invalid", "ルートは圧縮できません"))?;
        let base_rel = PathBuf::from(name);
        if meta.is_dir() {
            items.push((src.clone(), base_rel.clone(), true));
            collect_dir_rec(src, &base_rel, &mut items)?;
        } else if meta.is_file() {
            items.push((src.clone(), base_rel, false));
        } else {
            return Err(FsError::new(
                "unsupported",
                format!("この種類の項目は圧縮できません: {}", src.display()),
            ));
        }
    }
    Ok(items)
}

fn collect_dir_rec(
    dir: &Path,
    rel: &Path,
    out: &mut Vec<(PathBuf, PathBuf, bool)>,
) -> FsResult<()> {
    let rd = fs::read_dir(dir).map_err(|e| FsError::io(&e, dir))?;
    for entry in rd {
        let entry = entry.map_err(|e| FsError::io(&e, dir))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| FsError::io(&e, &path))?;
        let child_rel = rel.join(entry.file_name());
        if meta.is_dir() {
            out.push((path.clone(), child_rel.clone(), true));
            collect_dir_rec(&path, &child_rel, out)?;
        } else if meta.is_file() {
            out.push((path, child_rel, false));
        }
    }
    Ok(())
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

/// The name inside the archive. An archive holds text names, so a name that is not UTF-8 is refused rather than
/// changed (7z cannot hold the bytes at all)
fn slash_string(p: &Path) -> FsResult<String> {
    let parts = p
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_str()),
            _ => None,
        })
        .collect::<Option<Vec<_>>>();
    parts.map(|parts| parts.join("/")).ok_or_else(|| FsError::new("bad_name", "この名前のファイルは圧縮できません"))
}

fn compress_zip(
    items: &[(PathBuf, PathBuf, bool)],
    tmp: &Path,
    cancel: &AtomicBool,
    on_progress: &mut impl FnMut(ArchiveProgress),
) -> FsResult<()> {
    let file = File::create(tmp).map_err(|e| FsError::io(&e, tmp))?;
    let mut writer = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let total = items.len().max(1);
    let mut buf = vec![0u8; 64 * 1024];
    for (idx, (src, rel, is_dir)) in items.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(FsError::new("aborted", "中止しました"));
        }
        let name = slash_string(rel)?;
        if *is_dir {
            writer
                .add_directory(format!("{name}/"), opts)
                .map_err(|e| FsError::new("io", format!("zip に書けませんでした: {e}")))?;
        } else {
            writer
                .start_file(&name, opts)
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
    items: &[(PathBuf, PathBuf, bool)],
    tmp: &Path,
    cancel: &AtomicBool,
    on_progress: &mut impl FnMut(ArchiveProgress),
) -> FsResult<()> {
    let mut writer = sevenz_rust2::ArchiveWriter::create(tmp)
        .map_err(|e| FsError::new("io", format!("7z を作れませんでした: {e}")))?;
    let total = items.len().max(1);
    for (idx, (src, rel, is_dir)) in items.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(FsError::new("aborted", "中止しました"));
        }
        let name = slash_string(rel)?;
        let entry = sevenz_rust2::ArchiveEntry::from_path(src, name);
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
    let stem = archive.file_stem().unwrap_or(OsStr::new("extracted"));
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
        .map_err(|e| FsError::new("io", format!("zip を読めませんでした: {e}")))?;
    let len = zr.len();
    let mut parsed = Vec::with_capacity(len);
    for i in 0..len {
        let e = zr
            .by_index_raw(i)
            .map_err(|e| FsError::new("io", format!("zip を読めませんでした: {e}")))?;
        let raw_name = e
            .name()
            .map_err(|e| FsError::new("io", format!("zip の項目名を読めませんでした: {e}")))?;
        if let Some(rel) = clean_archive_rel(&raw_name)? {
            parsed.push((i, rel, e.is_dir()));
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
                .map_err(|e| FsError::new("io", format!("zip の項目を読めませんでした: {e}")))?;
            let mut out = File::create(&target).map_err(|e| FsError::io(&e, &target))?;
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
        .map_err(|e| FsError::new("io", format!("7z を読めませんでした: {e}")))?;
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
            let mut out = match File::create(&target) {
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

    #[test]
    fn rejects_zip_slip_paths() {
        assert_eq!(clean_archive_rel("../etc/passwd").unwrap_err().code, "invalid");
        assert_eq!(clean_archive_rel("a/../../b").unwrap_err().code, "invalid");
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
