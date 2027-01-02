//! SMB（アプリの中で話すもの）の Tauri コマンド（`smbnet_*`）。引数は、SFTP の `sftp_*` と同じ。
//! 書き込みの続き（`dav_put_chunk`・`dav_put_finish`）と中止（`dav_cancel`）は、WebDAV のコマンドが受ける（job の名前で見つける）。

use super::ops;
use super::pool::{session, should_forget, with};
use crate::fs::{FsError, FsResult};
use crate::thumbs::Thumbs;
use crate::watch::Watching;
use crate::webdav::commands::{download_dest, reporter, run_job, run_stoppable, settle, stop_signal, until_stopped, working, Conns, Jobs, Puts, Stop};
use crate::webdav::DavEntry;
use std::future::Future;
use tauri::State;
use tauri_plugin_update_restart::WorkKind;

#[tauri::command]
pub async fn smbnet_list(conns: State<'_, Conns>, index: State<'_, crate::netindex::Shared>, thumbs: State<'_, std::sync::Arc<Thumbs>>, place: String, base: String, path: String) -> FsResult<Vec<DavEntry>> {
    let entries = with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::list(&c, &path, false).await }
    })
    .await?;
    index.opened(&place, &base, &path, &entries);
    thumbs.listed(&place, &base, &path, || entries.iter().map(Into::into).collect());
    Ok(entries)
}

/// Hidden entries included, as a copy sees them
#[cfg(windows)]
pub async fn entries(conns: &Conns, place: &str, base: &str, path: &str) -> FsResult<Vec<DavEntry>> {
    with(conns, place, base, |c| {
        let path = path.to_string();
        async move { ops::list(&c, &path, false).await }
    })
    .await
}

/// One file to `to`, which does not exist yet
#[cfg(windows)]
pub async fn fetch(conns: &Conns, place: &str, base: &str, path: &str, to: &std::path::Path, progress: Option<crate::webdav::Progress>) -> FsResult<()> {
    with(conns, place, base, |c| {
        let (path, to, progress) = (path.to_string(), to.to_path_buf(), progress.clone());
        async move { ops::download(&c, &path, &to, progress).await }
    })
    .await
}

pub async fn index_list(conns: &Conns, place: &str, base: &str, path: &str) -> FsResult<Vec<DavEntry>> {
    with(conns, place, base, |c| {
        let path = path.to_string();
        async move { ops::list(&c, &path, true).await }
    })
    .await
}

#[tauri::command]
pub async fn smbnet_move_streams(conns: State<'_, Conns>, place: String, base: String, path: String) -> FsResult<Option<Vec<u8>>> {
    with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::move_streams(&c, &path).await }
    }).await
}

#[tauri::command]
pub async fn smbnet_put_zone(conns: State<'_, Conns>, place: String, base: String, path: String, data: Vec<u8>) -> FsResult<()> {
    with(&conns, &place, &base, |c| {
        let (path, data) = (path.clone(), data.clone());
        async move { ops::put_zone(&c, &path, &data).await }
    }).await
}

#[tauri::command]
pub async fn smbnet_stat(conns: State<'_, Conns>, place: String, base: String, path: String) -> FsResult<DavEntry> {
    with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::stat(&c, &path).await }
    })
    .await
}

#[tauri::command]
pub async fn smbnet_mkdir(conns: State<'_, Conns>, place: String, base: String, path: String) -> FsResult<DavEntry> {
    with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::mkdir(&c, &path).await }
    })
    .await
}

/// 書き込みの開始（`dav_put_open` と同じ。中身は、`dav_put_chunk` で順に送り、`dav_put_finish` で終える）
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn smbnet_put_open(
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
    let smbnet = conns.smbnet.clone();
    let stop = stop_signal(&jobs, Some(&job));
    let rx = until_stopped(stop.clone(), rx);
    let task = tokio::spawn(working(work, settle(stop, async move {
        let res = ops::put_stream(&conn, &path, size, if_match, rx, progress).await;
        if let Err(ref e) = res {
            if super::pool::should_forget(e) {
                smbnet.forget(&place, &conn);
            }
        }
        res
    })));
    puts.insert(&job, tx, task);
    Ok(())
}

/// A copy or move that stops and removes what it made by itself. Unlike `run_stoppable`, there is no limit on how long
/// removing takes as a whole (a large folder takes long); only a server that stops answering is given up (`Job::bounded`)
async fn run_transfer<T, Fut: Future<Output = FsResult<T>>>(jobs: &Jobs, job: Option<&str>, work: impl FnOnce(Stop) -> Fut) -> FsResult<T> {
    let r = work(stop_signal(jobs, job)).await;
    if let Some(id) = job {
        jobs.done(id);
    }
    r
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn smbnet_move(app: tauri::AppHandle, conns: State<'_, Conns>, jobs: State<'_, Jobs>, watching: State<'_, Watching>, place: String, base: String, from: String, to: String, overwrite: Option<bool>, job: Option<String>) -> FsResult<DavEntry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    watching.release(&place, &from).await;
    watching.release(&place, &to).await;
    let progress = reporter(app, job.clone());
    run_transfer(&jobs, job.as_deref(), |stop| {
        with(&conns, &place, &base, move |c| {
            let (from, to, stop, progress) = (from.clone(), to.clone(), stop.clone(), progress.clone());
            async move { ops::mv(&c, &from, &to, overwrite.unwrap_or(false), stop, progress).await }
        })
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn smbnet_copy(app: tauri::AppHandle, conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, from: String, to: String, overwrite: Option<bool>, job: Option<String>) -> FsResult<DavEntry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let progress = reporter(app, job.clone());
    run_transfer(&jobs, job.as_deref(), |stop| {
        with(&conns, &place, &base, move |c| {
            let (from, to, stop, progress) = (from.clone(), to.clone(), stop.clone(), progress.clone());
            async move { ops::copy(&c, &from, &to, overwrite.unwrap_or(false), stop, progress).await }
        })
    })
    .await
}

/// Copies a file of another place (`from_*`) to `path`, which must not exist
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn smbnet_put_from(
    app: tauri::AppHandle,
    conns: State<'_, Conns>,
    jobs: State<'_, Jobs>,
    place: String,
    base: String,
    path: String,
    from_place: String,
    from_base: String,
    from_path: String,
    job: Option<String>,
) -> FsResult<DavEntry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let progress = reporter(app, job.clone());
    let (conns, from_place, from_base) = (&*conns, &from_place, &from_base);
    run_transfer(&jobs, job.as_deref(), |stop| {
        with(conns, &place, &base, move |c| {
            let (from_path, path, stop, progress) = (from_path.clone(), path.clone(), stop.clone(), progress.clone());
            async move {
                let source = session(conns, from_place, from_base).await?;
                let res = ops::copy_between(&source, &from_path, &c, &path, stop, progress).await;
                // Which of the two connections broke is not told. `with` drops the other one
                if res.as_ref().is_err_and(should_forget) {
                    conns.smbnet.forget(from_place, &source);
                }
                res
            }
        })
    })
    .await
}

/// 完全に削除する（元に戻せない）
#[tauri::command]
pub async fn smbnet_remove(conns: State<'_, Conns>, jobs: State<'_, Jobs>, watching: State<'_, Watching>, place: String, base: String, path: String, expect_kind: Option<crate::fs::Kind>) -> FsResult<()> {
    let _work = jobs.start_work(WorkKind::Files)?;
    watching.release(&place, &path).await;
    with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move {
            match expect_kind {
                Some(kind) => ops::remove_empty(&c, &path, kind == crate::fs::Kind::Dir).await,
                None => ops::remove(&c, &path).await,
            }
        }
    })
    .await
}

#[derive(serde::Serialize)]
pub struct SmbSize {
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub partial: bool,
}

#[tauri::command]
pub async fn smbnet_size(conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, path: String, job: Option<String>) -> FsResult<SmbSize> {
    let work = with(&conns, &place, &base, |c| {
        let path = path.clone();
        async move { ops::size(&c, &path).await }
    });
    let (size, files, dirs, partial) = run_job(&jobs, job.as_deref(), work).await?;
    Ok(SmbSize { size, files, dirs, partial })
}

/// このデバイスのファイル（`local` は OS の絶対パス）を、SMB の `path` へ書く（新しく作る。同名があれば `exists`）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn smbnet_put_local(app: tauri::AppHandle, conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, path: String, local: String, job: Option<String>) -> FsResult<DavEntry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let src = crate::fs::abs(&local)?;
    let progress = reporter(app, job.clone());
    // Stopped from the inside: dropping it would leave the unfinished file on the server
    run_stoppable(&jobs, job.as_deref(), |stop| {
        with(&conns, &place, &base, move |c| {
            let (path, src, stop, progress) = (path.clone(), src.clone(), stop.clone(), progress.clone());
            async move { ops::put_local(&c, &path, &src, stop, progress).await }
        })
    })
    .await
}

/// SMB のファイルを、このデバイスの `dest`（OS の絶対パス）へ新しく受け取る（同名があれば `exists`）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn smbnet_get_local(
    app: tauri::AppHandle,
    conns: State<'_, Conns>,
    jobs: State<'_, Jobs>,
    index: State<'_, std::sync::Arc<crate::fs::dirindex::DirIndex>>,
    place: String,
    base: String,
    path: String,
    dest: String,
    job: Option<String>,
) -> FsResult<crate::fs::Entry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let dest = crate::fs::abs(&dest)?;
    let progress = reporter(app, job.clone());
    let entry = run_job(&jobs, job.as_deref(), with(&conns, &place, &base, |c| {
        let (path, dest, progress) = (path.clone(), dest.clone(), progress.clone());
        async move { ops::get_local(&c, &path, &dest, progress).await }
    }))
    .await?;
    index.changed(&dest);
    Ok(entry)
}

/// ファイルを、このデバイスの一時のフォルダへ受け取って、その絶対パスを返す
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn smbnet_download(app: tauri::AppHandle, conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, path: String, job: Option<String>, dnd_cache: Option<bool>) -> FsResult<String> {
    let name = path.rsplit('/').next().filter(|n| !n.is_empty()).ok_or_else(|| FsError::new("invalid", "ファイルを指していません"))?.to_string();
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let for_dnd = dnd_cache.unwrap_or(false);
    let dest = download_dest(&app, &name, for_dnd)?;
    let progress = reporter(app, job.clone());
    let out = dest.clone();
    if let Err(err) = run_job(&jobs, job.as_deref(), with(&conns, &place, &base, |c| {
        let (path, out, progress) = (path.clone(), out.clone(), progress.clone());
        async move { ops::download(&c, &path, &out, progress).await }
    }))
    .await
    {
        crate::webdav::commands::cleanup_download_dest(&dest, for_dnd);
        return Err(err);
    }
    Ok(crate::fs::name::wire(&dest))
}
