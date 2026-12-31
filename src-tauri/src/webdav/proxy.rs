//! 表示（画像・PDF）の中継。WebView は、資格情報の要る置き場所の中身を `<img>` や `fetch` では読めない
//! （認証のヘッダーを付けられない・サーバーの CORS に頼れない・証明書の扱いが Rust と違う）ので、
//! 独自のスキーム（`fixdav://localhost/…`、Windows と Android は `http://fixdav.localhost/…`）を Rust が受けて、
//! 保管してある資格情報つきで取りに行く。置き場所の中身を WebView の自由な通信にはしない（GET と HEAD だけ）。
//!
//! URL の形: `/{置き場所の id}/{接続先の URL}/{パス}` の全体を 1 つの部品として符号化したもの
//! （id・接続先・パスの各段は、その中でさらに符号化されている）。`?` 以降（更新日時など）は無視する。
//! Range は、そのまま渡す（PDF は、要る分だけ読める）。ただし、動画と音声の終わりの無い範囲は、`MEDIA_PART` ずつ答える。
//! メモリに載せる大きさの上限は `PROXY_MAX`。

use super::commands::Conns;
use crate::fs::FsError;
use percent_encoding::percent_decode_str;

/// 1 回の応答として、メモリに載せてよい大きさ（超えたら 413）
pub const PROXY_MAX: u64 = 256 * 1024 * 1024;

/// 動画と音声のプレイヤー（Windows・Android の WebView）は、終わりの無い範囲（`bytes=N-`）で読む。そのまま返すと、
/// 数 GB の動画の残り全部をメモリに載せることになるので、この大きさずつ 206 で答える（プレイヤーは、続きを読み直す）
pub const MEDIA_PART: u64 = 4 * 1024 * 1024;

/// 終わりの無い範囲（`bytes=N-`）の、始める位置
fn open_start(range: Option<&str>) -> Option<u64> {
    range?.trim().strip_prefix("bytes=")?.strip_suffix('-')?.parse().ok()
}

/// 名前が動画・音声のファイルを `bytes=N-` で読んでいるなら、始める位置
fn media_start(rel: &str, range: Option<&str>) -> Option<u64> {
    let ext = rel.rsplit_once('.')?.1.to_ascii_lowercase();
    if !matches!(ext.as_str(), "mp4" | "m4v" | "webm" | "mov" | "ogv" | "mkv" | "avi" | "mp3" | "m4a" | "flac" | "wav" | "ogg" | "opus" | "aac") {
        return None;
    }
    open_start(range)
}

/// サーバーの返す種類が動画・音声か（名前では分からない `.3gp`・`.wmv` など）
fn is_media_type(content_type: &str) -> bool {
    let t = content_type.trim().to_ascii_lowercase();
    t.starts_with("video/") || t.starts_with("audio/")
}

/// `bytes a-b/total` の (a, b, total)。total は `*` のこともある
fn content_range(v: &str) -> Option<(u64, u64, &str)> {
    let (range, total) = v.strip_prefix("bytes ")?.split_once('/')?;
    let (a, b) = range.split_once('-')?;
    let (a, b) = (a.parse().ok()?, b.parse().ok()?);
    (a <= b).then_some((a, b, total))
}

pub struct ProxyResponse {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

/// WebView（別のオリジン）から読めるようにする。Range の読みに要る応答のヘッダーも見せる
fn cors(mut headers: Vec<(&'static str, String)>) -> Vec<(&'static str, String)> {
    headers.push(("Access-Control-Allow-Origin", "*".into()));
    headers.push(("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS".into()));
    headers.push(("Access-Control-Allow-Headers", "Range".into()));
    headers.push(("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges, Content-Type".into()));
    headers
}

fn plain(status: u16, text: &str) -> ProxyResponse {
    ProxyResponse { status, headers: cors(vec![("Content-Type", "text/plain; charset=utf-8".into())]), body: text.as_bytes().to_vec() }
}

fn status_of(e: &FsError) -> u16 {
    match e.code {
        "auth" => 401,
        "denied" => 403,
        "not_found" | "not_dir" => 404,
        "invalid" => 400,
        "too_large" => 413,
        "offline" | "tls" | "cert_changed" | "cert_expired" => 502,
        _ => 500,
    }
}

/// URL のパス部分を、(置き場所の id, 接続先, 接続先からの相対パス) に分ける
pub fn parse_path(uri_path: &str) -> Option<(String, String, String)> {
    let whole = percent_decode_str(uri_path.trim_start_matches('/')).decode_utf8().ok()?;
    let mut parts = whole.split('/');
    let dec = |s: &str| percent_decode_str(s).decode_utf8().ok().map(|c| c.into_owned());
    let place = dec(parts.next()?)?;
    let base = dec(parts.next()?)?;
    let rel = parts.map(dec).collect::<Option<Vec<_>>>()?.join("/");
    if place.is_empty() || base.is_empty() {
        return None;
    }
    Some((place, base, rel))
}

/// WebDAV 以外の、Rust で読む置き場所の種類
#[derive(Clone, Copy, PartialEq, Eq)]
enum Remote {
    Sftp,
    Ftp,
    Smb,
    Local,
}

/// A file of this device whose name is not UTF-8. The `asset` protocol of Tauri opens the text of the URL as it is, so
/// it would read another file; this one turns the marks back into the bytes (`fs::name`). Only such names are read here
fn local_file(wire: &str) -> crate::fs::FsResult<(std::path::PathBuf, u64)> {
    if !crate::fs::name::is_escaped(wire) {
        return Err(FsError::new("invalid", "URL が正しくありません"));
    }
    let path = crate::fs::abs(wire)?;
    let meta = std::fs::metadata(&path).map_err(|e| FsError::io(&e, &path))?;
    if !meta.is_file() {
        return Err(FsError::new("invalid", "ファイルではありません"));
    }
    Ok((path, meta.len()))
}

fn local_read(wire: &str, start: u64, len: u64) -> crate::fs::FsResult<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let (path, _) = local_file(wire)?;
    let fail = |e| FsError::io(&e, &path);
    let mut file = std::fs::File::open(&path).map_err(fail)?;
    file.seek(SeekFrom::Start(start)).map_err(fail)?;
    let mut body = Vec::new();
    file.take(len).read_to_end(&mut body).map_err(fail)?;
    Ok(body)
}

impl Remote {
    fn of(base: &str) -> Option<Self> {
        let b = base.trim_start();
        if b.starts_with("sftp:") {
            Some(Self::Sftp)
        } else if b.starts_with("ftp:") || b.starts_with("ftps:") {
            Some(Self::Ftp)
        } else if b.starts_with("smb:") {
            Some(Self::Smb)
        } else if b == "local:" {
            Some(Self::Local)
        } else {
            None
        }
    }

    async fn size(self, conns: &Conns, place: &str, base: &str, rel: &str) -> crate::fs::FsResult<u64> {
        match self {
            Self::Local => local_file(rel).map(|(_, size)| size),
            Self::Sftp => {
                crate::sftp::pool::with(conns, place, base, |c| {
                    let rel = rel.to_string();
                    async move { crate::sftp::ops::file_size(&c.sftp, &c.root, &rel).await }
                })
                .await
            }
            Self::Ftp => {
                crate::ftp::pool::with(conns, place, base, |c| {
                    let rel = rel.to_string();
                    async move { crate::ftp::ops::file_size(&c, &rel).await }
                })
                .await
            }
            Self::Smb => {
                crate::smbnet::pool::with(conns, place, base, |c| {
                    let rel = rel.to_string();
                    async move { crate::smbnet::ops::file_size(&c, &rel).await }
                })
                .await
            }
        }
    }

    async fn read(self, conns: &Conns, place: &str, base: &str, rel: &str, r: crate::sftp::ops::Range, total: u64) -> crate::fs::FsResult<Vec<u8>> {
        match self {
            Self::Local => local_read(rel, r.start, r.len()),
            Self::Sftp => {
                crate::sftp::pool::with(conns, place, base, |c| {
                    let rel = rel.to_string();
                    async move { crate::sftp::ops::read_range(&c.sftp, &c.root, &rel, r).await }
                })
                .await
            }
            Self::Ftp => {
                crate::ftp::pool::with(conns, place, base, |c| {
                    let rel = rel.to_string();
                    async move { crate::ftp::ops::read_range(&c, &rel, r, total).await }
                })
                .await
            }
            Self::Smb => {
                crate::smbnet::pool::with(conns, place, base, |c| {
                    let rel = rel.to_string();
                    async move { crate::smbnet::ops::read_range(&c, &rel, r).await }
                })
                .await
            }
        }
    }
}

/// SFTP・FTP の置き場所の中身。Range は、範囲が 1 つのものだけを、そのまま読む（メモリに載せる大きさの上限は `max`）
#[allow(clippy::too_many_arguments)]
async fn serve_remote(remote: Remote, conns: &Conns, method: &str, place: &str, base: &str, rel: &str, range: Option<&str>, max: u64) -> ProxyResponse {
    use crate::sftp::ops::{self, Range, Wanted};
    let total = match remote.size(conns, place, base, rel).await {
        Ok(n) => n,
        Err(e) => return plain(status_of(&e), &e.message),
    };
    let (status, part) = match ops::parse_range(range, total) {
        Wanted::Unsatisfiable => return ProxyResponse { status: 416, headers: cors(vec![("Content-Range", format!("bytes */{total}"))]), body: vec![] },
        Wanted::Part(r) if media_start(rel, range).is_some() => (206, Some(Range { start: r.start, end: r.end.min(r.start.saturating_add(MEDIA_PART - 1)) })),
        Wanted::Part(r) => (206, Some(r)),
        Wanted::Full if total == 0 => (200, None),
        Wanted::Full => (200, Some(Range { start: 0, end: total - 1 })),
    };
    let len = part.map_or(0, |r| r.len());
    let name = rel.rsplit('/').next().unwrap_or("");
    let mut headers = vec![("Content-Type", ops::mime_of(name).to_string()), ("Accept-Ranges", "bytes".to_string())];
    if let (206, Some(r)) = (status, part) {
        headers.push(("Content-Range", format!("bytes {}-{}/{total}", r.start, r.end)));
    }
    headers.push(("Cache-Control", "private, max-age=3600".into()));
    headers.push(("X-Content-Type-Options", "nosniff".into()));
    if method == "HEAD" {
        headers.push(("Content-Length", len.to_string()));
        return ProxyResponse { status, headers: cors(headers), body: vec![] };
    }
    if len > max {
        return plain(413, "大きすぎて、表示できません");
    }
    let Some(r) = part else { return ProxyResponse { status, headers: cors(headers), body: vec![] } };
    match remote.read(conns, place, base, rel, r, total).await {
        Ok(body) if body.len() as u64 == len => {
            headers.push(("Content-Length", len.to_string()));
            ProxyResponse { status, headers: cors(headers), body }
        }
        Ok(_) => plain(502, "ファイルの途中で読み取りが終わりました"),
        Err(e) => plain(status_of(&e), &e.message),
    }
}

/// 1 件の要求に答える（Tauri に依らない。`lib.rs` のスキームハンドラーが呼ぶ）
pub async fn serve(conns: &Conns, method: &str, uri_path: &str, range: Option<&str>) -> ProxyResponse {
    serve_limited(conns, method, uri_path, range, PROXY_MAX).await
}

/// `serve`（メモリに載せる大きさの上限を指定できる。試験用）
pub async fn serve_limited(conns: &Conns, method: &str, uri_path: &str, range: Option<&str>, max: u64) -> ProxyResponse {
    match method {
        "OPTIONS" => return ProxyResponse { status: 204, headers: cors(vec![]), body: vec![] },
        "GET" | "HEAD" => {}
        _ => return plain(405, "使用できるメソッドは GET のみです"),
    }
    let Some((place, base, rel)) = parse_path(uri_path) else { return plain(400, "URL が正しくありません") };
    if let Some(remote) = Remote::of(&base) {
        return serve_remote(remote, conns, method, &place, &base, &rel, range, max).await;
    }
    let dav = match conns.dav(&place, &base).await {
        Ok(d) => d,
        Err(e) => return plain(status_of(&e), &e.message),
    };
    let asked = media_start(&rel, range).map(|start| format!("bytes={start}-{}", start.saturating_add(MEDIA_PART - 1)));
    let mut res = match dav.get_raw(&rel, asked.as_deref().or(range)).await {
        Ok(r) => r,
        Err(e) => return plain(status_of(&e), &e.message),
    };
    let mut status = res.status().as_u16();
    // A server that ignores Range sends the whole file, and large files must not be taken whole (the video thumbnails
    // of the icon view read only the start and the index). A range from the start is cut out of the answer as a 206;
    // one from further on is refused without reading the body, with a status of its own, so that a caller that needs
    // every part reads the whole file instead (crossPlace.ts)
    let cut = match range.and_then(closed_range).filter(|_| method == "GET" && status == 200) {
        Some((0, end)) => Some(end.saturating_add(1)),
        Some(_) => return plain(501, "サーバーが、一部の読み取りに対応していません"),
        None => None,
    };
    let pass = |name: &'static str| res.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
    let mut headers = vec![("Content-Type", pass("content-type").unwrap_or_else(|| "application/octet-stream".into()))];
    for (name, key) in [("Content-Range", "content-range"), ("Accept-Ranges", "accept-ranges"), ("ETag", "etag"), ("Last-Modified", "last-modified")] {
        if let Some(v) = pass(key) {
            headers.push((name, v));
        }
    }
    // 中身の URL に更新日時を付けてあるので、同じ URL は同じ中身（別の版は別の URL）
    headers.push(("Cache-Control", "private, max-age=3600".into()));
    headers.push(("X-Content-Type-Options", "nosniff".into()));
    if method == "HEAD" {
        if let Some(n) = res.content_length() {
            headers.push(("Content-Length", n.to_string()));
        }
        return ProxyResponse { status, headers: cors(headers), body: vec![] };
    }
    // 名前では分からない動画・音声は、範囲をそのまま送ってあるので、応答の先頭の 1 つ分のみを読む
    let upstream_range = headers.iter().find(|(k, _)| *k == "Content-Range").map(|(_, v)| v.clone());
    let shortened = upstream_range
        .as_deref()
        .filter(|_| status == 206 && asked.is_none() && open_start(range).is_some() && is_media_type(&headers[0].1))
        .and_then(content_range)
        .filter(|&(first, last, _)| last - first >= MEDIA_PART);
    let cut = shortened.map(|_| MEDIA_PART).or(cut);
    if cut.unwrap_or_else(|| res.content_length().unwrap_or(0)) > max {
        return plain(413, "大きすぎて、表示できません");
    }
    let total = res.content_length();
    let mut body = Vec::new();
    while cut.is_none_or(|n| (body.len() as u64) < n) {
        match res.chunk().await {
            Ok(Some(c)) => {
                let c = &c[..c.len().min(cut.map_or(usize::MAX, |n| (n - body.len() as u64) as usize))];
                if body.len() as u64 + c.len() as u64 > max {
                    return plain(413, "大きすぎて、表示できません");
                }
                body.extend_from_slice(c);
            }
            Ok(None) => break,
            Err(e) => {
                let e = super::net_error(&e);
                return plain(status_of(&e), &e.message);
            }
        }
    }
    if let Some((first, _, total)) = shortened {
        headers.retain(|(k, _)| *k != "Content-Range");
        headers.push(("Content-Range", format!("bytes {first}-{}/{total}", first + (body.len() as u64).saturating_sub(1))));
    } else if cut.is_some() {
        status = 206;
        let total = total.map_or_else(|| "*".to_string(), |n| n.to_string());
        headers.push(("Content-Range", format!("bytes 0-{}/{total}", body.len().saturating_sub(1))));
    }
    ProxyResponse { status, headers: cors(headers), body }
}

/// `bytes=a-b` (a range with both ends)
fn closed_range(range: &str) -> Option<(u64, u64)> {
    let (a, b) = range.strip_prefix("bytes=")?.split_once('-')?;
    Some((a.parse().ok()?, b.parse().ok()?))
}

#[cfg(all(test, target_os = "linux"))]
mod local_tests {
    use super::*;
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    use std::os::unix::ffi::OsStrExt;

    #[tokio::test]
    async fn only_a_name_that_is_not_utf8_is_read_and_it_is_that_very_file() {
        let t = tempfile::tempdir().unwrap();
        let raw = t.path().join(std::ffi::OsStr::from_bytes(b"\x83e.txt"));
        std::fs::write(&raw, b"0123456789").unwrap();
        let wire = crate::fs::name::wire(&raw);
        // A file whose name is literally the marks: what the `asset` protocol would open
        std::fs::write(&wire, b"another file").unwrap();
        let conns = Conns::new(std::sync::Arc::new(crate::webdav::secret::MemoryStore::default()));
        // As the screen builds it (`local.ts`): encodeURIComponent of each part, then of the whole
        let get = |path: &str| {
            let enc = |s: &str| utf8_percent_encode(s, NON_ALPHANUMERIC).to_string();
            format!("/{}", enc(&format!("local/{}/{}", enc("local:"), enc(path))))
        };
        let r = serve(&conns, "GET", &get(&wire), Some("bytes=2-5")).await;
        assert_eq!((r.status, r.body.as_slice()), (206, &b"2345"[..]));
        // A UTF-8 name is left to the `asset` protocol
        let plain = t.path().join("a.txt");
        std::fs::write(&plain, b"x").unwrap();
        assert_eq!(serve(&conns, "GET", &get(plain.to_str().unwrap()), None).await.status, 400);
    }
}
