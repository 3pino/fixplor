pub mod clipboard;
mod data;
mod drag_out;
#[cfg(any(windows, target_os = "linux"))]
mod desktop;
mod edits;
mod diagnostics;
pub mod fs;
pub mod ftp;
#[cfg(target_os = "linux")]
mod media_relay;
mod netcopy;
mod netindex;
mod netsearch;
#[cfg(not(target_os = "android"))]
mod other_apps;
pub mod pinohub_share;
#[cfg(all(test, windows))]
mod session_end_test;
pub mod settings;
pub mod sftp;
pub mod smbnet;
mod thumbs;
mod video_sound;
pub mod watch;
pub mod webdav;
pub mod work;

use fs::{Entry, FsError, FsResult, Place, Size};
use tauri_kit::{platform::PlatformInfo, BuilderExt};
use tauri_plugin_update_restart::{UpdateRestartExt, WorkKind};

/// Rust が WebView に入れるデバイスの事実の、グローバルの名前（src/lib/platformGlobal.ts と同じ）
const PLATFORM_GLOBAL: &str = "__APP_PLATFORM__";

// コマンドは、ファイルの読み書きで画面を止めないよう、別のスレッドで動かす。
// パスは絶対パスだけを受ける（fs::abs）。
// 環境変数 FIXPLOR_TRACE があると、コマンドの名前と結果（ok か、失敗の code）だけを標準エラーに出す
// （パスや中身は出さない。起動の確認・不具合の切り分け用）。

fn trace<T>(name: &str, result: &FsResult<T>) {
    if std::env::var_os("FIXPLOR_TRACE").is_none() {
        return;
    }
    match result {
        Ok(_) => eprintln!("[trace] {name} ok"),
        Err(e) => eprintln!("[trace] {name} {}", e.code),
    }
}

async fn blocking<T, F>(name: &'static str, f: F) -> FsResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> FsResult<T> + Send + 'static,
{
    let result = match tauri::async_runtime::spawn_blocking(f).await {
        Ok(r) => r,
        Err(e) => Err(FsError::new("io", format!("処理を終えられませんでした: {e}"))),
    };
    trace(name, &result);
    result
}

type Work<'a> = tauri::State<'a, work::Operations>;

/// ファイル操作を別のスレッドで動かす。終わるまで、更新のための終了は待つ（途中で止められない操作用）
async fn operate<T, F>(work: &work::Operations, name: &'static str, f: F) -> FsResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> FsResult<T> + Send + 'static,
{
    let operation = work.start(WorkKind::Files)?;
    blocking(name, move || {
        let _operation = operation;
        f()
    })
    .await
}

#[tauri::command]
async fn fs_list(index: tauri::State<'_, std::sync::Arc<fs::dirindex::DirIndex>>, wsl: tauri::State<'_, std::sync::Arc<fs::wsl_index::WslIndex>>, thumbs: tauri::State<'_, std::sync::Arc<thumbs::Thumbs>>, path: String) -> FsResult<Vec<Entry>> {
    let (index, wsl, thumbs) = (index.inner().clone(), wsl.inner().clone(), thumbs.inner().clone());
    blocking("fs_list", move || {
        let dir = fs::abs(&path)?;
        let entries = fs::list(&dir)?;
        index.observe(&dir);
        // listing it has started the distribution
        if path.starts_with(r"\\wsl") {
            wsl.refresh();
        }
        thumbs.listed_local(&path, &entries);
        Ok(entries)
    })
    .await
}

#[tauri::command]
async fn fs_move_streams(path: String) -> FsResult<Option<Vec<u8>>> {
    blocking("fs_move_streams", move || fs::move_streams(&fs::abs(&path)?)).await
}

#[tauri::command]
async fn fs_put_zone(path: String, data: Vec<u8>) -> FsResult<()> {
    blocking("fs_put_zone", move || fs::put_zone(&fs::abs(&path)?, &data)).await
}

#[tauri::command]
async fn fs_stat(path: String) -> FsResult<Entry> {
    blocking("fs_stat", move || fs::entry_of(&fs::abs(&path)?)).await
}

/// フォルダへのショートカット（.lnk）のリンク先（OS のパス）。ショートカットでない・先がフォルダでない・読めないときは null
#[tauri::command]
async fn fs_link_dir(path: String) -> FsResult<Option<String>> {
    blocking("fs_link_dir", move || Ok(fs::link_dir(&fs::abs(&path)?).map(fs::name::wire))).await
}

/// 項目へのショートカットを、同じフォルダに作る（Windows: .lnk、Linux: シンボリックリンク）。作った項目を返す
#[tauri::command]
async fn fs_create_shortcut(index: tauri::State<'_, Index>, path: String) -> FsResult<Entry> {
    let index = index.inner().clone();
    blocking("fs_create_shortcut", move || {
        let created = fs::create_shortcut(&fs::abs(&path)?)?;
        index.changed(&created);
        fs::entry_of(&created)
    }).await
}

#[tauri::command]
async fn fs_mkdir(index: tauri::State<'_, Index>, path: String) -> FsResult<Entry> {
    let index = index.inner().clone();
    blocking("fs_mkdir", move || {
        let path = fs::abs(&path)?;
        let entry = fs::mkdir(&path)?;
        index.changed(&path);
        Ok(entry)
    })
    .await
}

type Index = std::sync::Arc<fs::dirindex::DirIndex>;

/// ファイルを書く。中身は生のバイト列で受ける（JSON にしない）。パスはヘッダー `x-path`（URL の形に符号化）。
/// With the header `x-create`, an existing file is not replaced (`exists`)
#[tauri::command]
async fn fs_write(work: Work<'_>, index: tauri::State<'_, Index>, request: tauri::ipc::Request<'_>) -> FsResult<Entry> {
    let tauri::ipc::InvokeBody::Raw(body) = request.body() else {
        return Err(FsError::new("invalid", "データがバイト列ではありません"));
    };
    let raw = request
        .headers()
        .get("x-path")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| FsError::new("invalid", "パスがありません"))?;
    let path = percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map_err(|_| FsError::new("invalid", "パスが正しくありません"))?
        .into_owned();
    let create = request.headers().contains_key("x-create");
    let body = body.clone();
    let index = index.inner().clone();
    operate(&work, "fs_write", move || {
        let path = fs::abs(&path)?;
        let entry = if create { fs::write_new_file(&path, &body)? } else { fs::write_file(&path, &body)? };
        index.changed(&path);
        Ok(entry)
    }).await
}

/// Runs something that `fs_search_cancel` can stop when it has a job name. A file `operation` (move, copy) is
/// also stopped before the app quits for an update
async fn cancellable<T, F>(jobs: &Searches, operation: Option<work::Operation>, name: &'static str, job: Option<String>, f: F) -> FsResult<T>
where
    T: Send + 'static,
    F: FnOnce(&std::sync::atomic::AtomicBool) -> FsResult<T> + Send + 'static,
{
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Some(job) = &job {
        jobs.0.lock().unwrap().insert(job.clone(), cancel.clone());
    }
    if let Some(operation) = &operation {
        operation.cancel_with(&cancel);
    }
    let result = blocking(name, move || {
        let _operation = operation;
        f(&cancel)
    })
    .await;
    if let Some(job) = &job {
        jobs.0.lock().unwrap().remove(job);
    }
    result
}

#[tauri::command]
async fn fs_move(work: Work<'_>, jobs: tauri::State<'_, Searches>, index: tauri::State<'_, Index>, from: String, to: String, overwrite: Option<bool>, job: Option<String>) -> FsResult<Entry> {
    let index = index.inner().clone();
    cancellable(&jobs, Some(work.start(WorkKind::Files)?), "fs_move", job, move |cancel| {
        let (from, to) = (fs::abs(&from)?, fs::abs(&to)?);
        let result = fs::rename_until(&from, &to, overwrite.unwrap_or(false), cancel);
        index.changed(&from);
        index.changed(&to);
        result
    })
    .await
}

#[tauri::command]
async fn fs_copy(work: Work<'_>, jobs: tauri::State<'_, Searches>, index: tauri::State<'_, Index>, from: String, to: String, overwrite: Option<bool>, job: Option<String>) -> FsResult<Entry> {
    let index = index.inner().clone();
    cancellable(&jobs, Some(work.start(WorkKind::Files)?), "fs_copy", job, move |cancel| {
        let to = fs::abs(&to)?;
        let result = fs::copy_until(&fs::abs(&from)?, &to, overwrite.unwrap_or(false), cancel);
        index.changed(&to);
        result
    })
    .await
}

/// Windows: drives (`Z:\`) without a Recycle Bin. Deleting there cannot be undone
#[tauri::command]
async fn fs_drives_without_trash() -> FsResult<Vec<String>> {
    blocking("fs_drives_without_trash", || Ok(fs::drives_without_trash())).await
}

#[derive(serde::Deserialize)]
struct FsBatchPair {
    from: String,
    to: String,
    #[serde(default)]
    overwrite: bool,
}

#[tauri::command]
async fn fs_move_many(work: Work<'_>, jobs: tauri::State<'_, Searches>, index: tauri::State<'_, Index>, pairs: Vec<FsBatchPair>, job: Option<String>) -> FsResult<Vec<fs::BatchEntryResult>> {
    let index = index.inner().clone();
    cancellable(&jobs, Some(work.start(WorkKind::Files)?), "fs_move_many", job, move |cancel| {
        let resolved: Vec<(std::path::PathBuf, std::path::PathBuf, bool)> = pairs
            .into_iter()
            .map(|p| Ok((fs::abs(&p.from)?, fs::abs(&p.to)?, p.overwrite)))
            .collect::<FsResult<_>>()?;
        let result = fs::move_many(&resolved, cancel);
        for (from, to, _) in resolved {
            index.changed(&from);
            index.changed(&to);
        }
        Ok(result)
    })
    .await
}

#[tauri::command]
async fn fs_copy_many(work: Work<'_>, jobs: tauri::State<'_, Searches>, index: tauri::State<'_, Index>, pairs: Vec<FsBatchPair>, job: Option<String>) -> FsResult<Vec<fs::BatchEntryResult>> {
    let index = index.inner().clone();
    cancellable(&jobs, Some(work.start(WorkKind::Files)?), "fs_copy_many", job, move |cancel| {
        let resolved: Vec<(std::path::PathBuf, std::path::PathBuf, bool)> = pairs
            .into_iter()
            .map(|p| Ok((fs::abs(&p.from)?, fs::abs(&p.to)?, p.overwrite)))
            .collect::<FsResult<_>>()?;
        let result = fs::copy_many(&resolved, cancel);
        for (_, to, _) in resolved {
            index.changed(&to);
        }
        Ok(result)
    })
    .await
}

/// ゴミ箱へ入れる。戻すときの印（OS のゴミ箱の id。Android は、アプリ内のゴミ箱を `fs_trash_list` で見るので無し）
#[tauri::command]
async fn fs_trash(work: Work<'_>, index: tauri::State<'_, Index>, path: String) -> FsResult<Option<String>> {
    let index = index.inner().clone();
    operate(&work, "fs_trash", move || {
        let path = fs::abs(&path)?;
        let result = fs::trash(&path);
        index.changed(&path);
        result
    })
    .await
}

/// 複数の項目をまとめてゴミ箱へ入れる。各項目の戻す用 id（見つけられなければ null）を同じ順で返す
#[tauri::command]
async fn fs_trash_many(work: Work<'_>, index: tauri::State<'_, Index>, paths: Vec<String>) -> FsResult<Vec<Option<String>>> {
    let index = index.inner().clone();
    operate(&work, "fs_trash_many", move || {
        let abs_paths: Vec<std::path::PathBuf> = paths.iter().map(|p| fs::abs(p)).collect::<FsResult<_>>()?;
        let result = fs::trash_many(&abs_paths);
        for path in abs_paths {
            index.changed(&path);
        }
        result
    })
    .await
}

/// アプリのファイル（exe・lnk・apk・AppImage・.desktop）のアイコンを data URL として返す（取れなければ null）
#[tauri::command]
async fn fs_app_icon(path: String) -> FsResult<Option<String>> {
    blocking("fs_app_icon", move || Ok(fs::app_icon::app_icon(&fs::abs(&path)?))).await
}

#[tauri::command]
async fn fs_archive_compress(
    work: Work<'_>,
    jobs: tauri::State<'_, Searches>,
    sources: Vec<String>,
    dest: String,
    format: String,
    job: String,
    on_progress: tauri::ipc::Channel<fs::archive::ArchiveProgress>,
) -> FsResult<Entry> {
    let fmt = fs::archive::ArchiveFormat::from_ext(&format)
        .ok_or_else(|| FsError::new("unsupported", "zip・7z 以外の形式には対応していません"))?;
    let abs_sources: Vec<std::path::PathBuf> = sources.iter().map(|s| fs::abs(s)).collect::<FsResult<_>>()?;
    let abs_dest = fs::abs(&dest)?;
    cancellable(&jobs, Some(work.start(WorkKind::Files)?), "fs_archive_compress", Some(job), move |cancel| {
        fs::archive::compress(&abs_sources, &abs_dest, fmt, cancel, |p| {
            let _ = on_progress.send(p);
        })
    })
    .await
}

#[tauri::command]
async fn fs_archive_extract(
    work: Work<'_>,
    jobs: tauri::State<'_, Searches>,
    index: tauri::State<'_, Index>,
    archive: String,
    dest_parent: Option<String>,
    job: String,
    on_progress: tauri::ipc::Channel<fs::archive::ArchiveProgress>,
) -> FsResult<Entry> {
    let abs_archive = fs::abs(&archive)?;
    let abs_parent = dest_parent.as_deref().map(fs::abs).transpose()?;
    let index = index.inner().clone();
    cancellable(&jobs, Some(work.start(WorkKind::Files)?), "fs_archive_extract", Some(job), move |cancel| {
        let result = fs::archive::extract(&abs_archive, abs_parent.as_deref(), cancel, |p| {
            let _ = on_progress.send(p);
        });
        if let Some(made) = result.as_ref().ok().and_then(|entry| fs::abs(&entry.path).ok()) {
            index.changed(&made);
        }
        result
    })
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn fs_grep(
    jobs: tauri::State<'_, Searches>,
    index: tauri::State<'_, std::sync::Arc<fs::dirindex::DirIndex>>,
    dir: String,
    text: String,
    show_hidden: bool,
    case_sensitive: bool,
    use_ignore: bool,
    job: String,
    on_hits: tauri::ipc::Channel<Vec<fs::grep::GrepHit>>,
) -> FsResult<fs::Outcome> {
    let root = fs::abs(&dir)?;
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    jobs.0.lock().unwrap().insert(job.clone(), cancel.clone());
    let opts = fs::grep::GrepOptions {
        show_hidden,
        case_sensitive,
        use_ignore,
    };
    let ignore = index.ignore();
    let result = blocking("fs_grep", move || {
        fs::grep::grep(&root, &text, opts, &ignore, fs::Limits::default(), &cancel, |batch| {
            let _ = on_hits.send(batch);
        })
    })
    .await;
    jobs.0.lock().unwrap().remove(&job);
    result
}

/// The lines of one file that `fs_grep` only counted: `take` matching lines after the first `skip`
#[tauri::command]
async fn fs_grep_lines(jobs: tauri::State<'_, Searches>, path: String, text: String, case_sensitive: bool, skip: usize, take: usize, job: String) -> FsResult<Vec<fs::grep::GrepMatch>> {
    let file = fs::abs(&path)?;
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    jobs.0.lock().unwrap().insert(job.clone(), cancel.clone());
    let result = blocking("fs_grep_lines", move || fs::grep::grep_lines(&file, &text, case_sensitive, skip, take, &cancel)).await;
    jobs.0.lock().unwrap().remove(&job);
    result
}

#[tauri::command]
async fn config_load(cfg: tauri::State<'_, std::sync::Arc<settings::SettingsFile>>) -> FsResult<Option<settings::Document>> {
    let cfg = cfg.inner().clone();
    blocking("config_load", move || cfg.document()).await
}

/// Set the changed entries of settings.jsonc. `false`: there is no file (use `config_create`)
#[tauri::command]
async fn config_update(app: tauri::AppHandle, cfg: tauri::State<'_, std::sync::Arc<settings::SettingsFile>>, fields: serde_json::Map<String, serde_json::Value>) -> FsResult<bool> {
    let cfg = cfg.inner().clone();
    blocking("config_update", move || {
        let written = cfg.update(&fields)?;
        if written {
            settings::notify(&app, &cfg);
        }
        Ok(written)
    })
    .await
}

/// Write the whole settings.jsonc, only when there is none
#[tauri::command]
async fn config_create(cfg: tauri::State<'_, std::sync::Arc<settings::SettingsFile>>, content: String) -> FsResult<()> {
    let cfg = cfg.inner().clone();
    blocking("config_create", move || cfg.create(&content)).await
}

#[tauri::command]
fn config_path(cfg: tauri::State<'_, std::sync::Arc<settings::SettingsFile>>) -> Option<String> {
    cfg.path_string()
}

#[tauri::command]
fn config_open(app: tauri::AppHandle, cfg: tauri::State<'_, std::sync::Arc<settings::SettingsFile>>) -> FsResult<()> {
    let Some(path) = cfg.path().cloned() else {
        return Err(FsError::new("unsupported", "設定ファイルの場所がありません"));
    };
    cfg.create("// fixplor settings (JSONC)\n{\n}\n")?;
    #[cfg(target_os = "android")]
    {
        let _ = app;
        tauri_plugin_fixplor_storage::open_file(&path.to_string_lossy()).map_err(|e| FsError::new("io", e))
    }
    #[cfg(not(target_os = "android"))]
    other_apps::open_file(&app, path)
}

/// OS のゴミ箱の中身（デスクトップ。他のアプリで捨てたものも）
#[tauri::command]
async fn fs_os_trash_list() -> FsResult<Vec<fs::OsTrashItem>> {
    blocking("fs_os_trash_list", fs::os_trash_list).await
}

#[tauri::command]
async fn fs_os_trash_purge(work: Work<'_>, id: String) -> FsResult<()> {
    operate(&work, "fs_os_trash_purge", move || fs::os_trash_purge(&id)).await
}

/// OS のゴミ箱から、元の場所へ戻す。戻したパスを返す
#[tauri::command]
async fn fs_os_trash_restore(work: Work<'_>, index: tauri::State<'_, Index>, id: String) -> FsResult<String> {
    let index = index.inner().clone();
    operate(&work, "fs_os_trash_restore", move || {
        let path = fs::os_trash_restore(&id)?;
        index.changed(&fs::abs(&path)?);
        Ok(path)
    })
    .await
}

#[tauri::command]
async fn fs_os_trash_restore_many(work: Work<'_>, index: tauri::State<'_, Index>, ids: Vec<String>) -> FsResult<Vec<fs::BatchPathResult>> {
    let index = index.inner().clone();
    operate(&work, "fs_os_trash_restore_many", move || {
        let result = fs::os_trash_restore_many(&ids)?;
        for path in result.iter().filter_map(|entry| entry.path.as_deref()).filter_map(|path| fs::abs(path).ok()) {
            index.changed(&path);
        }
        Ok(result)
    })
    .await
}

/// 完全に削除する（元に戻せない）。`expect_kind` があれば、ファイルか空のフォルダだけを消す
#[tauri::command]
async fn fs_remove(work: Work<'_>, index: tauri::State<'_, Index>, path: String, expect_kind: Option<fs::Kind>) -> FsResult<()> {
    let index = index.inner().clone();
    operate(&work, "fs_remove", move || {
        let path = fs::abs(&path)?;
        let result = match expect_kind {
            Some(kind) => fs::remove_empty(&path, kind == fs::Kind::Dir),
            None => fs::remove(&path),
        };
        index.changed(&path);
        result
    })
    .await
}

#[tauri::command]
async fn fs_remove_many(work: Work<'_>, index: tauri::State<'_, Index>, paths: Vec<String>) -> FsResult<Vec<fs::BatchUnitResult>> {
    let index = index.inner().clone();
    operate(&work, "fs_remove_many", move || {
        let abs_paths: Vec<std::path::PathBuf> = paths.iter().map(|p| fs::abs(p)).collect::<FsResult<_>>()?;
        let result = fs::remove_many(&abs_paths);
        for path in abs_paths {
            index.changed(&path);
        }
        Ok(result)
    })
    .await
}

/// ゴミ箱（Android のアプリ内）の一覧・戻す・完全に消す。`volume` は保存領域の根（`/storage/emulated/0` など）
fn trash_volume(volume: &str) -> FsResult<std::path::PathBuf> {
    let root = fs::abs(volume)?;
    if fs::trash::volume_root(&root).as_deref() != Some(root.as_path()) {
        return Err(FsError::new("invalid", "ゴミ箱のある場所ではありません"));
    }
    Ok(root)
}

#[tauri::command]
async fn fs_trash_list(volume: String) -> FsResult<Vec<fs::trash::TrashItem>> {
    blocking("fs_trash_list", move || fs::trash::trash_list(&trash_volume(&volume)?)).await
}

#[tauri::command]
async fn fs_trash_restore(work: Work<'_>, volume: String, id: String) -> FsResult<String> {
    operate(&work, "fs_trash_restore", move || fs::trash::trash_restore(&trash_volume(&volume)?, &id)).await
}

#[tauri::command]
async fn fs_trash_purge(work: Work<'_>, volume: String, id: String) -> FsResult<()> {
    operate(&work, "fs_trash_purge", move || fs::trash::trash_purge(&trash_volume(&volume)?, &id)).await
}

#[tauri::command]
async fn fs_size(path: String, limit: Option<u64>) -> FsResult<Size> {
    blocking("fs_size", move || fs::size_within(&fs::abs(&path)?, limit.unwrap_or(u64::MAX))).await
}

#[tauri::command]
async fn fs_props(path: String) -> FsResult<fs::Props> {
    blocking("fs_props", move || fs::props(&fs::abs(&path)?)).await
}

/// 複数の項目の大きさ。途中の値を `on_progress` へ流し、`fs_search_cancel` で止める
#[tauri::command]
async fn fs_size_live(jobs: tauri::State<'_, Searches>, paths: Vec<String>, job: String, on_progress: tauri::ipc::Channel<fs::Size>) -> FsResult<fs::Size> {
    cancellable(&jobs, None, "fs_size_live", Some(job), move |cancel| {
        let paths = paths.iter().map(|p| fs::abs(p)).collect::<FsResult<Vec<_>>>()?;
        fs::size_live(&paths, cancel, |now| {
            let _ = on_progress.send(*now);
        })
    })
    .await
}

/// ファイルの SHA-256。読んだバイト数を `on_progress` へ流し、`fs_search_cancel` で止める
#[tauri::command]
async fn fs_hash(jobs: tauri::State<'_, Searches>, path: String, job: String, on_progress: tauri::ipc::Channel<u64>) -> FsResult<String> {
    cancellable(&jobs, None, "fs_hash", Some(job), move |cancel| {
        fs::sha256(&fs::abs(&path)?, cancel, |done| {
            let _ = on_progress.send(done);
        })
    })
    .await
}

/// 動いている検索（job の名前 → 中止の旗）
#[derive(Default)]
struct Searches(std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<std::sync::atomic::AtomicBool>>>);

/// フォルダの中（サブフォルダも）から、名前に文字を含む項目を探す。見つけたものは `on_hits` へ少しずつ流す。
/// `job` で `fs_search_cancel` から止められる（止めたら `aborted`）。上限で止めたときは、結果の `partial` に理由が入る
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn fs_search(
    searches: tauri::State<'_, Searches>,
    index: tauri::State<'_, std::sync::Arc<fs::dirindex::DirIndex>>,
    dir: String,
    text: String,
    show_hidden: bool,
    dirs_only: Option<bool>,
    job: String,
    on_hits: tauri::ipc::Channel<Vec<Entry>>,
) -> FsResult<fs::Outcome> {
    let root = fs::abs(&dir)?;
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    searches.0.lock().unwrap().insert(job.clone(), cancel.clone());
    let ignore = index.ignore();
    let result = blocking("fs_search", move || {
        let limits = fs::Limits { dirs_only: dirs_only.unwrap_or(false), ..fs::Limits::default() };
        fs::search(&root, &text, show_hidden, &ignore, limits, &cancel, |batch| {
            // 受け手が閉じても、検索は止めない（止めるのは cancel だけ）
            let _ = on_hits.send(batch);
        })
    })
    .await;
    searches.0.lock().unwrap().remove(&job);
    result
}

/// 検索を止める（動いていなければ false）
#[tauri::command]
fn fs_search_cancel(searches: tauri::State<'_, Searches>, job: String) -> bool {
    match searches.0.lock().unwrap().get(&job) {
        Some(flag) => {
            flag.store(true, std::sync::atomic::Ordering::Relaxed);
            true
        }
        None => false,
    }
}

/// 「フォルダへジャンプ」の候補（履歴・ブックマーク・ドライブ）とインデックスをまとめて探し、照合・並べ替えまでして上位を返す。
/// `job` で `fs_search_cancel` から止められる（止めたときは、インデックスの結果を含めずに返る）
#[tauri::command]
async fn fs_jump_search(searches: tauri::State<'_, Searches>, index: tauri::State<'_, std::sync::Arc<fs::dirindex::DirIndex>>, wsl: tauri::State<'_, std::sync::Arc<fs::wsl_index::WslIndex>>, job: String, req: fs::jump::Request) -> FsResult<fs::jump::Response> {
    let mut req = req;
    req.limit = req.limit.min(1000);
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    searches.0.lock().unwrap().insert(job.clone(), cancel.clone());
    let (index, wsl) = (index.inner().clone(), wsl.inner().clone());
    if req.index {
        wsl.refresh();
    }
    let result = blocking("fs_jump_search", move || Ok(fs::jump::search_with(&index, Some(&wsl), &req, &cancel))).await;
    searches.0.lock().unwrap().remove(&job);
    result
}

/// ネットワークの場所のインデックスから探して、上位を返す（順位は `fs::jump`）。`job` で `fs_search_cancel` から止められる
#[tauri::command]
async fn network_jump_search(searches: tauri::State<'_, Searches>, index: tauri::State<'_, netindex::Shared>, job: String, req: netindex::SearchRequest) -> FsResult<netindex::SearchResponse> {
    let mut req = req;
    req.limit = req.limit.min(1000);
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    searches.0.lock().unwrap().insert(job.clone(), cancel.clone());
    let index = index.inner().clone();
    let result = blocking("network_jump_search", move || Ok(index.search(&req, &cancel))).await;
    searches.0.lock().unwrap().remove(&job);
    result
}

/// Rank name search matches using the same scores as Jump, without searching the index.
#[tauri::command]
async fn fs_rank_name_search(words: Vec<String>, items: Vec<fs::jump::Item>, anchors: Vec<fs::jump::Anchor>) -> FsResult<Vec<String>> {
    blocking("fs_rank_name_search", move || {
        let query = fs::jump::Query::new(&words);
        let anchors = fs::jump::Anchors::new(&anchors, items.first().map(|item| item.place.as_str()));
        Ok(fs::jump::rank_items(&items, &query, &anchors).into_iter().map(|hit| hit.key).collect())
    }).await
}

#[tauri::command]
fn fs_dir_index_defaults() -> Vec<String> {
    fs::dirindex::default_ignore()
}

/// インデックスに入れないもののうち、利用者が変えた一覧（null: 既定）。このデバイスの値
#[tauri::command]
fn fs_dir_index_ignore(file: tauri::State<'_, std::sync::Arc<settings::IndexIgnoreFile>>, cfg: tauri::State<'_, std::sync::Arc<settings::SettingsFile>>) -> Option<Vec<String>> {
    file.read(&cfg)
}

/// 利用者が変えた一覧を保存する（null: 既定）
#[tauri::command]
fn fs_dir_index_save(file: tauri::State<'_, std::sync::Arc<settings::IndexIgnoreFile>>, ignore: Option<Vec<String>>) -> FsResult<()> {
    file.write(ignore)
}

/// 除外設定を更新する。`rebuild` が真なら、保存の状態にかかわらず作り直す。
#[tauri::command]
fn fs_dir_index_configure(index: tauri::State<'_, std::sync::Arc<fs::dirindex::DirIndex>>, wsl: tauri::State<'_, std::sync::Arc<fs::wsl_index::WslIndex>>, network: tauri::State<'_, netindex::Shared>, ignore: Vec<String>, rebuild: bool) {
    index.configure(&ignore);
    wsl.configure(&ignore);
    network.reconfigured();
    if rebuild {
        index.request_rebuild();
        wsl.forget_listed();
    }
    wsl.refresh();
}

#[tauri::command]
fn fs_dir_index_status(index: tauri::State<'_, std::sync::Arc<fs::dirindex::DirIndex>>) -> fs::dirindex::Status {
    index.status()
}

/// NTFS 索引サービスの様子（Windows 以外は null）
#[tauri::command]
async fn fs_ntfs_service_status() -> FsResult<Option<fs::ntfs_service::NtfsServiceStatus>> {
    blocking("fs_ntfs_service_status", || Ok(fs::ntfs_service::status())).await
}

/// NTFS 索引サービスの操作（管理者の確認が出る）。`action`: `install`（更新も）・`start`・`uninstall`
#[tauri::command]
async fn fs_ntfs_service_run(app: tauri::AppHandle, index: tauri::State<'_, std::sync::Arc<fs::dirindex::DirIndex>>, action: String) -> FsResult<fs::ntfs_service::ActionOutcome> {
    let index = index.inner().clone();
    blocking("fs_ntfs_service_run", move || {
        use fs::ntfs_service as service;
        let (run, failed): (fn() -> Result<service::ActionOutcome, service::ActionError>, &str) = match action.as_str() {
            "install" if service::installed() => (service::install, "更新できません"),
            "install" => (service::install, "インストールできません"),
            "start" => (service::start, "開始できません"),
            "uninstall" => (service::uninstall, "削除できません"),
            _ => return Err(FsError::new("io", "知らない操作です")),
        };
        let done = run();
        index.recheck_service();
        done.map_err(|e| {
            diagnostics::record(&app, e.event, e.code);
            FsError::new("io", e.hint.unwrap_or(failed))
        })
    })
    .await
}

/// 外部のコマンド（依存）が入っているか。候補の名前を順に試して、最初に呼べたもの（名前と版）を返す。無ければ null
#[tauri::command]
async fn fs_which(candidates: Vec<String>) -> FsResult<Option<fs::Found>> {
    blocking("fs_which", move || Ok(fs::which(&candidates))).await
}

#[tauri::command]
async fn fs_places() -> FsResult<Vec<Place>> {
    blocking("fs_places", || Ok(fs::places())).await
}

#[tauri::command]
fn fs_start_dir() -> String {
    fs::start_dir()
}

/// Windows のフォルダ。決めた名前の絶対パスだけを返す。
#[tauri::command]
fn fs_path_variables() -> std::collections::BTreeMap<&'static str, String> {
    #[cfg(windows)]
    {
        ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMROOT", "TEMP", "TMP"]
            .into_iter()
            .filter_map(|name| std::env::var(name).ok().filter(|s| std::path::Path::new(s).is_absolute()).map(|path| (name, path)))
            .collect()
    }
    #[cfg(not(windows))]
    std::collections::BTreeMap::new()
}

/// 「アプリを選択して開く」で選べるアプリの一覧。Windows で候補が無いときは null
#[tauri::command]
async fn fs_open_with_list(path: String) -> FsResult<Option<Vec<fs::OpenApp>>> {
    blocking("fs_open_with_list", move || fs::open_with_apps(&fs::abs(&path)?)).await
}

/// アプリを選択して開く。app が null なら OS が選ぶ画面を出す（Windows）。選択肢が無い・開けない場合は通常起動へフォールバックする
#[tauri::command]
async fn fs_open_with(app_handle: tauri::AppHandle, path: String, app: Option<String>) -> FsResult<()> {
    let abs = fs::abs(&path)?;
    let target = abs.clone();
    let fallback = blocking("fs_open_with", move || fs::open_with_or_fallback(&target, app.as_deref())).await?;
    if fallback {
        #[cfg(not(target_os = "android"))]
        other_apps::open_file(&app_handle, abs)?;
        #[cfg(target_os = "android")]
        let _ = (app_handle, abs);
    }
    Ok(())
}

/// ファイルを、OS の既定のアプリで開く（Android は、他のアプリへ content:// で渡す。APK はインストーラーを選ぶ画面）
#[tauri::command]
fn fs_open(app: tauri::AppHandle, path: String) -> FsResult<()> {
    let p = fs::abs(&path)?;
    std::fs::symlink_metadata(&p).map_err(|e| FsError::io(&e, &p))?;
    #[cfg(target_os = "android")]
    {
        let _ = app;
        // Android の側は文字列で受けるので、UTF-8 でない名前は渡せない（別のファイルを開かない）
        let text = p.to_str().ok_or_else(|| FsError::new("bad_name", "この名前のファイルは、他のアプリに渡せません"))?;
        tauri_plugin_fixplor_storage::open_file(text).map_err(|e| FsError::new("io", e))
    }
    #[cfg(not(target_os = "android"))]
    other_apps::open_file(&app, p)
}

#[tauri::command]
async fn fs_drag_out(
    window: tauri::WebviewWindow,
    paths: Vec<String>,
    drag_id: Option<String>,
    shadow_style: Option<serde_json::Value>,
    drag_image: Option<drag_out::DragImageArg>,
) -> FsResult<()> {
    let app = tauri::Manager::app_handle(&window).clone();
    let result = drag_out::start(window, paths, drag_id, shadow_style, drag_image).await;
    trace("fs_drag_out", &result);
    if result.is_err() {
        diagnostics::record(&app, "drag-failed", 0);
    }
    result
}

/// Files and folders of a network place (Windows): downloaded once the pointer has left the app, and handed to where
/// they are dropped when the download is done
#[tauri::command]
async fn fs_drag_out_remote(
    window: tauri::WebviewWindow,
    files: drag_out::RemoteFiles,
    drag_id: Option<String>,
    drag_image: Option<drag_out::DragImageArg>,
) -> FsResult<drag_out::RemoteEnd> {
    let app = tauri::Manager::app_handle(&window).clone();
    let result = drag_out::start_remote(window, files, drag_id, drag_image).await;
    trace("fs_drag_out_remote", &result);
    if result.as_ref().is_err_and(|e| e.code != "aborted") {
        diagnostics::record(&app, "drag-failed", 0);
    }
    result
}

#[tauri::command]
async fn fs_drag_out_deferred(
    items: Vec<drag_out::DeferredDragItem>,
    drag_id: Option<String>,
    shadow_style: Option<serde_json::Value>,
) -> FsResult<Vec<String>> {
    let result = drag_out::start_deferred(items, drag_id, shadow_style).await;
    trace("fs_drag_out_deferred", &result);
    result
}

/// コピー・切り取りしたファイルを、OS のクリップボードへ書く（他のアプリに貼り付けられる）。
/// `op` は copy か move。`token` は、書いたものの印（貼り付けのとき、まだ自分が書いたままかを確認する）。Windows・Linux だけ
#[tauri::command]
async fn clipboard_set_files(app: tauri::AppHandle, paths: Vec<String>, op: String, token: String) -> FsResult<()> {
    clipboard::set_files(&app, paths, op == "move", token).await
}

/// クリップボードに、アプリが書いた印がまだあるか（あればその印）。他でコピーし直した・対応しない OS なら null
#[tauri::command]
async fn clipboard_token(app: tauri::AppHandle) -> FsResult<Option<String>> {
    clipboard::token(&app).await
}

/// クリップボードに、貼り付けられる文字・画像があるか（中身は読まない）。Windows・Linux だけ
#[tauri::command]
async fn clipboard_peek(app: tauri::AppHandle) -> FsResult<clipboard::Peek> {
    clipboard::peek(&app).await
}

/// Pinohub Share のゴミ箱の操作（`server` はサーバーの `/disnans` の URL）
#[tauri::command]
async fn share_trash(server: String, call: pinohub_share::TrashCall) -> FsResult<serde_json::Value> {
    pinohub_share::send(&server, call).await
}

/// ファイル操作を作業として登録し、更新の前に中止して片付けを待つようにする
fn register_operations(app: &tauri::AppHandle) -> work::Operations {
    let operations = work::Operations::default();
    let handle = app.clone();
    operations.set_register(move |kind| {
        let work = handle.update_restart().begin(kind);
        // Android は、アプリを離れても操作が続くように、前景サービスも動かす
        #[cfg(target_os = "android")]
        let work = (work, tauri_plugin_fixplor_storage::ForegroundOperation::start());
        Box::new(work)
    });
    let interrupted = operations.clone();
    app.update_restart().on_interrupt(move |_app| {
        // プラグインが待つのは 10 秒まで。Android はアプリが動き続けるので、中断の後はまた操作できる
        if interrupted.interrupt(std::time::Duration::from_secs(8), cfg!(target_os = "android")) {
            Ok(())
        } else {
            Err("a file operation did not stop in time".into())
        }
    });
    operations
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// Restarts this process with arguments that are all text, when a path among them is not UTF-8 (`fs::textual_args`).
/// Comes back if there is nothing to change, or if it could not be restarted
#[cfg(target_os = "linux")]
fn restart_with_textual_args() {
    use std::os::unix::process::CommandExt;
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let (Some(args), Ok(exe)) = (fs::textual_args(&args), std::env::current_exe()) else { return };
    let e = std::process::Command::new(exe).args(args).exec();
    eprintln!("Fixplor: could not restart with the folder as a URL: {e}");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before anything reads the arguments: the running instance gets them as text
    #[cfg(target_os = "linux")]
    restart_with_textual_args();
    // Set first, before threads and WebView processes
    #[cfg(target_os = "linux")]
    other_apps::set_webview_env();
    let context = tauri::generate_context!();
    // Before anything keeps a path of the data folder: what Fixplor manages moves into its `app/`
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let not_moved = data::move_into_app(&context.config().identifier);
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let not_moved: Option<&'static str> = None;
    // Held while this process runs: nothing moves under it
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let _in_use = data::hold();
    // Desktop: move the data to the unified folder before anything reads it (the window-state plugin reads
    // its file as it starts). Android does this in setup, where the app's folders are known
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let early = data::prepare_desktop(&context.config().identifier);
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let early: Option<data::Prepared> = None;
    let window_state = early.as_ref().and_then(|p| p.locations.window_state.clone());
    let logs = early.as_ref().map(|p| p.locations.logs.clone());
    let builder = tauri::Builder::default().manage(video_sound::KeptVideoSound::default());
    // 2 回目の起動は、先に動いているほうに渡す。別のウィンドウは同じプロセスで開く。
    #[cfg(any(windows, target_os = "linux"))]
    let builder = builder
        .with_single_instance_args(desktop::second_launch)
        .manage(desktop::LaunchFolders::default())
        .plugin(tauri_plugin_autostart::Builder::new().args([desktop::HIDDEN_ARG]).build())
        // 開発者 CLI（`3pino-works dev fixplor`）。ウィンドウは開かない
        .plugin(tauri_plugin_dev::init("fixplor"));
    let builder = builder
        .setup(move |app| {
            use tauri::Manager;
            // Old versions hold this lock too, so it stays in the old data folder
            #[cfg(any(windows, target_os = "linux"))]
            if !desktop::claim_instance(&app.path().app_data_dir()?)? {
                // 単一インスタンスの通知が届かず、先に起動したほうが動いている（別の D-Bus セッションなど）
                eprintln!("Fixplor: すでに起動しています");
                std::process::exit(0);
            }
            #[cfg(target_os = "android")]
            let prepared = Some(data::prepare_android(app.path().app_data_dir()?, app.path().app_cache_dir()?));
            #[cfg(not(target_os = "android"))]
            let prepared = early;
            // After the instance lock: a second start removes nothing of what the versions before left
            let prepared = prepared.map(|mut prepared| {
                prepared.remove_old(&app_paths::old::process_env);
                prepared
            });
            let (locations, events) = prepared.map(|p| (p.locations, p.events)).unzip();
            if let Some(locations) = &locations {
                app.manage(locations.clone());
            }
            diagnostics::record(app.handle(), "native-startup", 0);
            if let Some(event) = not_moved {
                diagnostics::record(app.handle(), event, 0);
            }
            for (event, detail) in events.into_iter().flatten() {
                diagnostics::record(app.handle(), event, detail);
            }
            if let Ok(dnd_out) = webdav::commands::dnd_out_root(app.handle()) {
                std::thread::spawn(move || {
                    webdav::commands::clean_temp(&dnd_out, std::time::Duration::from_secs(24 * 60 * 60));
                });
            }
            let pins = locations.as_ref().map(|l| l.pins.clone());
            // Where the credentials are kept (dav-creds.json, not encrypted)
            let cred_file = locations.as_ref().map(|l| l.creds.clone());
            let config = std::sync::Arc::new(settings::SettingsFile::new(locations.as_ref().map(|l| l.settings.clone())));
            let creds = webdav::secret::Creds::new(std::sync::Arc::new(webdav::filestore::FileStore::load(cred_file)));
            let (conns, jobs, puts) = webdav::commands::state(creds, webdav::pin::Pins::load(pins));
            let operations = register_operations(app.handle());
            #[cfg(target_os = "android")]
            webdav::commands::set_temp_root(app.path().app_cache_dir()?.join("fixplor-dav"));
            let edits = locations.as_ref().map(|l| edits::Edits::new(app.handle().clone(), l.edits.clone(), l.edits.with_file_name("edits-old"), conns.clone(), config.clone()));
            if let Some(edits) = &edits {
                app.manage(edits.clone());
            }
            app.manage(conns);
            app.manage(jobs.with_work(operations.clone()));
            app.manage(puts);
            app.manage(operations);
            // 前の版で開いたコピーを写してから、一時のファイルのうち古いものを消す（開いている最中のものは、消さない長さ）
            std::thread::spawn(move || {
                let temp = webdav::commands::temp_root();
                if let Some(edits) = edits {
                    edits.start(&temp);
                }
                webdav::commands::clean_temp(&temp, std::time::Duration::from_secs(24 * 60 * 60));
            });
            // 待ち受けるのは、ネットワークの場所の動画を最初に開いたとき
            #[cfg(target_os = "linux")]
            app.manage(media_relay::Relay::default());
            app.manage(Searches::default());
            app.manage(watch::Watching::default());
            // Where the system may clear them: the temporary folder on Windows (Storage Sense and Disk Cleanup empty
            // it), the cache folder elsewhere
            let thumbnails = if cfg!(windows) { std::env::temp_dir().join("fixplor-thumbnails") } else { app.path().app_cache_dir()?.join("thumbnails") };
            let thumbnails = std::sync::Arc::new(thumbs::Thumbs::new(thumbnails));
            app.manage(thumbnails.clone());
            std::thread::spawn(move || thumbnails.sweep_local());
            // フォルダのインデックス。まだ無ければ、以前の場所のものを読む。起動したらすぐ、保存が古ければ裏で作り直す
            let index = std::sync::Arc::new(fs::dirindex::DirIndex::load_from(
                locations.as_ref().map(|l| l.index.clone()),
                locations.as_ref().map(|l| l.index_old.clone()),
            ));
            // 初めて作るときは、ホームを先に読んで、読めた分から探せるようにする
            index.set_priority(dirs::home_dir().into_iter().collect());
            // Beside the index of the drives. Stays empty except on Windows
            let wsl = std::sync::Arc::new(fs::wsl_index::WslIndex::load(locations.as_ref().map(|l| l.index.with_file_name("wsl-index.txt"))));
            let ignore_file = std::sync::Arc::new(settings::IndexIgnoreFile(locations.as_ref().map(|l| l.index_ignore.clone())));
            // ログイン時は画面を作らないため、索引を始める前に保存済みの除外設定を読む。
            #[cfg(any(windows, target_os = "linux"))]
            {
                if let Some(ignore) = ignore_file.read(&config) {
                    index.configure(&ignore);
                    wsl.configure(&ignore);
                }
                // Changes of the file from outside reach the windows
                let (handle, store) = (app.handle().clone(), config.clone());
                config.watch(move || settings::notify(&handle, &store));
            }
            app.manage(ignore_file);
            app.manage(config);
            app.manage(index.clone());
            wsl.refresh();
            app.manage(wsl);
            // ネットワークの場所のインデックス。場所ごとのファイルを置くフォルダは、前の 1 つのファイルの名前から作る（前のファイルは消す。作成し直せる）
            let network_old = locations.as_ref().map(|l| l.network_index.clone());
            if let Some(old) = &network_old {
                let _ = std::fs::remove_file(old);
            }
            app.manage(netindex::new(app.handle().clone(), network_old.map(|old| old.with_extension(""))));
            fs::dirindex::spawn_background(&index);
            #[cfg(any(windows, target_os = "linux"))]
            desktop::setup(app);
            Ok(())
        })
        .on_window_event(|window, event| {
            use tauri::Manager;
            let Some(watching) = window.try_state::<watch::Watching>() else { return };
            match event {
                tauri::WindowEvent::Destroyed => watching.close(window.label()),
                // A minimized window shows nothing, yet its webview still reports itself visible. The screen asks
                // again when the window comes to the front
                tauri::WindowEvent::Resized(_) if window.is_minimized().unwrap_or(false) => watching.pause(window.label()),
                _ => {}
            }
        })
        .register_asynchronous_uri_scheme_protocol("fixdav", |ctx, request, responder| {
            use tauri::Manager;
            let conns = ctx.app_handle().state::<webdav::commands::Conns>().inner().clone();
            tauri::async_runtime::spawn(async move {
                let range = request.headers().get("range").and_then(|v| v.to_str().ok()).map(str::to_string);
                let r = webdav::proxy::serve(&conns, request.method().as_str(), request.uri().path(), range.as_deref()).await;
                let mut b = tauri::http::Response::builder().status(r.status);
                for (k, v) in r.headers {
                    b = b.header(k, v);
                }
                if let Ok(resp) = b.body(r.body) {
                    responder.respond(resp);
                }
            });
        })
        .register_asynchronous_uri_scheme_protocol("fixthumb", |ctx, request, responder| {
            use tauri::Manager;
            let conns = ctx.app_handle().state::<webdav::commands::Conns>().inner().clone();
            let thumbs = ctx.app_handle().state::<std::sync::Arc<thumbs::Thumbs>>().inner().clone();
            tauri::async_runtime::spawn(async move {
                let uri = request.uri();
                let r = thumbs.serve(&conns, request.method().as_str(), uri.path(), uri.query()).await;
                let mut b = tauri::http::Response::builder().status(r.status);
                for (k, v) in r.headers {
                    b = b.header(k, v);
                }
                if let Ok(resp) = b.body(r.body) {
                    responder.respond(resp);
                }
            });
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_pinohub::init())
        .plugin(diagnostics::plugin(logs))
        // デバイスの事実（OS・デスクトップか・Android か）。fixplor はアプリごとの方針を持たないので capabilities は null
        .with_platform(PLATFORM_GLOBAL, &PlatformInfo::detect())
        // Windows: no process starts once a sign-out or shutdown begins (it would show a dialog that holds it up)
        .with_session_end();
    // PC は、テーマのファイルを、一覧のファイルと同じ開き方で開く
    let theme = tauri_plugin_theme::Builder::new("fixplor");
    #[cfg(not(target_os = "android"))]
    let theme = theme.opener(|app, path| other_apps::open_file(app, path.to_path_buf()).map_err(|e| e.message));
    let builder = builder.plugin(theme.build());
    // Android の全ファイルへのアクセス（確認）と、Shizuku を通して付ける「直す」
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_fixplor_storage::init()).plugin(tauri_plugin_shizuku::init());
    // 設定ファイルと、共有ストレージの .3pino-works/fixplor/ のコピーを、同じ内容にする
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_shared_settings::init());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_apk_updater::init());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_haptics::init());
    let builder = builder.with_updater();
    // メインのウィンドウは、前に終わったときの大きさ・位置・最大化で開く（デスクトップだけ）。「新しいウィンドウで開く」のウィンドウは覚えない
    let builder = match window_state {
        Some(path) => builder.with_window_state_at(path),
        None => builder.with_window_state(),
    };
    builder
        // Saving, quitting and restarting for an update (placed after the window-state plugin)
        .plugin(tauri_plugin_update_restart::init("fixplor"))
        // Windows: a quick click on the tab bar (the title bar) must not stop later window drags. Workaround for
        // tauri-apps/tao#1470; remove once a tao with tauri-apps/tao#1472 is used
        .with_window_drag_fix()
        .invoke_handler(tauri::generate_handler![
            tauri_kit::commands::open_devtools,
            fs_list,
            watch::fs_watch,
            watch::fs_unnoticed,
            thumbs::thumbs_forget,
            thumbs::thumbs_keep,
            fs_stat,
            fs_move_streams,
            fs_put_zone,
            fs_link_dir,
            fs_create_shortcut,
            fs_mkdir,
            fs_write,
            fs_move,
            fs_move_many,
            fs_copy,
            fs_copy_many,
            fs_drives_without_trash,
            fs_trash,
            fs_trash_many,
            fs_app_icon,
            fs_archive_compress,
            fs_archive_extract,
            fs_grep,
            fs_grep_lines,
            config_load,
            config_update,
            config_create,
            config_path,
            config_open,
            fs_os_trash_list,
            fs_os_trash_purge,
            fs_os_trash_restore,
            fs_os_trash_restore_many,
            fs_remove,
            fs_remove_many,
            fs_trash_list,
            fs_trash_restore,
            fs_trash_purge,
            fs_size,
            fs_size_live,
            fs_props,
            fs_hash,
            fs_search,
            fs_search_cancel,
            fs_which,
            fs_places,
            fs_start_dir,
            fs_path_variables,
            netindex::network_index_sync,
            netindex::network_index_refresh,
            netindex::network_index_suspend,
            netindex::network_index_forget,
            netindex::network_index_unshare,
            netindex::network_mounts,
            network_jump_search,
            #[cfg(any(windows, target_os = "linux"))]
            desktop::fs_launch_dirs,
            #[cfg(any(windows, target_os = "linux"))]
            desktop::autostart_enabled,
            #[cfg(any(windows, target_os = "linux"))]
            desktop::set_autostart,
            fs_open_with_list,
            fs_open_with,
            fs_open,
            #[cfg(target_os = "linux")]
            other_apps::open_link,
            #[cfg(target_os = "linux")]
            media_relay::media_open,
            #[cfg(target_os = "linux")]
            media_relay::media_close,
            video_sound::video_sound,
            video_sound::video_sound_set,
            fs_drag_out,
            fs_drag_out_remote,
            fs_drag_out_deferred,
            clipboard_set_files,
            clipboard_token,
            clipboard_peek,
            share_trash,
            exit_app,
            ftp::commands::ftp_list,
            fs_jump_search,
            fs_rank_name_search,
            fs_dir_index_status,
            fs_dir_index_defaults,
            fs_dir_index_ignore,
            fs_dir_index_save,
            fs_dir_index_configure,
            fs_ntfs_service_status,
            fs_ntfs_service_run,
            ftp::commands::ftp_stat,
            ftp::commands::ftp_check_cut,
            ftp::commands::ftp_mkdir,
            ftp::commands::ftp_put_open,
            ftp::commands::ftp_move,
            ftp::commands::ftp_copy,
            ftp::commands::ftp_remove,
            ftp::commands::ftp_size,
            ftp::commands::ftp_download,
            smbnet::commands::smbnet_list,
            smbnet::commands::smbnet_stat,
            smbnet::commands::smbnet_move_streams,
            smbnet::commands::smbnet_put_zone,
            smbnet::commands::smbnet_mkdir,
            smbnet::commands::smbnet_put_open,
            smbnet::commands::smbnet_move,
            smbnet::commands::smbnet_copy,
            smbnet::commands::smbnet_put_from,
            smbnet::commands::smbnet_remove,
            smbnet::commands::smbnet_size,
            smbnet::commands::smbnet_download,
            smbnet::commands::smbnet_put_local,
            smbnet::commands::smbnet_get_local,
            sftp::commands::sftp_list,
            sftp::commands::sftp_stat,
            sftp::commands::sftp_check_cut,
            sftp::commands::sftp_mkdir,
            sftp::commands::sftp_put_open,
            sftp::commands::sftp_move,
            sftp::commands::sftp_copy,
            sftp::commands::sftp_remove,
            sftp::commands::sftp_size,
            sftp::commands::sftp_download,
            webdav::commands::dav_list,
            webdav::commands::dav_stat,
            webdav::commands::dav_mkdir,
            webdav::commands::dav_put_open,
            webdav::commands::dav_put_chunk,
            webdav::commands::dav_put_finish,
            webdav::commands::dav_move,
            webdav::commands::dav_copy,
            webdav::commands::dav_remove,
            webdav::commands::dav_size,
            webdav::commands::dav_download,
            webdav::commands::dav_cancel,
            webdav::commands::net_dnd_put_local,
            netcopy::net_put_local,
            netcopy::net_put_from,
            netcopy::net_get_local,
            netsearch::net_search,
            netsearch::net_grep,
            netsearch::net_grep_lines,
            webdav::commands::dav_cred_info,
            webdav::commands::dav_cred_set,
            webdav::commands::dav_cred_all,
            webdav::commands::dav_cred_clear,
            webdav::commands::dav_cert_probe,
            webdav::commands::dav_pin_info,
            webdav::commands::dav_pin_set,
            webdav::commands::dav_pin_clear,
            edits::edits_open,
            edits::edits_apps,
            edits::edits_status,
            edits::edits_front,
            edits::edits_retry,
            edits::edits_send,
            edits::edits_save,
            edits::edits_discard,
            edits::edits_old,
            edits::edits_old_save,
            edits::edits_old_discard
        ])
        .build(context)
        .expect("Fixplor を起動できませんでした")
        .run(|_app, _event| {
            #[cfg(any(windows, target_os = "linux"))]
            if let tauri::RunEvent::ExitRequested { api, code: None, .. } = _event {
                use tauri::Manager;
                if desktop::has_tray(_app) {
                    api.prevent_exit();
                } else if let Some(edits) = _app.try_state::<edits::Edits>().filter(|e| e.busy()) {
                    // トレイが無ければ、開いて編集したファイルを送り終えてから終わる
                    api.prevent_exit();
                    edits.quit_when_idle();
                }
            }
        });
}
