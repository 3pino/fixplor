//! 登録した場所と、このデバイス・別の登録した場所との間で、ファイルを 1 つ運ぶ。
//! 中身は画面に通さず、Rust の中で少しずつ流す（大きいファイルも、全体をメモリに載せない）。
//!
//! 宛先には新しく作る（同名があれば `exists`）。一時の名前へ書き終えてから名前を付けるので、
//! 途中で失敗・中止しても、宛先に書きかけを残さず、元はそのまま。
//! SMB とこのデバイス・SMB どうしは、`smbnet` のコマンドが運ぶ（SMB どうしは、サーバーの中でコピーできる）

use crate::fs::{FsError, FsResult, Kind};
use crate::ftp::pool::Lease;
use crate::sftp::ops::staging_name;
use crate::webdav::commands::{reporter, run_stoppable, until_stopped, Conns, Jobs, Stop};
use crate::webdav::{Dav, DavEntry, Progress};
use bytes::Bytes;
use futures_util::future::{select, Either};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::State;
use tauri_plugin_update_restart::WorkKind;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Proto {
    Dav,
    Sftp,
    Ftp,
    Smbnet,
}

/// 登録した場所の中の 1 つのファイル（画面の `serverRef` と同じ形）
#[derive(Debug, Clone, serde::Deserialize)]
pub struct Remote {
    pub proto: Proto,
    pub place: String,
    pub base: String,
    pub path: String,
}

/// 読む側が、書く側より先に読んでおく数
const AHEAD: usize = 2;
const CHUNK: u64 = 256 * 1024;

pub(crate) enum Source {
    Local(tokio::fs::File, PathBuf, u64),
    Dav(Dav, String),
    Sftp(Arc<crate::sftp::pool::Conn>, String),
    Ftp(Lease, String),
    Smb(Arc<crate::smbnet::pool::Conn>, String),
}

impl Source {
    /// 中身を、先頭から順に `tx` へ渡す。受け取る側がやめたら、そこで終わる（理由は受け取る側が返す）
    pub(crate) async fn stream_to(self, tx: mpsc::Sender<Bytes>) -> FsResult<()> {
        match self {
            Source::Local(file, path, size) => send_local(file, &path, size, tx).await,
            Source::Dav(dav, path) => dav.stream_to(&path, tx).await,
            Source::Sftp(c, path) => crate::sftp::ops::stream_to(&c.sftp, &c.root, &path, tx).await,
            Source::Ftp(lease, path) => {
                let res = crate::ftp::ops::stream_to(&lease.conn, &path, tx).await;
                if res.is_ok() {
                    lease.release();
                }
                res
            }
            Source::Smb(c, path) => crate::smbnet::ops::stream_to(&c, &path, tx).await,
        }
    }
}

enum Sink {
    Dav(Dav),
    Sftp(Arc<crate::sftp::pool::Conn>),
    Ftp(Lease),
    Smb(Arc<crate::smbnet::pool::Conn>),
}

/// `size` は読むファイルの大きさ。読んでいる間に伸びた分は送らない
async fn send_local(mut file: tokio::fs::File, path: &Path, size: u64, tx: mpsc::Sender<Bytes>) -> FsResult<()> {
    let mut left = size;
    while left > 0 {
        let mut buf = vec![0u8; left.min(CHUNK) as usize];
        let n = file.read(&mut buf).await.map_err(|e| FsError::io(&e, path))?;
        if n == 0 {
            break;
        }
        buf.truncate(n);
        left -= n as u64;
        if tx.send(Bytes::from(buf)).await.is_err() {
            break;
        }
    }
    Ok(())
}

fn not_a_file() -> FsError {
    FsError::new("not_found", "ファイルではありません")
}

/// 読むファイルの大きさ。切れていた接続は、ここでつなぎ直される
async fn size_of(conns: &Conns, from: &Remote) -> FsResult<u64> {
    let (place, base) = (from.place.as_str(), from.base.as_str());
    match from.proto {
        Proto::Dav => {
            let entry = conns.dav(place, base).await?.stat(&from.path).await?;
            if entry.kind != Kind::File {
                return Err(not_a_file());
            }
            entry.size.ok_or_else(|| FsError::new("unsupported", "サーバーがファイルの大きさを返しません"))
        }
        Proto::Sftp => {
            crate::sftp::pool::with(conns, place, base, |c| {
                let path = from.path.clone();
                async move { crate::sftp::ops::file_size(&c.sftp, &c.root, &path).await }
            })
            .await
        }
        Proto::Ftp => {
            crate::ftp::pool::with(conns, place, base, |c| {
                let path = from.path.clone();
                async move { crate::ftp::ops::file_size(&c, &path).await }
            })
            .await
        }
        Proto::Smbnet => {
            let entry = crate::smbnet::pool::with(conns, place, base, |c| {
                let path = from.path.clone();
                async move { crate::smbnet::ops::stat(&c, &path).await }
            })
            .await?;
            if entry.kind != Kind::File {
                return Err(not_a_file());
            }
            Ok(entry.size.unwrap_or(0))
        }
    }
}

/// 同名があれば `exists`。大きいファイルを流し始める前に断る。切れていた接続は、ここでつなぎ直される
async fn ensure_free(conns: &Conns, to: &Remote) -> FsResult<()> {
    let (place, base) = (to.place.as_str(), to.base.as_str());
    let found = match to.proto {
        Proto::Dav => conns.dav(place, base).await?.stat(&to.path).await,
        Proto::Sftp => {
            crate::sftp::pool::with(conns, place, base, |c| {
                let path = to.path.clone();
                async move { crate::sftp::ops::stat(&c.sftp, &c.root, &path).await }
            })
            .await
        }
        Proto::Ftp => {
            crate::ftp::pool::with(conns, place, base, |c| {
                let path = to.path.clone();
                async move { crate::ftp::ops::stat(&c, &path).await }
            })
            .await
        }
        Proto::Smbnet => {
            crate::smbnet::pool::with(conns, place, base, |c| {
                let path = to.path.clone();
                async move { crate::smbnet::ops::stat(&c, &path).await }
            })
            .await
        }
    };
    match found {
        Ok(_) => Err(FsError::new("exists", "同じ名前があります")),
        Err(e) if e.code == "not_found" => Ok(()),
        Err(e) => Err(e),
    }
}

pub(crate) async fn open_source(conns: &Conns, from: &Remote) -> FsResult<Source> {
    let (place, base, path) = (from.place.as_str(), from.base.as_str(), from.path.clone());
    Ok(match from.proto {
        Proto::Dav => Source::Dav(conns.dav(place, base).await?, path),
        Proto::Sftp => Source::Sftp(crate::sftp::pool::session(conns, place, base).await?, path),
        Proto::Ftp => Source::Ftp(crate::ftp::pool::lease(conns, place, base, false).await?, path),
        Proto::Smbnet => Source::Smb(crate::smbnet::pool::session(conns, place, base).await?, path),
    })
}

async fn open_sink(conns: &Conns, to: &Remote) -> FsResult<Sink> {
    let (place, base) = (to.place.as_str(), to.base.as_str());
    Ok(match to.proto {
        Proto::Dav => Sink::Dav(conns.dav(place, base).await?),
        Proto::Sftp => Sink::Sftp(crate::sftp::pool::session(conns, place, base).await?),
        Proto::Ftp => Sink::Ftp(crate::ftp::pool::lease(conns, place, base, false).await?),
        Proto::Smbnet => Sink::Smb(crate::smbnet::pool::session(conns, place, base).await?),
    })
}

/// `rx` の中身を、`to` に新しく作る。`size` に足りないまま `rx` が閉じたら、書きかけを残さず失敗にする
async fn write_remote(conns: &Conns, sink: Sink, to: &Remote, size: u64, rx: mpsc::Receiver<Bytes>, progress: Option<Progress>) -> FsResult<DavEntry> {
    match sink {
        Sink::Dav(dav) => write_dav(&dav, &to.path, size, rx, progress).await,
        Sink::Sftp(c) => crate::sftp::ops::put_stream(&c.sftp, &c.root, &to.path, size, None, rx, progress).await,
        Sink::Ftp(lease) => {
            crate::ftp::ops::put_stream(lease, conns.clone(), to.place.clone(), to.base.clone(), to.path.clone(), size, None, rx, progress).await
        }
        Sink::Smb(c) => {
            let res = crate::smbnet::ops::put_stream(&c, &to.path, size, None, rx, progress).await;
            if res.as_ref().is_err_and(crate::smbnet::pool::should_forget) {
                conns.smbnet.forget(&to.place, &c);
            }
            res
        }
    }
}

/// 一時の名前へ送ってから、名前を付ける。途中で切れた送信の内容を残すサーバーがあるので、失敗したら一時のファイルを消す
pub(crate) async fn write_dav(dav: &Dav, rel: &str, size: u64, rx: mpsc::Receiver<Bytes>, progress: Option<Progress>) -> FsResult<DavEntry> {
    // `.part` という名前を拒否するサーバー（Nextcloud）があるので、使わない
    let tmp = format!("{}.tmp", staging_name(rel).trim_end_matches(".part"));
    let body = futures_util::stream::unfold((rx, 0u64), move |(mut rx, done)| {
        let progress = progress.clone();
        async move {
            let chunk = rx.recv().await?;
            let done = done + chunk.len() as u64;
            if let Some(p) = &progress {
                p(done, size);
            }
            Some((Ok::<Bytes, std::convert::Infallible>(chunk), (rx, done)))
        }
    });
    let written = async {
        let sent = dav.put_body(&tmp, size, reqwest::Body::wrap_stream(body), None).await?;
        if sent.size.is_some_and(|n| n != size) {
            return Err(FsError::new("io", "送信が途中で止まりました"));
        }
        dav.mv(&tmp, rel, false).await
    }
    .await;
    if written.is_err() {
        let _ = dav.remove(&tmp).await;
    }
    written
}

/// 途中で失敗・中止したときに、書きかけのファイルを消す
struct Part(Option<PathBuf>);

impl Drop for Part {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// `rx` の中身を、このデバイスの `dest` に新しく作る。`size` に足りないまま `rx` が閉じたら、書きかけを残さず失敗にする
pub(crate) async fn write_local(dest: &Path, size: u64, mut rx: mpsc::Receiver<Bytes>, progress: Option<Progress>) -> FsResult<crate::fs::Entry> {
    // 大きいファイルを受け取り始める前に断る
    if std::fs::symlink_metadata(dest).is_ok() {
        return Err(FsError::new("exists", format!("同じ名前があります: {}", dest.display())));
    }
    let tmp = crate::fs::write_temp_for(dest)?;
    let io = |e: std::io::Error| FsError::io(&e, dest);
    // `out` より先に宣言する（後で落ちるので、閉じてから消せる）
    let mut part = Part(None);
    let mut out = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&tmp).await.map_err(io)?;
    part.0 = Some(tmp.clone());
    let mut done = 0u64;
    while let Some(chunk) = rx.recv().await {
        out.write_all(&chunk).await.map_err(io)?;
        done += chunk.len() as u64;
        if let Some(p) = &progress {
            p(done, size);
        }
    }
    if done != size {
        return Err(FsError::new("io", "受け取りが途中で止まりました"));
    }
    out.sync_all().await.map_err(io)?;
    drop(out);
    let entry = crate::fs::commit_new(&tmp, dest)?;
    part.0 = None;
    Ok(entry)
}

/// 読む側と書く側を同時に進める。読む側が失敗したら、書く側の「途中で止まりました」より、その理由を返す。
/// 中止されたら、読む側は途中でやめ、書く側は書きかけを消して終わる
async fn pipe<T>(stop: Stop, read: impl Future<Output = FsResult<()>>, write: impl Future<Output = FsResult<T>>) -> FsResult<T> {
    let read = async {
        match select(stop, Box::pin(read)).await {
            Either::Left(_) => Ok(()),
            Either::Right((r, _)) => r,
        }
    };
    let (read, written) = futures_util::join!(read, write);
    written.map_err(|e| read.err().unwrap_or(e))
}

/// このデバイスのファイルを、`to` に新しく作る
pub async fn put_local(conns: &Conns, src: &Path, to: &Remote, stop: Stop, progress: Option<Progress>) -> FsResult<DavEntry> {
    let file = tokio::fs::File::open(src).await.map_err(|e| FsError::io(&e, src))?;
    let meta = file.metadata().await.map_err(|e| FsError::io(&e, src))?;
    if meta.is_dir() {
        return Err(FsError::new("is_dir", "ファイルではありません"));
    }
    ensure_free(conns, to).await?;
    let sink = open_sink(conns, to).await?;
    let (tx, rx) = mpsc::channel(AHEAD);
    let rx = until_stopped(stop.clone(), rx);
    pipe(stop, Source::Local(file, src.to_path_buf(), meta.len()).stream_to(tx), write_remote(conns, sink, to, meta.len(), rx, progress)).await
}

/// 登録した場所のファイルを、別の登録した場所の `to` に新しく作る
pub async fn put_from(conns: &Conns, from: &Remote, to: &Remote, stop: Stop, progress: Option<Progress>) -> FsResult<DavEntry> {
    let size = size_of(conns, from).await?;
    ensure_free(conns, to).await?;
    // FTP は、置き場所ごとに同時の接続数に限りがある。両側の接続を借りるときは置き場所の順に借りる（反対向きのコピーと待ち合わない）
    let (source, sink) = if from.proto == Proto::Ftp && to.proto == Proto::Ftp && to.place < from.place {
        let sink = open_sink(conns, to).await?;
        (open_source(conns, from).await?, sink)
    } else {
        let source = open_source(conns, from).await?;
        (source, open_sink(conns, to).await?)
    };
    let (tx, rx) = mpsc::channel(AHEAD);
    let rx = until_stopped(stop.clone(), rx);
    pipe(stop, source.stream_to(tx), write_remote(conns, sink, to, size, rx, progress)).await
}

/// 登録した場所のファイルを、このデバイスの `dest` に新しく作る
pub async fn get_local(conns: &Conns, from: &Remote, dest: &Path, stop: Stop, progress: Option<Progress>) -> FsResult<crate::fs::Entry> {
    let size = size_of(conns, from).await?;
    let source = open_source(conns, from).await?;
    let (tx, rx) = mpsc::channel(AHEAD);
    let rx = until_stopped(stop.clone(), rx);
    pipe(stop, source.stream_to(tx), write_local(dest, size, rx, progress)).await
}

/// このデバイスのファイル（`local` は OS の絶対パス）を、`to` に新しく作る
#[tauri::command]
pub async fn net_put_local(app: tauri::AppHandle, conns: State<'_, Conns>, jobs: State<'_, Jobs>, to: Remote, local: String, job: Option<String>) -> FsResult<DavEntry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let src = crate::fs::abs(&local)?;
    let progress = reporter(app, job.clone());
    run_stoppable(&jobs, job.as_deref(), |stop| put_local(&conns, &src, &to, stop, progress)).await
}

/// 別の登録した場所のファイル（`from`）を、`to` に新しく作る
#[tauri::command]
pub async fn net_put_from(app: tauri::AppHandle, conns: State<'_, Conns>, jobs: State<'_, Jobs>, to: Remote, from: Remote, job: Option<String>) -> FsResult<DavEntry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let progress = reporter(app, job.clone());
    run_stoppable(&jobs, job.as_deref(), |stop| put_from(&conns, &from, &to, stop, progress)).await
}

/// `from` のファイルを、このデバイスの `dest`（OS の絶対パス）に新しく作る
#[tauri::command]
pub async fn net_get_local(
    app: tauri::AppHandle,
    conns: State<'_, Conns>,
    jobs: State<'_, Jobs>,
    index: State<'_, Arc<crate::fs::dirindex::DirIndex>>,
    from: Remote,
    dest: String,
    job: Option<String>,
) -> FsResult<crate::fs::Entry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let dest = crate::fs::abs(&dest)?;
    let progress = reporter(app, job.clone());
    let entry = run_stoppable(&jobs, job.as_deref(), |stop| get_local(&conns, &from, &dest, stop, progress)).await?;
    index.changed(&dest);
    Ok(entry)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::webdav::build_client;
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};

    /// `chunks` を渡したあと閉じた、読む側
    fn fed(chunks: &[&[u8]]) -> mpsc::Receiver<Bytes> {
        let (tx, rx) = mpsc::channel(chunks.len().max(1));
        for chunk in chunks {
            tx.try_send(Bytes::copy_from_slice(chunk)).unwrap();
        }
        rx
    }

    async fn server(answers: &[(&str, u16)]) -> (MockServer, Dav) {
        let server = MockServer::start().await;
        for &(verb, status) in answers {
            Mock::given(method(verb)).respond_with(ResponseTemplate::new(status)).mount(&server).await;
        }
        let dav = Dav::new(build_client(), &format!("{}/dav", server.uri())).unwrap();
        (server, dav)
    }

    async fn sent(server: &MockServer) -> Vec<(String, String)> {
        server.received_requests().await.unwrap().iter().map(|r| (r.method.as_str().to_string(), r.url.path().to_string())).collect()
    }

    #[tokio::test]
    async fn a_dav_upload_that_fails_removes_its_temporary_file() {
        // 送信が断られる・名前を付ける直前に同名ができる
        for (answers, code) in [(&[("PUT", 507), ("DELETE", 204)][..], "no_space"), (&[("PUT", 201), ("MOVE", 412), ("DELETE", 204)][..], "exists")] {
            let (server, dav) = server(answers).await;
            let e = write_dav(&dav, "docs/a.bin", 6, fed(&[b"abc", b"def"]), None).await.unwrap_err();
            assert_eq!(e.code, code);
            let log = sent(&server).await;
            let tmp = &log.iter().find(|(verb, _)| verb == "PUT").unwrap().1;
            assert!(tmp.starts_with("/dav/docs/.fixplor-") && tmp.ends_with(".tmp"), "{tmp}");
            assert!(log.contains(&("DELETE".to_string(), tmp.clone())), "{log:?}");
        }
    }

    #[tokio::test]
    async fn a_dav_upload_of_a_source_that_ends_early_gets_no_name() {
        let (server, dav) = server(&[("PUT", 201), ("DELETE", 204)]).await;
        assert!(write_dav(&dav, "a.bin", 10, fed(&[b"abc"]), None).await.is_err());
        let log = sent(&server).await;
        assert!(log.iter().any(|(verb, _)| verb == "DELETE"), "{log:?}");
        assert!(!log.iter().any(|(verb, _)| verb == "MOVE"), "{log:?}");
    }

    #[tokio::test]
    async fn receiving_leaves_nothing_unless_the_whole_file_came() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("a.bin");
        assert!(write_local(&dest, 10, fed(&[b"abc"]), None).await.is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        write_local(&dest, 6, fed(&[b"abc", b"def"]), None).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"abcdef");
        // 同名があれば断り、そのまま
        assert_eq!(write_local(&dest, 3, fed(&[b"xyz"]), None).await.unwrap_err().code, "exists");
        assert_eq!(std::fs::read(&dest).unwrap(), b"abcdef");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
