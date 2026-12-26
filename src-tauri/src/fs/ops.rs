use super::entry::{entry_of, Entry};
use super::error::{FsError, FsResult};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

// 書き込みの仕様（どの操作も同じ）:
// - 黙って上書きしない。同名があれば `exists`。`overwrite` が真のときだけ、ファイルをファイルで置き換える
//   （フォルダは置き換えない・混ぜない）。
// - コピーは、宛先のフォルダの中の一時の名前へ書き終えてから、本当の名前へ付け替える
//   （途中で失敗しても、宛先に書きかけを残さない・置き換える前のファイルを壊さない）。
// - ゴミ箱へ入れられないときに、完全に消す方へ切り替えない（`no_trash` で断る。`recycle.rs`）。
// - 別のデバイスへの移動は、コピーして、宛先が元と同じだと確認してから、元を消す。
// - 中止（`cancel`）は、途中のものを片付けてから `aborted`。元は、そのまま残る。

/// 新しいフォルダを作る。親が無ければ `parent_missing`、同名があれば `exists`
pub fn mkdir(path: &Path) -> FsResult<Entry> {
    require_parent(path)?;
    fs::create_dir(path).map_err(|e| FsError::io(&e, path))?;
    entry_of(path)
}

#[cfg(test)]
static NEVER: AtomicBool = AtomicBool::new(false);

fn aborted() -> FsError {
    FsError::new("aborted", "中止しました")
}

#[cfg(test)]
pub fn rename(from: &Path, to: &Path, overwrite: bool) -> FsResult<Entry> {
    rename_until(from, to, overwrite, &NEVER)
}

#[cfg(test)]
pub fn copy(from: &Path, to: &Path, overwrite: bool) -> FsResult<Entry> {
    copy_until(from, to, overwrite, &NEVER)
}

/// 移動・名前の変更。元を消せずに両方に残ったときは `partial`
pub fn rename_until(from: &Path, to: &Path, overwrite: bool, cancel: &AtomicBool) -> FsResult<Entry> {
    if cancel.load(Ordering::Relaxed) {
        return Err(aborted());
    }
    check_target(from, to, overwrite)?;
    match publish(from, to, overwrite) {
        Ok(()) => {}
        // 別のデバイス（別のドライブ・USB など）へは付け替えられない。コピーしてから元を消す
        Err(e) if e.kind() == io::ErrorKind::CrossesDevices => move_by_copy(from, to, overwrite, cancel)?,
        Err(e) => return Err(FsError::io(&e, from)),
    }
    entry_of(to)
}

/// Enforcement belongs to the rename itself, not the earlier existence check.
pub(crate) fn publish(from: &Path, to: &Path, overwrite: bool) -> io::Result<()> {
    if overwrite {
        return fs::rename(from, to);
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        use rustix::fs::{renameat_with, RenameFlags, CWD};
        match renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE) {
            Ok(()) => Ok(()),
            Err(code) => rename_fallback(from, to, code),
        }
    }
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};
        // Neither REPLACE_EXISTING nor COPY_ALLOWED.
        unsafe { MoveFileExW(&HSTRING::from(from.as_os_str()), &HSTRING::from(to.as_os_str()), MOVE_FILE_FLAGS(0)) }
            .map_err(|e| io::Error::from_raw_os_error(e.code().0 & 0xffff))
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
    {
        Err(io::ErrorKind::Unsupported.into())
    }
}

/// Falls back to an existence check + rename on filesystems where `RENAME_NOREPLACE` is unsupported (e.g. sshfs / FUSE).
#[cfg(any(target_os = "linux", target_os = "android"))]
pub(crate) fn rename_fallback(from: &Path, to: &Path, code: rustix::io::Errno) -> io::Result<()> {
    use rustix::io::Errno;
    if !matches!(code, Errno::INVAL | Errno::NOSYS | Errno::OPNOTSUPP) {
        return Err(code.into());
    }
    match fs::symlink_metadata(to) {
        Ok(_) => Err(io::Error::from(io::ErrorKind::AlreadyExists)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => fs::rename(from, to),
        Err(e) => Err(e),
    }
}

fn reject_reparse(meta: &fs::Metadata) -> FsResult<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(FsError::new("unsupported", "再解析ポイントはたどれません"));
        }
    }
    let _ = meta;
    Ok(())
}

type Manifest = std::collections::BTreeMap<PathBuf, (u64, std::time::SystemTime)>;

fn record(path: &Path, files: &mut Manifest) -> FsResult<()> {
    let m = fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?;
    reject_reparse(&m)?;
    if m.is_symlink() {
        return Err(FsError::new("unsupported", "リンクを含むため元を残しました"));
    }
    files.insert(path.to_owned(), (m.len(), m.modified().map_err(|e| FsError::io(&e, path))?));
    if m.is_dir() {
        for child in fs::read_dir(path).map_err(|e| FsError::io(&e, path))? {
            record(&child.map_err(|e| FsError::io(&e, path))?.path(), files)?;
        }
    }
    Ok(())
}

/// Moves to another device: copies, compares, and only then removes the source
pub(super) fn move_by_copy(from: &Path, to: &Path, overwrite: bool, cancel: &AtomicBool) -> FsResult<()> {
    check_target(from, to, overwrite)?;
    if cancel.load(Ordering::Relaxed) { return Err(aborted()); }
    check_parents(from)?;
    check_parents(to)?;
    let mut before = Manifest::new();
    record(from, &mut before)?;
    // Probe an existing target through the source parent. EXDEV does not rule out two mounts of one directory.
    if overwrite && to.try_exists().map_err(|e| FsError::io(&e, to))? && from.parent() != to.parent() {
        let probe = temp_sibling(to)?;
        drop(fs::File::create_new(&probe).map_err(|e| FsError::io(&e, &probe))?);
        let seen = from.with_file_name(probe.file_name().unwrap()).try_exists();
        fs::remove_file(&probe).map_err(|e| FsError::io(&e, &probe))?;
        if seen.map_err(|e| FsError::io(&e, from))? { return Err(FsError::new("same_path", "同じフォルダを指しています")); }
    }
    let mut run = CopyRun { cancel, original: Some(&before), digests: Some(Default::default()) };
    let tmp = temp_sibling(to)?;
    let mut created = Vec::new();
    let ready = (|| {
        copy_any(from, &tmp, &mut run, &mut created)?;
        let mut check = Manifest::new();
        if !same_shape(from, &tmp, &run)? { return Err(FsError::new("io", "元と宛先の内容が一致しません")); }
        record(from, &mut check)?;
        if before != check { return Err(FsError::new("io", "移動中に元が変更されました")); }
        run.check()?;
        publish(&tmp, to, overwrite).map_err(|e| FsError::io(&e, to))
    })();
    if let Err(e) = ready {
        for path in created.iter().rev() { discard_temp(path); }
        return Err(e);
    }
    let mut after = Manifest::new();
    if record(from, &mut after).is_err() || before != after || cancel.load(Ordering::Relaxed) {
        return Err(FsError::new(
            "partial",
            if overwrite {
                "宛先の置き換えは済みましたが、移動中に変更または中止があったため、元が残っています"
            } else {
                "移動中に変更または中止があったため、元を残しました"
            },
        ));
    }
    #[cfg(windows)]
    for path in before.keys() {
        let rel = path.strip_prefix(from).unwrap();
        let dst = if rel.as_os_str().is_empty() { to.to_owned() } else { to.join(rel) };
        super::streams::verify(path, &dst)?;
    }
    // Never recursively remove new children that arrived after the last scan.
    for path in before.keys().rev() {
        check_parents(path)?;
        let meta = fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?;
        reject_reparse(&meta)?;
        let result = if meta.is_dir() { remove_empty_dir(path, &meta) } else { fs::remove_file(path) };
        result.map_err(|e| {
            FsError::new(
                "partial",
                if overwrite {
                    format!("宛先の置き換えは済みましたが、元が残っています（削除できませんでした）: {e}")
                } else {
                    format!("コピーは終わりましたが、元を削除できませんでした: {e}")
                },
            )
        })?;
    }
    Ok(())
}

/// Compare every file as well as names and kinds.
fn same_shape(a: &Path, b: &Path, run: &CopyRun) -> FsResult<bool> {
    run.check()?;
    let ma = fs::symlink_metadata(a).map_err(|e| FsError::io(&e, a))?;
    let mb = fs::symlink_metadata(b).map_err(|e| FsError::io(&e, b))?;
    reject_reparse(&ma)?;
    reject_reparse(&mb)?;
    if ma.is_dir() != mb.is_dir() || ma.is_symlink() || mb.is_symlink() {
        return Ok(false);
    }
    #[cfg(windows)]
    super::streams::verify(a, b)?;
    if !ma.is_dir() {
        use io::Read;
        if ma.len() != mb.len() || !ma.is_file() || !mb.is_file() {
            return Ok(false);
        }
        let mut file = fs::File::open(b).map_err(|e| FsError::io(&e, b))?;
        let mut buf = vec![0; 256 * 1024];
        let mut hash = Sha256::new();
        loop {
            run.check()?;
            let n = file.read(&mut buf).map_err(|e| FsError::io(&e, b))?;
            if n == 0 { break; }
            hash.update(&buf[..n]);
        }
        let actual: [u8; 32] = hash.finalize().into();
        return Ok(run.digests.as_ref().and_then(|d| d.get(a)) == Some(&actual));
    }
    let names = |dir: &Path| -> FsResult<std::collections::BTreeSet<std::ffi::OsString>> {
        fs::read_dir(dir).map_err(|e| FsError::io(&e, dir))?.map(|i| i.map(|i| i.file_name()).map_err(|e| FsError::io(&e, dir))).collect()
    };
    let (na, nb) = (names(a)?, names(b)?);
    if na != nb {
        return Ok(false);
    }
    for name in na {
        if !same_shape(&a.join(&name), &b.join(&name), run)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// コピー（フォルダは中身ごと。シンボリックリンクは辿らず、リンクのまま写す）
pub fn copy_until(from: &Path, to: &Path, overwrite: bool, cancel: &AtomicBool) -> FsResult<Entry> {
    if cancel.load(Ordering::Relaxed) {
        return Err(aborted());
    }
    check_target(from, to, overwrite)?;
    copy_into_place(from, to, overwrite, &mut CopyRun { cancel, original: None, digests: None })?;
    entry_of(to)
}

/// ゴミ箱へ入れる（OS のゴミ箱）。戻すときの印（OS のゴミ箱の項目の id）を返す。見つけられないとき・戻せない OS は None
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn trash(path: &Path) -> FsResult<Option<String>> {
    Ok(trash_many(&[path.to_path_buf()])?.into_iter().next().unwrap_or(None))
}

/// 複数の項目をまとめてゴミ箱へ入れる（Windows の IFileOperation・Linux とも 1 回で済む）。
/// 戻すときの印は、ゴミ箱の一覧を 1 回だけ読んで各項目と照合する。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn trash_many(paths: &[PathBuf]) -> FsResult<Vec<Option<String>>> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    for path in paths {
        fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?;
        check_parents(path)?;
        super::recycle::check(path)?;
    }
    #[cfg(any(windows, target_os = "linux"))]
    let before = trash::os_limited::list().ok().map(|items| items.into_iter().map(|i| i.id).collect());
    trash::delete_all(paths).map_err(|e| trash_failure(paths, &e))?;
    #[cfg(any(windows, target_os = "linux"))]
    if let Some(ids) = before {
        return Ok(os_trash_ids(paths, &ids));
    }
    Ok(vec![None; paths.len()])
}

/// `no_trash` when the place turned out to have no trash and everything is still there. Otherwise `io`
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn trash_failure(paths: &[PathBuf], e: &trash::Error) -> FsError {
    let text = e.to_string();
    let untouched = paths.iter().all(|p| fs::symlink_metadata(p).is_ok());
    // Windows: the library names the Recycle Bin when the shell refused to recycle. Linux: it only fails when no trash folder can be used
    if untouched && (cfg!(target_os = "linux") || (cfg!(windows) && text.contains("Recycle Bin"))) {
        return super::recycle::no_trash(&paths[0], &text);
    }
    FsError::new("io", format!("ゴミ箱へ入れられませんでした: {}: {text}", paths[0].display()))
}

/// Windows の `\\?\`・`\\?\UNC\` 接頭辞を外し、比較用の文字にそろえる
#[cfg(any(target_os = "windows", target_os = "linux", test))]
pub(crate) fn normalize_trash_key(path: &Path, case_insensitive: bool) -> String {
    let raw = path.to_string_lossy();
    let stripped = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    };
    let trimmed = if stripped.len() > 1 {
        stripped.trim_end_matches(['/', '\\']).to_string()
    } else {
        stripped
    };
    if case_insensitive {
        trimmed.to_lowercase()
    } else {
        trimmed
    }
}

/// Only an unambiguous new id can identify the just-trashed item.
#[cfg(any(target_os = "windows", target_os = "linux"))]
fn os_trash_ids(paths: &[PathBuf], before: &std::collections::HashSet<std::ffi::OsString>) -> Vec<Option<String>> {
    let Ok(items) = trash::os_limited::list() else {
        return vec![None; paths.len()];
    };
    let items = items.into_iter().filter(|i| !before.contains(&i.id));
    let ci = cfg!(windows);
    let mut by_key: std::collections::HashMap<String, std::collections::VecDeque<String>> =
        std::collections::HashMap::new();
    for item in items {
        let key = normalize_trash_key(&item.original_path(), ci);
        by_key
            .entry(key)
            .or_default()
            .push_back(item.id.to_string_lossy().into_owned());
    }
    let mut parent_cache: std::collections::HashMap<&Path, Option<PathBuf>> =
        std::collections::HashMap::new();
    paths
        .iter()
        .map(|path| {
            let mut candidates = Vec::with_capacity(2);
            if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
                let real_parent = parent_cache
                    .entry(parent)
                    .or_insert_with(|| parent.canonicalize().ok());
                if let Some(real_parent) = real_parent {
                    candidates.push(normalize_trash_key(&real_parent.join(name), ci));
                }
            }
            candidates.push(normalize_trash_key(path, ci));
            let mut ids = candidates.into_iter().filter_map(|k| by_key.remove(&k)).flatten();
            let first = ids.next()?;
            ids.next().is_none().then_some(first)
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct BatchEntryResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<Entry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The code of `error` (`FsError.code`)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
}

impl From<FsResult<Entry>> for BatchEntryResult {
    fn from(r: FsResult<Entry>) -> Self {
        match r {
            Ok(e) => Self { entry: Some(e), error: None, code: None },
            Err(e) => Self { entry: None, error: Some(e.message), code: Some(e.code) },
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct BatchUnitResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BatchPathResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

const BATCH_WORKERS: usize = 4;

fn batch_pairs_disjoint(pairs: &[(PathBuf, PathBuf, bool)], is_move: bool) -> bool {
    let mut dsts = std::collections::HashSet::with_capacity(pairs.len());
    for (_, to, _) in pairs {
        if !dsts.insert(to.as_path()) {
            return false;
        }
    }
    if is_move {
        let mut srcs = std::collections::HashSet::with_capacity(pairs.len());
        for (from, _, _) in pairs {
            if !srcs.insert(from.as_path()) || dsts.contains(from.as_path()) {
                return false;
            }
        }
    }
    true
}

fn run_batch<T: Sync, R: Send>(items: &[T], parallel: bool, f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    if !parallel || items.len() <= 1 {
        return items.iter().map(f).collect();
    }
    let workers = items.len().min(BATCH_WORKERS);
    let next = std::sync::atomic::AtomicUsize::new(0);
    let mut slots: Vec<Option<R>> = (0..items.len()).map(|_| None).collect();
    let slots_ref = &std::sync::Mutex::new(&mut slots);
    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| loop {
                let idx = next.fetch_add(1, Ordering::Relaxed);
                if idx >= items.len() {
                    break;
                }
                let res = f(&items[idx]);
                slots_ref.lock().unwrap()[idx] = Some(res);
            });
        }
    });
    slots.into_iter().map(|r| r.expect("all batch slots populated")).collect()
}

/// Items that had not finished when `cancel` was set are reported as `aborted`
pub fn copy_many(pairs: &[(PathBuf, PathBuf, bool)], cancel: &AtomicBool) -> Vec<BatchEntryResult> {
    run_batch(pairs, batch_pairs_disjoint(pairs, false), |(from, to, overwrite)| copy_until(from, to, *overwrite, cancel).into())
}

pub fn move_many(pairs: &[(PathBuf, PathBuf, bool)], cancel: &AtomicBool) -> Vec<BatchEntryResult> {
    run_batch(pairs, batch_pairs_disjoint(pairs, true), |(from, to, overwrite)| rename_until(from, to, *overwrite, cancel).into())
}

pub fn remove_many(paths: &[PathBuf]) -> Vec<BatchUnitResult> {
    let unique: std::collections::HashSet<&Path> = paths.iter().map(PathBuf::as_path).collect();
    run_batch(paths, unique.len() == paths.len(), |path| match remove(path) {
        Ok(()) => BatchUnitResult { error: None },
        Err(e) => BatchUnitResult { error: Some(e.message) },
    })
}

/// Format a collision error when restoring from trash onto an existing name.
pub(crate) fn restore_collision_message(path: &Path) -> String {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    format!("「{name}」は元の場所に同じ名前があるため、戻せません")
}

/// OS のゴミ箱から、元の場所へ戻す。戻したパスを返す。元の場所に同じ名前があれば、戻さない（`exists`）
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub fn os_trash_restore(id: &str) -> FsResult<String> {
    let item = trash::os_limited::list()
        .map_err(|e| FsError::new("io", format!("ゴミ箱を読めませんでした: {e}")))?
        .into_iter()
        .find(|i| i.id.to_string_lossy() == id)
        .ok_or_else(|| FsError::new("not_found", "ゴミ箱に見つかりません（空にしたか、他で戻したようです）"))?;
    let path = item.original_path();
    trash::os_limited::restore_all([item]).map_err(|e| match e {
        trash::Error::RestoreCollision { .. } => FsError::new("exists", restore_collision_message(&path)),
        e => FsError::new("io", format!("ゴミ箱から戻せませんでした: {e}")),
    })?;
    Ok(path.to_string_lossy().into_owned())
}

/// 複数の項目を OS のゴミ箱から一括で戻す（ゴミ箱一覧の読み取りは 1 回だけ）
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub fn os_trash_restore_many(ids: &[String]) -> FsResult<Vec<BatchPathResult>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let list = trash::os_limited::list()
        .map_err(|e| FsError::new("io", format!("ゴミ箱を読めませんでした: {e}")))?;
    let mut by_id: std::collections::HashMap<String, trash::TrashItem> =
        std::collections::HashMap::with_capacity(list.len());
    for item in list {
        by_id.insert(item.id.to_string_lossy().into_owned(), item);
    }
    let mut matched: Vec<Option<trash::TrashItem>> = Vec::with_capacity(ids.len());
    for id in ids {
        matched.push(by_id.remove(id));
    }
    // すべて見つかれば OS の一括復元を 1 回で試す
    if matched.iter().all(Option::is_some) {
        let items: Vec<trash::TrashItem> = matched.iter().filter_map(|x| x.clone()).collect();
        let orig_paths: Vec<String> = items
            .iter()
            .map(|i| i.original_path().to_string_lossy().into_owned())
            .collect();
        if trash::os_limited::restore_all(items).is_ok() {
            return Ok(orig_paths
                .into_iter()
                .map(|p| BatchPathResult { path: Some(p), error: None })
                .collect());
        }
    }
    // 一部欠損または衝突時は 1 件ずつ戻して項目ごとの成否を返す（list の再取得はしない）
    Ok(matched
        .into_iter()
        .map(|opt| {
            let Some(item) = opt else {
                return BatchPathResult {
                    path: None,
                    error: Some("ゴミ箱に見つかりません（空にしたか、他で戻したようです）".into()),
                };
            };
            let path = item.original_path();
            let path_str = path.to_string_lossy().into_owned();
            match trash::os_limited::restore_all([item]) {
                Ok(()) => BatchPathResult { path: Some(path_str), error: None },
                Err(trash::Error::RestoreCollision { .. }) => BatchPathResult {
                    path: None,
                    error: Some(restore_collision_message(&path)),
                },
                Err(e) => BatchPathResult {
                    path: None,
                    error: Some(format!("ゴミ箱から戻せませんでした: {e}")),
                },
            }
        })
        .collect())
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn os_trash_restore(_id: &str) -> FsResult<String> {
    Err(FsError::new("unsupported", "この OS のゴミ箱からは、アプリからは戻せません"))
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn os_trash_restore_many(ids: &[String]) -> FsResult<Vec<BatchPathResult>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    Err(FsError::new("unsupported", "この OS のゴミ箱からは、アプリからは戻せません"))
}

/// Android: アプリの中のゴミ箱（内部ストレージの `.fixplor-trash/`。同じ保存領域の中だけ移す）。画面は trashDir で見せる
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn trash(path: &Path) -> FsResult<Option<String>> {
    super::trash::trash_path(path).map(|t| Some(t.id))
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn trash_many(paths: &[PathBuf]) -> FsResult<Vec<Option<String>>> {
    let mut ids = Vec::with_capacity(paths.len());
    for path in paths {
        ids.push(trash(path)?);
    }
    Ok(ids)
}

/// 完全に削除する（元に戻せない）。Android の保存領域（内部ストレージ・SD）の中だけ。シンボリックリンクは、リンクそのものを消す（辿らない）
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn remove(path: &Path) -> FsResult<()> {
    let root = super::trash::volume_root(path).ok_or_else(|| FsError::new("unsupported", "この場所は、完全に削除できません"))?;
    if root.as_path() == path {
        return Err(FsError::new("invalid", "保存領域のいちばん上は削除できません"));
    }
    let meta = fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?;
    if meta.is_dir() {
        fs::remove_dir_all(path).map_err(|e| FsError::io(&e, path))
    } else {
        fs::remove_file(path).map_err(|e| FsError::io(&e, path))
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn remove(path: &Path) -> FsResult<()> {
    // ドライブのいちばん上（親が無いパス）は消さない。フォルダは中身ごと、シンボリックリンクはリンクそのものを消す（辿らない）
    if path.parent().is_none() {
        return Err(FsError::new("invalid", "ドライブのいちばん上は削除できません"));
    }
    remove_source(path)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Size {
    /// 配下のファイルの合計（バイト）
    pub size: u64,
    pub files: u64,
    /// 配下のフォルダの数（自分は数えない）
    pub dirs: u64,
    /// 読めないフォルダがあって、数え切れていない
    pub partial: bool,
}

/// 大きさを数える。シンボリックリンクは辿らない（リンクそのものの大きさだけ）
pub fn size(path: &Path) -> FsResult<Size> {
    size_within(path, u64::MAX)
}

/// 大きさを数える。調べた項目が `limit` を超えたら、そこで止めて `partial`（数え切れていない）を真にする
/// （一覧の「サイズ」の列で、大きなフォルダに長く掛からないようにするため）
pub fn size_within(path: &Path, limit: u64) -> FsResult<Size> {
    let mut total = Size { size: 0, files: 0, dirs: 0, partial: false };
    add_size(path, limit, &mut total, &mut |_| true)?;
    Ok(total)
}

/// 複数の項目の大きさを足して数える（プロパティ）。途中の値を時々 `progress` へ渡し、`cancel` で止める（`aborted`）
pub fn size_live(paths: &[PathBuf], cancel: &std::sync::atomic::AtomicBool, mut progress: impl FnMut(&Size)) -> FsResult<Size> {
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};
    let aborted = || FsError::new("aborted", "中止しました");
    let mut total = Size { size: 0, files: 0, dirs: 0, partial: false };
    let mut told = Instant::now();
    for path in paths {
        if cancel.load(Ordering::Relaxed) {
            return Err(aborted());
        }
        add_size(path, u64::MAX, &mut total, &mut |now| {
            if told.elapsed() >= Duration::from_millis(200) {
                told = Instant::now();
                progress(now);
            }
            !cancel.load(Ordering::Relaxed)
        })?;
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(aborted());
    }
    Ok(total)
}

/// `total` に足していく。項目ごとに `go` を呼び、偽なら途中で止める
fn add_size(path: &Path, limit: u64, total: &mut Size, go: &mut dyn FnMut(&Size) -> bool) -> FsResult<()> {
    let meta = fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?;
    if !meta.is_dir() {
        total.size += meta.len();
        total.files += 1;
        return Ok(());
    }
    let mut stack = vec![path.to_path_buf()];
    let mut seen: u64 = 0;
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            total.partial = true;
            continue;
        };
        for item in rd {
            seen += 1;
            if seen > limit {
                total.partial = true;
                return Ok(());
            }
            if !go(total) {
                return Ok(());
            }
            let Ok(item) = item else {
                total.partial = true;
                continue;
            };
            // DirEntry の metadata は、リンクを辿らない。Windows では、一覧を読んだときの値をそのまま使える（項目ごとに調べ直さないので、速い）
            let Ok(meta) = item.metadata() else {
                total.partial = true;
                continue;
            };
            if meta.is_dir() {
                total.dirs += 1;
                stack.push(item.path());
            } else {
                total.files += 1;
                total.size += meta.len();
            }
        }
    }
    Ok(())
}

fn require_parent(path: &Path) -> FsResult<PathBuf> {
    let parent = path.parent().ok_or_else(|| FsError::new("invalid", "親のフォルダがありません"))?;
    match fs::metadata(parent) {
        Ok(m) if m.is_dir() => Ok(parent.to_path_buf()),
        Ok(_) => Err(FsError::new("not_dir", format!("フォルダではありません: {}", parent.display()))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            Err(FsError::new("parent_missing", format!("親のフォルダがありません: {}", parent.display())))
        }
        Err(e) => Err(FsError::io(&e, parent)),
    }
}

/// 移動・コピーの前の確認。宛先へ書いてよいときだけ Ok
fn check_target(from: &Path, to: &Path, overwrite: bool) -> FsResult<()> {
    let src = fs::symlink_metadata(from).map_err(|e| FsError::io(&e, from))?;
    let to_parent = require_parent(to)?;
    let src_is_dir = src.is_dir();
    if src_is_dir {
        // フォルダを、自分自身・自分の中へは入れられない（リンクを辿った本当の場所で比べる）
        let real_from = fs::canonicalize(from).map_err(|e| FsError::io(&e, from))?;
        let real_parent = fs::canonicalize(&to_parent).map_err(|e| FsError::io(&e, &to_parent))?;
        let real_to = match to.file_name() {
            Some(n) => real_parent.join(n),
            None => real_parent.clone(),
        };
        if real_to != real_from && real_to.starts_with(&real_from) {
            return Err(FsError::new("into_self", "フォルダを、そのフォルダの中へは入れられません"));
        }
    }
    let dst = match fs::symlink_metadata(to) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(FsError::io(&e, to)),
    };
    if same_target(from, to) {
        // 大文字・小文字だけの名前の変更（区別しないファイルシステムでは、宛先が「ある」ように見える）
        if case_only_rename(from, to) && !src.file_type().is_symlink() {
            return Ok(());
        }
        return Err(FsError::new("same_path", "元と宛先が同じです"));
    }
    if !overwrite {
        return Err(FsError::new("exists", format!("同じ名前があります: {}", to.display())));
    }
    // 上書きは、ファイルをファイルで置き換えるときだけ
    if src_is_dir || dst.is_dir() {
        return Err(FsError::new("exists", format!("フォルダは上書きできません: {}", to.display())));
    }
    Ok(())
}

/// 2 つのパスが同じものを指すか（どちらも在るとき）
fn same_target(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

fn case_only_rename(from: &Path, to: &Path) -> bool {
    if from.parent() != to.parent() {
        return false;
    }
    match (from.file_name(), to.file_name()) {
        (Some(a), Some(b)) => a != b && a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase(),
        _ => false,
    }
}

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 宛先と同じフォルダの中の、一時の名前（同じデバイスなので、付け替えは一瞬で終わる）
fn temp_sibling(to: &Path) -> FsResult<PathBuf> {
    let parent = to.parent().ok_or_else(|| FsError::new("invalid", "親のフォルダがありません"))?;
    let n = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    Ok(parent.join(format!(".fixplor-{}-{n}-{nanos}.part", std::process::id())))
}

/// 一時の名前へ写し終えてから、宛先の名前へ付け替える。失敗したら一時のものを片付ける
fn copy_into_place(from: &Path, to: &Path, overwrite: bool, run: &mut CopyRun) -> FsResult<()> {
    let tmp = temp_sibling(to)?;
    let mut created = Vec::new();
    let ready = copy_any(from, &tmp, run, &mut created)
        .and_then(|()| run.check())
        // The copy may have taken long: look again, so that an item that appeared meanwhile is not replaced
        .and_then(|()| if overwrite { Ok(()) } else { require_free(to) });
    if let Err(e) = ready.and_then(|()| publish(&tmp, to, overwrite).map_err(|e| FsError::io(&e, to))) {
        for path in created.iter().rev() {
            discard_temp(path);
        }
        return Err(e);
    }
    Ok(())
}

fn require_free(path: &Path) -> FsResult<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(FsError::new("exists", format!("同じ名前があります: {}", path.display()))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(FsError::io(&e, path)),
    }
}

struct CopyRun<'a> {
    cancel: &'a AtomicBool,
    original: Option<&'a Manifest>,
    /// The source will be removed afterwards: make sure that the data is on the device, and that the source stayed the same
    digests: Option<std::collections::BTreeMap<PathBuf, [u8; 32]>>,
}

impl CopyRun<'_> {
    fn check(&self) -> FsResult<()> {
        if self.cancel.load(Ordering::Relaxed) { Err(aborted()) } else { Ok(()) }
    }
}

/// How much is copied between two looks at `cancel`
const COPY_CHUNK: u64 = 16 * 1024 * 1024;

/// 自分で作った一時のものだけを消す（`copy_any` は必ず新しく作るので、前からあったものは消さない）
fn discard_temp(tmp: &Path) {
    let Ok(meta) = fs::symlink_metadata(tmp) else { return };
    let r = if meta.is_dir() { fs::remove_dir(tmp) } else { fs::remove_file(tmp) };
    if let Err(e) = r {
        // ログ（標準エラー）にパスを書かない
        eprintln!("[fs] 一時のファイルを片付けられませんでした: {}", e.kind());
    }
}

fn copy_any(from: &Path, dst: &Path, run: &mut CopyRun, created: &mut Vec<PathBuf>) -> FsResult<()> {
    run.check()?;
    if run.original.is_some_and(|tree| !tree.contains_key(from)) {
        return Err(FsError::new("into_self", "移動中に元の中に新しい項目が現れました"));
    }
    let meta = fs::symlink_metadata(from).map_err(|e| FsError::io(&e, from))?;
    let ft = meta.file_type();
    if ft.is_symlink() {
        copy_symlink(from, dst)?;
        created.push(dst.to_owned());
        return Ok(());
    }
    reject_reparse(&meta)?;
    if ft.is_dir() {
        fs::create_dir(dst).map_err(|e| FsError::io(&e, dst))?;
        created.push(dst.to_owned());
        #[cfg(windows)]
        if run.digests.is_some() { super::streams::copy(from, dst)?; }
        let rd = fs::read_dir(from).map_err(|e| FsError::io(&e, from))?;
        for item in rd {
            let item = item.map_err(|e| FsError::io(&e, from))?;
            copy_any(&item.path(), &dst.join(item.file_name()), run, created)?;
        }
        // 中身を書き終えてから、権限を合わせる（読み取り専用のフォルダでも中身を写せるように）
        fs::set_permissions(dst, meta.permissions()).map_err(|e| FsError::io(&e, dst))?;
        return Ok(());
    }
    if ft.is_file() {
        // 新しく作る（すでに在れば失敗）。一時の名前が、たまたま在るものと重なっても上書きしない
        let mut src = fs::File::open(from).map_err(|e| FsError::io(&e, from))?;
        let mut out = fs::OpenOptions::new().write(true).create_new(true).open(dst).map_err(|e| FsError::io(&e, dst))?;
        created.push(dst.to_owned());
        if run.digests.is_some() {
            use io::{Read, Write};
            let mut hash = Sha256::new();
            let mut buf = vec![0; 256 * 1024];
            loop {
                run.check()?;
                let n = src.read(&mut buf).map_err(|e| FsError::io(&e, from))?;
                if n == 0 { break; }
                out.write_all(&buf[..n]).map_err(|e| FsError::io(&e, dst))?;
                hash.update(&buf[..n]);
            }
            if let Some(d) = &mut run.digests { d.insert(from.to_owned(), hash.finalize().into()); }
            #[cfg(windows)]
            super::streams::copy(from, dst)?;
            match out.sync_all() {
                Err(e) if !matches!(e.kind(), io::ErrorKind::Unsupported | io::ErrorKind::InvalidInput) => return Err(FsError::io(&e, dst)),
                _ => {}
            }
            let now = fs::symlink_metadata(from).map_err(|e| FsError::io(&e, from))?;
            if now.len() != meta.len() || now.modified().ok() != meta.modified().ok() {
                return Err(FsError::new("io", format!("移動している間に、元が変わりました: {}", from.display())));
            }
        } else {
            while io::copy(&mut io::Read::take(&mut src, COPY_CHUNK), &mut out).map_err(|e| FsError::io(&e, dst))? > 0 {
                run.check()?;
            }
        }
        // 更新時刻は元と同じにする（出来なければそのまま。コピーは成功）
        if let Ok(t) = meta.modified() {
            let _ = out.set_modified(t);
        }
        drop(out);
        fs::set_permissions(dst, meta.permissions()).map_err(|e| FsError::io(&e, dst))?;
        return Ok(());
    }
    // ソケット・デバイスなど
    Err(FsError::new("unsupported", format!("この種類のファイルはコピーできません: {}", from.display())))
}

#[cfg(unix)]
fn copy_symlink(from: &Path, dst: &Path) -> FsResult<()> {
    let target = fs::read_link(from).map_err(|e| FsError::io(&e, from))?;
    std::os::unix::fs::symlink(target, dst).map_err(|e| FsError::io(&e, dst))
}

#[cfg(windows)]
fn copy_symlink(from: &Path, dst: &Path) -> FsResult<()> {
    let target = fs::read_link(from).map_err(|e| FsError::io(&e, from))?;
    let dir = fs::metadata(from).map(|m| m.is_dir()).unwrap_or(false);
    let r = if dir {
        std::os::windows::fs::symlink_dir(target, dst)
    } else {
        std::os::windows::fs::symlink_file(target, dst)
    };
    r.map_err(|e| FsError::io(&e, dst))
}

#[cfg(not(any(unix, windows)))]
fn copy_symlink(from: &Path, _dst: &Path) -> FsResult<()> {
    Err(FsError::new("unsupported", format!("リンクはコピーできません: {}", from.display())))
}

pub(crate) fn move_streams(path: &Path) -> FsResult<Option<Vec<u8>>> {
    check_parents(path)?;
    let m = fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?;
    reject_reparse(&m)?;
    if m.is_symlink() { return Err(FsError::new("unsupported", "リンクを経由する移動はできません")); }
    #[cfg(windows)]
    { super::streams::for_transfer(path) }
    #[cfg(not(windows))]
    { Ok(None) }
}

pub(crate) fn put_zone(path: &Path, data: &[u8]) -> FsResult<()> {
    #[cfg(windows)]
    {
        check_parents(path)?;
        reject_reparse(&fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?)?;
        super::streams::put_zone(path, data)
    }
    #[cfg(not(windows))]
    { let _ = (path, data); Ok(()) }
}

fn check_parents(path: &Path) -> FsResult<()> {
    for parent in path.ancestors().skip(1).filter(|p| !p.as_os_str().is_empty()) {
        let m = fs::symlink_metadata(parent).map_err(|e| FsError::io(&e, parent))?;
        reject_reparse(&m)?;
        if m.is_symlink() {
            return Err(FsError::new("unsupported", "リンクを経由する削除はできません"));
        }
    }
    Ok(())
}

fn remove_empty_dir(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
    #[cfg(windows)]
    {
        if !meta.is_symlink() {
            let perms = meta.permissions();
            if perms.readonly() {
                if fs::read_dir(path)?.next().transpose()?.is_some() {
                    return Err(io::Error::from(io::ErrorKind::DirectoryNotEmpty));
                }
                let mut writable = perms.clone();
                // Windows only: clears FILE_ATTRIBUTE_READONLY on a verified-empty directory.
                #[allow(clippy::permissions_set_readonly_false)]
                writable.set_readonly(false);
                fs::set_permissions(path, writable)?;
                if let Err(e) = fs::remove_dir(path) {
                    return Err(match fs::set_permissions(path, perms) {
                        Ok(()) => e,
                        Err(re) => io::Error::new(e.kind(), format!("{e}（読み取り専用属性を戻せませんでした: {re}）")),
                    });
                }
                return Ok(());
            }
        }
    }
    let _ = meta;
    fs::remove_dir(path)
}

/// Removes a single file (never a directory) or an empty directory (never recursively).
pub fn remove_empty(path: &Path, expect_dir: bool) -> FsResult<()> {
    check_parents(path)?;
    let meta = fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?;
    reject_reparse(&meta)?;
    if expect_dir {
        if !meta.is_dir() || meta.is_symlink() {
            return Err(FsError::new("not_dir", format!("フォルダではありません: {}", path.display())));
        }
        remove_empty_dir(path, &meta).map_err(|e| FsError::io(&e, path))
    } else {
        if meta.is_dir() {
            return Err(FsError::new("is_dir", format!("フォルダは削除できません: {}", path.display())));
        }
        fs::remove_file(path).map_err(|e| FsError::io(&e, path))
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn remove_source(from: &Path) -> FsResult<()> {
    check_parents(from)?;
    let meta = fs::symlink_metadata(from).map_err(|e| FsError::io(&e, from))?;
    reject_reparse(&meta)?;
    #[cfg(windows)]
    if meta.is_dir() {
        record(from, &mut Manifest::new())?;
    }
    let r = if meta.is_dir() { fs::remove_dir_all(from) } else { fs::remove_file(from) };
    r.map_err(|e| FsError::io(&e, from))
}

/// `write_file` の前半: 書いてよいかを確認して、書くための一時の名前を返す（まだ作らない）。
/// 中身を別の所から流して書くとき（ネットワークからの受け取り）に使う。書き終えたら `commit_temp`
pub fn write_temp_for(path: &Path) -> FsResult<PathBuf> {
    require_parent(path)?;
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => return Err(FsError::new("is_dir", format!("同じ名前のフォルダがあります: {}", path.display()))),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(FsError::io(&e, path)),
    }
    temp_sibling(path)
}

/// `write_file` の後半: 書き終えた一時のファイルを、`path` へ付け替える（同名のファイルは置き換える）。失敗したら、一時のファイルを片付ける
pub fn commit_temp(tmp: &Path, path: &Path) -> FsResult<Entry> {
    if let Err(e) = fs::rename(tmp, path) {
        discard_temp(tmp);
        return Err(FsError::io(&e, path));
    }
    entry_of(path)
}

/// Like `commit_temp`, but never replaces: fails with `exists` when the name was taken
pub fn commit_new(tmp: &Path, path: &Path) -> FsResult<Entry> {
    if let Err(e) = require_free(path) {
        discard_temp(tmp);
        return Err(e);
    }
    if let Err(e) = publish(tmp, path, false) {
        discard_temp(tmp);
        return Err(FsError::io(&e, path));
    }
    entry_of(path)
}

/// Writes a new file. Fails with `exists` when the name is taken
pub fn write_new_file(path: &Path, body: &[u8]) -> FsResult<Entry> {
    require_parent(path)?;
    require_free(path)?;
    write_with(path, body, commit_new)
}

/// ファイルを書く（作成・上書き）。同名のファイルは置き換える（呼ぶ側が先に確認する）。フォルダは置き換えない。
/// 一時の名前へ書き終えてから付け替えるので、失敗しても前の中身は残る
pub fn write_file(path: &Path, body: &[u8]) -> FsResult<Entry> {
    write_with(path, body, commit_temp)
}

fn write_with(path: &Path, body: &[u8], commit: fn(&Path, &Path) -> FsResult<Entry>) -> FsResult<Entry> {
    let tmp = write_temp_for(path)?;
    use std::io::Write;
    let mut out = fs::File::create_new(&tmp).map_err(|e| FsError::io(&e, &tmp))?;
    let written = out.write_all(body).and_then(|()| out.sync_all());
    drop(out);
    if let Err(e) = written {
        discard_temp(&tmp);
        return Err(FsError::io(&e, path));
    }
    commit(&tmp, path)
}
