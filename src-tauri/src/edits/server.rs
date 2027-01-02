//! 開いたファイルの送信先（4 方式）への操作。版の確認・受け取り・置き換え。

use crate::fs::{FsError, FsResult, Kind};
use crate::webdav::commands::{aborted, until_stopped, Conns, Stop};
use crate::webdav::{DavEntry, Progress};
use bytes::Bytes;
use futures_util::future::{select, BoxFuture, Either};
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::Path;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc::{channel, Sender};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Proto {
    Dav,
    Sftp,
    Ftp,
    Smbnet,
}

/// コピーを戻す先の場所
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub proto: Proto,
    pub place: String,
    pub base: String,
}

/// サーバーのファイルの版（ETag か、更新日時と大きさ）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Version {
    pub tag: String,
    /// 書くたびに必ず変わる版。偽なら、同じ版でも中身を読んで比べる
    pub strong: bool,
}

pub trait Server: Send + Sync {
    /// None: 無い
    fn stat<'a>(&'a self, target: &'a Target, path: &'a str) -> BoxFuture<'a, FsResult<Option<Version>>>;
    /// `dest` は、まだ無いファイル
    fn fetch<'a>(&'a self, target: &'a Target, path: &'a str, dest: &'a Path, progress: Option<Progress>) -> BoxFuture<'a, FsResult<()>>;
    /// `over` があれば、その版のファイルを置き換える（変わっていれば `precondition`）。無ければ新しく作る（同じ名前があれば `exists`）
    fn put<'a>(&'a self, target: &'a Target, path: &'a str, src: &'a Path, over: Option<&'a Version>, progress: Option<Progress>, stop: Stop) -> BoxFuture<'a, FsResult<Version>>;
}

fn version_of(proto: Proto, e: &DavEntry) -> Version {
    match (proto, &e.etag) {
        // Windows の時刻は 100 ナノ秒の刻みで持たれ、ここではミリ秒まで使う
        (Proto::Smbnet, Some(tag)) => Version { tag: tag.clone(), strong: true },
        (Proto::Dav, Some(tag)) if !tag.starts_with("W/") => Version { tag: tag.trim_matches('"').to_string(), strong: true },
        // SFTP は秒、FTP は分までの時刻のことがある
        (_, tag) => Version { tag: tag.clone().unwrap_or_else(|| format!("{}-{}", e.modified.unwrap_or(0), e.size.unwrap_or(0))), strong: false },
    }
}

/// `feed` で流しながら `take` で送る。送る側が先に終わったら（本文を読み切らずに断られたなど）、流す側を待たない
async fn piped<T>(feed: impl Future<Output = FsResult<()>>, take: impl Future<Output = FsResult<T>>) -> FsResult<T> {
    match select(Box::pin(take), Box::pin(feed)).await {
        Either::Left((r, _)) => r,
        Either::Right((fed, take)) => {
            // 読めなかったときも、送る側に片付けさせてから、読めなかった理由を返す
            let r = take.await;
            fed?;
            r
        }
    }
}

/// WebDAV の通信の失敗（送っている途中の切断など）。つながったときに送り直す
fn lost_connection(mut e: FsError) -> FsError {
    if e.code == "io" {
        e.code = "offline";
    }
    e
}

/// `src` を順に `tx` へ流す。受け取る側が先に終わったら、やめる（理由は受け取る側が返す）
async fn feed(src: &Path, tx: Sender<Bytes>, progress: Option<Progress>) -> FsResult<()> {
    let mut file = tokio::fs::File::open(src).await.map_err(|e| FsError::io(&e, src))?;
    let total = file.metadata().await.map_err(|e| FsError::io(&e, src))?.len();
    let mut buf = vec![0u8; 256 * 1024];
    let mut done = 0u64;
    loop {
        let n = file.read(&mut buf).await.map_err(|e| FsError::io(&e, src))?;
        if n == 0 || tx.send(Bytes::copy_from_slice(&buf[..n])).await.is_err() {
            return Ok(());
        }
        done += n as u64;
        if let Some(p) = &progress {
            p(done, total.max(done));
        }
    }
}

async fn stoppable<T>(stop: Stop, work: impl Future<Output = FsResult<T>>) -> FsResult<T> {
    match select(stop, Box::pin(work)).await {
        Either::Left(_) => Err(aborted()),
        Either::Right((r, _)) => r,
    }
}

fn changed() -> FsError {
    FsError::new("precondition", "読んだあとに、相手のファイルが変わっています")
}

/// 書き終えた一時のファイルで置き換える直前の確認
fn check(over: Option<&Version>, now: Option<&Version>) -> FsResult<()> {
    match (over, now) {
        (None, Some(_)) => Err(FsError::new("exists", "同じ名前があります")),
        (Some(want), now) if now != Some(want) => Err(changed()),
        _ => Ok(()),
    }
}

/// 登録した場所への接続
pub struct Network(pub Conns);

impl Network {
    async fn entry(&self, t: &Target, path: &str) -> FsResult<DavEntry> {
        let (conns, place, base) = (&self.0, t.place.as_str(), t.base.as_str());
        match t.proto {
            Proto::Dav => conns.dav(place, base).await?.stat(path).await.map_err(lost_connection),
            Proto::Sftp => crate::sftp::pool::with(conns, place, base, |c| async move { crate::sftp::ops::stat(&c.sftp, &c.root, path).await }).await,
            Proto::Ftp => crate::ftp::pool::with(conns, place, base, |c| async move { crate::ftp::ops::stat(&c, path).await }).await,
            Proto::Smbnet => crate::smbnet::pool::with(conns, place, base, |c| async move { crate::smbnet::ops::stat(&c, path).await }).await,
        }
    }

    async fn version(&self, t: &Target, path: &str) -> FsResult<Option<Version>> {
        match self.entry(t, path).await {
            Ok(e) if e.kind == Kind::Dir => Err(FsError::new("is_dir", "同じ名前のフォルダがあります")),
            Ok(e) => Ok(Some(version_of(t.proto, &e))),
            Err(e) if e.code == "not_found" => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn download(&self, t: &Target, path: &str, dest: &Path, progress: Option<Progress>) -> FsResult<()> {
        let (conns, place, base) = (&self.0, t.place.as_str(), t.base.as_str());
        match t.proto {
            Proto::Dav => conns.dav(place, base).await?.download(path, dest, progress).await,
            Proto::Sftp => {
                crate::sftp::pool::with(conns, place, base, |c| {
                    let progress = progress.clone();
                    async move { crate::sftp::ops::download(&c.sftp, &c.root, path, dest, progress).await }
                })
                .await
            }
            Proto::Ftp => {
                crate::ftp::pool::with(conns, place, base, |c| {
                    let progress = progress.clone();
                    async move { crate::ftp::ops::download(&c, path, dest, progress).await }
                })
                .await
            }
            Proto::Smbnet => {
                crate::smbnet::pool::with(conns, place, base, |c| {
                    let progress = progress.clone();
                    async move { crate::smbnet::ops::download(&c, path, dest, progress).await }
                })
                .await
            }
        }
    }

    async fn upload(&self, t: &Target, path: &str, src: &Path, over: Option<&Version>, progress: Option<Progress>, stop: Stop) -> FsResult<Version> {
        let (conns, place, base) = (&self.0, t.place.as_str(), t.base.as_str());
        let size = tokio::fs::metadata(src).await.map_err(|e| FsError::io(&e, src))?.len();
        match t.proto {
            Proto::Dav => {
                let dav = conns.dav(place, base).await?;
                let (tx, rx) = channel::<Bytes>(2);
                let body = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|c| (Ok::<_, std::convert::Infallible>(c), rx)) });
                // 版が弱いときは、版を指定できない。中身を比べた後に他の人が書いていないか、送る直前にも聞く
                if let Some(want) = over.filter(|v| !v.strong) {
                    if self.version(t, path).await?.is_none_or(|now| now.tag != want.tag) {
                        return Err(changed());
                    }
                }
                let if_match = over.map(|v| if v.strong { v.tag.clone() } else { "*".to_string() });
                let put = stoppable(stop, dav.put_body_tagged(path, size, reqwest::Body::wrap_stream(body), if_match.as_deref()));
                let put = async { put.await.map_err(lost_connection) };
                let (entry, written) = piped(feed(src, tx, progress), put).await?;
                let mut version = version_of(t.proto, &entry);
                // 書いた後に聞いた版は、他の人が続けて書いたものかもしれない。書いた返事の版と同じときだけ、版で見分ける
                version.strong &= written.is_some_and(|tag| tag.trim_matches('"') == version.tag);
                Ok(version)
            }
            Proto::Smbnet => {
                let (entry, written) = crate::smbnet::pool::with(conns, place, base, |c| {
                    let (stop, progress) = (stop.clone(), progress.clone());
                    async move {
                        let (tx, rx) = channel::<Bytes>(2);
                        let rx = until_stopped(stop.clone(), rx);
                        let put = crate::smbnet::ops::put_stream_tagged(&c, path, size, over.map(|v| v.tag.clone()), rx, None);
                        piped(feed(src, tx, progress), crate::webdav::commands::settle(stop, put)).await
                    }
                })
                .await?;
                let mut version = version_of(t.proto, &entry);
                // 付け替えた後に聞いた版は、他の人が続けて書いたものかもしれない。書いた版と同じときだけ、版で見分ける
                version.strong &= written == Some(version.tag.clone());
                Ok(version)
            }
            Proto::Sftp => {
                crate::sftp::pool::with(conns, place, base, |c| {
                    let (stop, progress) = (stop.clone(), progress.clone());
                    async move {
                        use crate::sftp::ops;
                        // リンクを置き換えると、リンクが普通のファイルになる。書く先は、リンクの先
                        let (root, rel) = match over {
                            Some(_) => ops::link_target(&c.sftp, &c.root, path).await?,
                            None => (c.root.clone(), path.to_string()),
                        };
                        let tmp = ops::staging_name(&rel);
                        let (tx, rx) = channel::<Bytes>(2);
                        let rx = until_stopped(stop.clone(), rx);
                        let put = ops::put_stream(&c.sftp, &root, &tmp, size, None, rx, None);
                        piped(feed(src, tx, progress), crate::webdav::commands::settle(stop, put)).await?;
                        let done = async {
                            let now = match ops::stat(&c.sftp, &root, &rel).await {
                                Ok(e) => Some(version_of(Proto::Sftp, &e)),
                                Err(e) if e.code == "not_found" => None,
                                Err(e) => return Err(e),
                            };
                            check(over, now.as_ref())?;
                            match over {
                                Some(_) => ops::replace(&c.sftp, &root, &tmp, &rel).await,
                                // 確認の直後に同じ名前ができても、上書きしない
                                None => ops::rename_new(&c.sftp, &root, &tmp, &rel).await,
                            }
                        }
                        .await;
                        if let Err(e) = done {
                            ops::discard(&c.sftp, &root, &tmp).await;
                            return Err(e);
                        }
                        Ok(version_of(Proto::Sftp, &ops::stat(&c.sftp, &root, &rel).await?))
                    }
                })
                .await
            }
            Proto::Ftp => {
                crate::ftp::pool::with(conns, place, base, |c| {
                    let (stop, progress) = (stop.clone(), progress.clone());
                    async move {
                        use crate::ftp::ops;
                        let tmp = ops::reserve(&c, path).await?;
                        if let Err(e) = stoppable(stop, ops::upload_to(&c, &tmp, src, progress)).await {
                            // 途中で止めた転送の接続は使い回さない。書きかけは、別の接続で消す
                            c.broken.store(true, std::sync::atomic::Ordering::Relaxed);
                            let _ = crate::ftp::pool::with(conns, place, base, |c| {
                                let tmp = tmp.clone();
                                async move {
                                    ops::discard_upload(&c, &tmp).await;
                                    Ok(())
                                }
                            })
                            .await;
                            return Err(e);
                        }
                        let done = async {
                            let now = match ops::stat(&c, path).await {
                                Ok(e) => Some(version_of(Proto::Ftp, &e)),
                                Err(e) if e.code == "not_found" => None,
                                Err(e) => return Err(e),
                            };
                            check(over, now.as_ref())?;
                            ops::replace(&c, &tmp, path).await
                        }
                        .await;
                        if let Err(e) = done {
                            ops::discard_upload(&c, &tmp).await;
                            return Err(e);
                        }
                        Ok(version_of(Proto::Ftp, &ops::stat(&c, path).await?))
                    }
                })
                .await
            }
        }
    }
}

impl Server for Network {
    fn stat<'a>(&'a self, target: &'a Target, path: &'a str) -> BoxFuture<'a, FsResult<Option<Version>>> {
        Box::pin(self.version(target, path))
    }

    fn fetch<'a>(&'a self, target: &'a Target, path: &'a str, dest: &'a Path, progress: Option<Progress>) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(self.download(target, path, dest, progress))
    }

    fn put<'a>(&'a self, target: &'a Target, path: &'a str, src: &'a Path, over: Option<&'a Version>, progress: Option<Progress>, stop: Stop) -> BoxFuture<'a, FsResult<Version>> {
        Box::pin(self.upload(target, path, src, over, progress, stop))
    }
}
