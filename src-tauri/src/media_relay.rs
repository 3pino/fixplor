//! ネットワークの場所の動画を、Linux で再生するための中継。WebKitGTK は、動画を GStreamer で再生するので、独自のスキーム
//! （`fixdav`）を読めない。そこで、同じ中身を、このデバイスの中だけの HTTP（127.0.0.1）で渡す。中身は `webdav::proxy` で
//! 読む（保管してある資格情報と、証明書の固定を使う）。全体はメモリに載せず、分けて読んで送る。
//!
//! 他のプログラムやサイトに読ませないために:
//! - 127.0.0.1 だけで待ち受ける。最初の動画を開くまで、待ち受けない。
//! - 動画を開くたびに、推測できない URL を作り、その 1 ファイルだけを読めるようにする。閉じたら忘れる。
//! - GET と HEAD だけ。Host は、この中継のアドレスのみ（DNS リバインディング対策）。CORS のヘッダーは返さないので、
//!   Web ページは応答を読めない。

use crate::fs::{FsError, FsResult};
use crate::webdav::{commands::Conns, proxy};
use bytes::Bytes;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Empty, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::{self, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::collections::VecDeque;
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, OnceCell, Semaphore};

/// 中身を読む URL（`fixdav` スキーム）の、パスの前の部分（画面の `davProxyUrl` が作る）
const PREFIX: &str = "fixdav://localhost";
/// 最初に読む量。応答を早く始められるように小さくする
const FIRST_PART: u64 = 256 * 1024;
/// 続きを読む量
const PART: u64 = 4 * 1024 * 1024;
/// 覚えておく URL の数（閉じ忘れても、増え続けないように）
const MAX_FILES: usize = 16;
const MAX_CONNECTIONS: usize = 16;

type Body = UnsyncBoxBody<Bytes, io::Error>;

#[derive(Clone, Default)]
pub struct Relay(Arc<Shared>);

#[derive(Default)]
struct Shared {
    /// (URL のランダムな部分, `webdav::proxy` に渡すパス)。古いものから捨てる
    files: Mutex<VecDeque<(String, String)>>,
    port: OnceCell<u16>,
}

impl Shared {
    fn path_of(&self, token: &str) -> Option<String> {
        self.files.lock().unwrap().iter().find(|(t, _)| t == token).map(|(_, p)| p.clone())
    }
}

fn random_token() -> io::Result<String> {
    use std::io::Read;
    let mut b = [0u8; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut b)?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

impl Relay {
    /// `fixdav` の URL の中身を読める、この中継の URL を作る
    pub async fn open(&self, conns: &Conns, url: &str) -> FsResult<String> {
        let path = url.strip_prefix(PREFIX).filter(|p| p.starts_with('/')).ok_or_else(|| FsError::new("invalid", "URL が正しくありません"))?;
        let path = path.split(['?', '#']).next().unwrap_or(path).to_string();
        let port = self.0.port.get_or_try_init(|| start(self.0.clone(), conns.clone())).await.map_err(|e| FsError::new("io", e.to_string()))?;
        let token = random_token().map_err(|e| FsError::new("io", e.to_string()))?;
        let mut files = self.0.files.lock().unwrap();
        if files.len() >= MAX_FILES {
            files.pop_front();
        }
        files.push_back((token.clone(), path));
        Ok(format!("http://127.0.0.1:{port}/{token}"))
    }

    /// `open` で作った URL を忘れる。送っている途中のものも、次の区切りで止まる
    pub fn close(&self, url: &str) {
        let token = url.rsplit('/').next().unwrap_or("");
        self.0.files.lock().unwrap().retain(|(t, _)| t != token);
    }
}

async fn start(shared: Arc<Shared>, conns: Conns) -> io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    tokio::spawn(accept(listener, shared, conns, format!("127.0.0.1:{port}")));
    Ok(port)
}

async fn accept(listener: TcpListener, shared: Arc<Shared>, conns: Conns, host: String) {
    let limit = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            // ファイル記述子の不足などで失敗し続けるときに、空回りしない
            tokio::time::sleep(Duration::from_millis(200)).await;
            continue;
        };
        let Ok(permit) = limit.clone().try_acquire_owned() else { continue };
        let (shared, conns, host) = (shared.clone(), conns.clone(), host.clone());
        tokio::spawn(async move {
            let service = service_fn(move |request| {
                let (shared, conns, host) = (shared.clone(), conns.clone(), host.clone());
                async move { Ok::<_, std::convert::Infallible>(answer(shared, conns, &host, request).await) }
            });
            let _ = http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(10)).serve_connection(TokioIo::new(stream), service).await;
            drop(permit);
        });
    }
}

fn empty() -> Body {
    Empty::<Bytes>::new().map_err(|never| match never {}).boxed_unsync()
}

fn status(code: StatusCode) -> Response<Body> {
    let mut r = Response::new(empty());
    *r.status_mut() = code;
    r
}

/// `bytes=a-b` か `bytes=a-`。それ以外（末尾からの指定・複数の範囲）は、範囲の指定が無いものとして扱う
fn parse_range(v: &str) -> Option<(u64, Option<u64>)> {
    let (a, b) = v.strip_prefix("bytes=")?.split_once('-')?;
    let start: u64 = a.parse().ok()?;
    let end = if b.is_empty() { None } else { Some(b.parse().ok().filter(|e| *e >= start)?) };
    Some((start, end))
}

/// `bytes a-b/total` の (a, b, total)
fn parse_content_range(v: &str) -> Option<(u64, u64, u64)> {
    let (range, total) = v.strip_prefix("bytes ")?.split_once('/')?;
    let (a, b) = range.split_once('-')?;
    Some((a.parse().ok()?, b.parse().ok()?, total.parse().ok()?))
}

fn header_of<'a>(r: &'a proxy::ProxyResponse, name: &str) -> Option<&'a str> {
    r.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

async fn answer(shared: Arc<Shared>, conns: Conns, host: &str, request: Request<Incoming>) -> Response<Body> {
    if request.headers().get(header::HOST).and_then(|v| v.to_str().ok()) != Some(host) {
        return status(StatusCode::FORBIDDEN);
    }
    let head = *request.method() == Method::HEAD;
    if !head && *request.method() != Method::GET {
        return status(StatusCode::METHOD_NOT_ALLOWED);
    }
    let token = request.uri().path().trim_start_matches('/').to_string();
    let Some(path) = shared.path_of(&token) else { return status(StatusCode::NOT_FOUND) };
    let range = request.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(parse_range);
    let (start, wanted_end) = range.unwrap_or((0, None));

    // 最初の区切りを読むと、全体の大きさが分かる
    let first_end = wanted_end.unwrap_or(u64::MAX).min(start.saturating_add(if head { 1 } else { FIRST_PART }) - 1);
    let first = proxy::serve(&conns, "GET", &path, Some(&format!("bytes={start}-{first_end}"))).await;
    if first.status != 206 {
        let code = if first.status == 200 { StatusCode::BAD_GATEWAY } else { StatusCode::from_u16(first.status).unwrap_or(StatusCode::BAD_GATEWAY) };
        return status(code);
    }
    let Some((a, _, total)) = header_of(&first, "content-range").and_then(parse_content_range) else { return status(StatusCode::BAD_GATEWAY) };
    if a != start || total == 0 {
        return status(StatusCode::BAD_GATEWAY);
    }
    let end = wanted_end.unwrap_or(u64::MAX).min(total - 1);
    let length = end - start + 1;
    let content_type = header_of(&first, "content-type").unwrap_or("application/octet-stream").to_string();

    let body = if head { empty() } else { stream(shared, conns, token, path, first.body, start, end) };
    let mut r = Response::new(body);
    let h = r.headers_mut();
    let value = |s: String| HeaderValue::from_str(&s).unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    h.insert(header::CONTENT_TYPE, value(content_type));
    h.insert(header::CONTENT_LENGTH, value(length.to_string()));
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if range.is_some() {
        h.insert(header::CONTENT_RANGE, value(format!("bytes {start}-{end}/{total}")));
        *r.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    r
}

/// `start`〜`end` を、区切りごとに読んで送る。受け手が閉じたら（移動・位置の変更・閉じる）読むのをやめる
fn stream(shared: Arc<Shared>, conns: Conns, token: String, path: String, mut first: Vec<u8>, start: u64, end: u64) -> Body {
    let (tx, rx) = mpsc::channel::<io::Result<Bytes>>(1);
    tokio::spawn(async move {
        let mut next = start;
        loop {
            first.truncate(usize::try_from(end - next + 1).unwrap_or(usize::MAX));
            next += first.len() as u64;
            if tx.send(Ok(Bytes::from(first))).await.is_err() || next > end || shared.path_of(&token).is_none() {
                return;
            }
            let part = proxy::serve(&conns, "GET", &path, Some(&format!("bytes={next}-{}", end.min(next + PART - 1)))).await;
            // 頼んだ位置からの応答でなければ、中身がずれる
            let from = header_of(&part, "content-range").and_then(parse_content_range).map(|(a, _, _)| a);
            if part.status != 206 || part.body.is_empty() || from != Some(next) {
                // 長さを告げてあるので、途中で打ち切ると、受け手は失敗と分かる
                let _ = tx.send(Err(io::Error::other(format!("read failed: {}", part.status)))).await;
                return;
            }
            first = part.body;
        }
    });
    let chunks = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|chunk| (chunk.map(Frame::data), rx)) });
    StreamBody::new(chunks).boxed_unsync()
}

#[tauri::command]
pub async fn media_open(relay: tauri::State<'_, Relay>, conns: tauri::State<'_, Conns>, url: String) -> FsResult<String> {
    relay.open(&conns, &url).await
}

#[tauri::command]
pub fn media_close(relay: tauri::State<'_, Relay>, url: String) {
    relay.close(&url);
}

#[cfg(test)]
mod tests;
