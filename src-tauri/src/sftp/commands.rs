//! SFTP の Tauri コマンド（`sftp_*`）。画面（`src/lib/fs/webdav.ts`）が、WebDAV の `dav_*` と同じ引数で呼ぶ。
//! 書き込みの続き（`dav_put_chunk`・`dav_put_finish`）と中止（`dav_cancel`）は、WebDAV のコマンドが受ける（job の名前で見つける）。

use super::ops;
use super::pool::{session, with};
use crate::fs::{FsError, FsResult};
use crate::webdav::commands::{download_dest, reporter, run_job, run_stoppable, settle, stop_signal, until_stopped, working, Conns, Jobs, Puts};
use crate::webdav::DavEntry;
use tauri::State;
use tauri_plugin_update_restart::WorkKind;

#[tauri::command]
pub async fn sftp_list(conns: State<'_, Conns>, index: State<'_, crate::netindex::Shared>, place: String, base: String, path: String) -> FsResult<Vec<DavEntry>> {
    let entries = with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::list(&c.sftp, &c.root, &path, false).await }
    })
    .await?;
    index.opened(&place, &base, &path, &entries);
    Ok(entries)
}

/// A folder's entries for the drag-out: links followed and hidden entries included, as a copy sees them
#[cfg(windows)]
pub async fn entries(conns: &Conns, place: &str, base: &str, path: &str) -> FsResult<Vec<DavEntry>> {
    with(conns, place, base, |c| {
        let path = path.to_string();
        async move { ops::list(&c.sftp, &c.root, &path, false).await }
    })
    .await
}

/// One file to `to`, which does not exist yet (the drag-out)
#[cfg(windows)]
pub async fn fetch(conns: &Conns, place: &str, base: &str, path: &str, to: &std::path::Path, progress: Option<crate::webdav::Progress>) -> FsResult<()> {
    let conn = session(conns, place, base).await?;
    ops::download(&conn.sftp, &conn.root, path, to, progress).await
}

/// A listing for the jump index of the network places (`netindex`)
pub async fn index_list(conns: &Conns, place: &str, base: &str, path: &str) -> FsResult<Vec<DavEntry>> {
    with(conns, place, base, |c| {
        let path = path.to_string();
        async move { ops::list(&c.sftp, &c.root, &path, true).await }
    })
    .await
}

#[tauri::command]
pub async fn sftp_check_cut(conns: State<'_, Conns>, place: String, base: String, path: String) -> FsResult<()> {
    with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::check_cut(&c.sftp, &c.root, &path).await }
    }).await
}

#[tauri::command]
pub async fn sftp_stat(conns: State<'_, Conns>, place: String, base: String, path: String) -> FsResult<DavEntry> {
    with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::stat(&c.sftp, &c.root, &path).await }
    })
    .await
}

#[tauri::command]
pub async fn sftp_mkdir(conns: State<'_, Conns>, place: String, base: String, path: String) -> FsResult<DavEntry> {
    with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::mkdir(&c.sftp, &c.root, &path).await }
    })
    .await
}

/// 書き込みの開始（`dav_put_open` と同じ。中身は、`dav_put_chunk` で順に送り、`dav_put_finish` で終える）
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sftp_put_open(
    app: tauri::AppHandle,
    conns: State<'_, Conns>,
    jobs: State<'_, Jobs>,
    puts: State<'_, Puts>,
    place: String,
    base: String,
    path: String,
    size: u64,
    if_match: Option<String>,
    job: String,
) -> FsResult<()> {
    let work = jobs.start_work(WorkKind::Transfer)?;
    let conn = session(&conns, &place, &base).await?;
    let progress = reporter(app, Some(job.clone()));
    let (tx, rx) = tokio::sync::mpsc::channel::<bytes::Bytes>(2);
    let stop = stop_signal(&jobs, Some(&job));
    let rx = until_stopped(stop.clone(), rx);
    let task = tokio::spawn(working(work, settle(stop, async move { ops::put_stream(&conn.sftp, &conn.root, &path, size, if_match, rx, progress).await })));
    puts.insert(&job, tx, task);
    Ok(())
}

#[tauri::command]
pub async fn sftp_move(conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, from: String, to: String, overwrite: Option<bool>) -> FsResult<DavEntry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    with(&conns, &place, &base, |c| {
        let (from, to) = (from.clone(), to.clone());
        async move { ops::mv(&c.sftp, &c.root, &from, &to, overwrite.unwrap_or(false)).await }
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sftp_copy(conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, from: String, to: String, overwrite: Option<bool>, job: Option<String>) -> FsResult<DavEntry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    run_stoppable(&jobs, job.as_deref(), |stop| {
        with(&conns, &place, &base, move |c| {
            let (from, to, stop) = (from.clone(), to.clone(), stop.clone());
            async move { ops::copy(&c.sftp, &c.root, &from, &to, overwrite.unwrap_or(false), stop).await }
        })
    })
    .await
}

/// 完全に削除する（元に戻せない）
#[tauri::command]
pub async fn sftp_remove(conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, path: String, expect_kind: Option<crate::fs::Kind>) -> FsResult<()> {
    let _work = jobs.start_work(WorkKind::Files)?;
    with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move {
            match expect_kind {
                Some(kind) => ops::remove_empty(&c.sftp, &c.root, &path, kind == crate::fs::Kind::Dir).await,
                None => ops::remove(&c.sftp, &c.root, &path).await,
            }
        }
    })
    .await
}

#[derive(serde::Serialize)]
pub struct SftpSize {
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub partial: bool,
}

#[tauri::command]
pub async fn sftp_size(conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, path: String, job: Option<String>) -> FsResult<SftpSize> {
    let work = with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::size(&c.sftp, &c.root, &path).await }
    });
    let (size, files, dirs, partial) = run_job(&jobs, job.as_deref(), work).await?;
    Ok(SftpSize { size, files, dirs, partial })
}

/// ファイルを、このデバイスの一時のフォルダへ受け取って、その絶対パスを返す（開くため）
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sftp_download(app: tauri::AppHandle, conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, path: String, job: Option<String>, dnd_cache: Option<bool>) -> FsResult<String> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let conn = session(&conns, &place, &base).await?;
    let name = path.rsplit('/').next().filter(|n| !n.is_empty()).ok_or_else(|| FsError::new("invalid", "ファイルを指していません"))?.to_string();
    let for_dnd = dnd_cache.unwrap_or(false);
    let dest = download_dest(&app, &name, for_dnd)?;
    let progress = reporter(app, job.clone());
    let out = dest.clone();
    if let Err(err) = run_job(&jobs, job.as_deref(), async move { ops::download(&conn.sftp, &conn.root, &path, &out, progress).await }).await {
        crate::webdav::commands::cleanup_download_dest(&dest, for_dnd);
        return Err(err);
    }
    Ok(crate::fs::name::wire(&dest))
}
