//! FTP の置き場所への操作（一覧・作成・書き込み・移動・コピー・削除・大きさ・読み出し）。
//! 失敗は、ローカルの `fs_*`・WebDAV・SFTP と同じ `FsError.code` に写す。仕様も SFTP と同じ（`sftp/ops.rs`）:
//!  - 黙って上書きしない（作成は同名があれば `exists`。上書きは、一覧で読んだ「版」＝更新時刻と大きさが同じときだけ）。
//!  - 書き込みは、同じフォルダの一時の名前（排他的な作業フォルダ内）へ書いてから付け替える。
//!
//! FTP 固有のこと:
//!  - 一覧は `MLSD`（無ければ `LIST` の文面を読む）。リンクは、先がフォルダなら、フォルダとして出す（消す・数えるときは辿らない）。
//!  - 上書きの付け替えは、`RNTO` が既存の名前を上書きできないので、先に消してから付け替える（間に止まると、元のものが無い）。
//!  - サーバー側のコピーが無いので、コピーは、このデバイスの一時ファイルへ受け取ってから書き直す。

use super::pool::{with, Conn, Lease};
use crate::fs::{FsError, FsResult, Kind};
use crate::sftp::ops::{joined as remote, Range};
use crate::webdav::commands::temp_dest;
use crate::sftp::ops::staging_name;
use crate::webdav::commands::{aborted, Stop, CLEAN_UP};
use crate::webdav::{DavEntry, Progress, SIZE_DIR_LIMIT};
use futures_util::future::{select, Either};
use crate::webdav::commands::Conns;
use bytes::Bytes;
use futures_util::future::BoxFuture;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::UNIX_EPOCH;
use suppaftp::list::{File, ListParser};
use suppaftp::{FtpError, Status};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn text_of(body: &[u8]) -> String {
    String::from_utf8_lossy(body).trim().to_string()
}

pub fn err(e: FtpError) -> FsError {
    match e {
        FtpError::ConnectionError(io) => FsError::new("offline", format!("FTP: 接続できません: {io}")),
        FtpError::SecureError(m) => FsError::new("offline", format!("FTP: TLS の失敗: {m}")),
        FtpError::BadResponse | FtpError::InvalidAddress(_) => FsError::new("server", "サーバーから正しい応答がありません"),
        FtpError::DataConnectionAlreadyOpen => FsError::new("io", "FTP: 前の転送が終わっていません"),
        FtpError::UnexpectedResponse(r) => {
            let message = format!("FTP {}: {}", r.status.code(), text_of(&r.body));
            let lower = message.to_lowercase();
            let code = match r.status {
                Status::NotAvailable | Status::CannotOpenDataConnection | Status::TransferAborted => "offline",
                Status::NotLoggedIn | Status::InvalidCredentials | Status::StoringNeedAccount => "auth",
                Status::ExceededStorage => "no_space",
                Status::BadFilename => "invalid",
                Status::BadCommand | Status::NotImplemented | Status::NotImplementedParameter => "unsupported",
                Status::FileUnavailable | Status::RequestFileActionIgnored => {
                    if lower.contains("denied") || lower.contains("permission") || lower.contains("not allowed") {
                        "denied"
                    } else if lower.contains("no such") || lower.contains("not found") || lower.contains("does not exist") || lower.contains("cannot find") || lower.contains("not exist") {
                        "not_found"
                    } else {
                        "io"
                    }
                }
                _ => "server",
            };
            FsError::new(code, message)
        }
    }
}

/// 探しているものが無いかもしれない問い合わせ（`MLST` など）の失敗。サーバーが「だめ」と返したら `not_found`
fn missing(e: FtpError) -> FsError {
    match &e {
        FtpError::UnexpectedResponse(r) if matches!(r.status, Status::FileUnavailable | Status::RequestFileActionIgnored) => FsError::new("not_found", format!("FTP {}: {}", r.status.code(), text_of(&r.body))),
        _ => err(e),
    }
}

fn io_err(e: std::io::Error) -> FsError {
    FsError::new("offline", format!("FTP の読み書きに失敗しました: {e}"))
}

fn child(dir: &str, name: &str) -> String {
    format!("{}/{}", dir.trim_end_matches('/'), name)
}

fn etag_of(modified_ms: Option<i64>, size: u64) -> String {
    format!("{}-{}", modified_ms.unwrap_or(0), size)
}

/// 一覧の 1 行
struct Listed {
    entry: DavEntry,
    /// リンク（先を辿って種類を決めた）
    link: bool,
}

fn entry_at(path: &str, f: &File, dir: bool) -> DavEntry {
    let name = path.rsplit('/').next().unwrap_or("").to_string();
    let modified = f.modified().duration_since(UNIX_EPOCH).ok().map(|d| d.as_millis() as i64);
    let size = f.size() as u64;
    DavEntry {
        hidden: name.starts_with('.'),
        name,
        path: path.to_string(),
        kind: if dir { Kind::Dir } else { Kind::File },
        size: if dir { None } else { Some(size) },
        modified,
        mime: None,
        etag: if dir { None } else { Some(etag_of(modified, size)) },
    }
}

/// フォルダの中身の、解析した行（`.`・`..` を除く）
async fn raw_list(c: &Conn, full: &str) -> FsResult<Vec<File>> {
    let mut ftp = c.ftp.lock().await;
    let lines = if c.mlst { ftp.mlsd(Some(full)).await } else { ftp.list(Some(full)).await }.map_err(err)?;
    drop(ftp);
    let mut out = Vec::new();
    for line in lines {
        let lower = line.to_lowercase();
        if c.mlst && (lower.contains("type=cdir") || lower.contains("type=pdir")) {
            continue;
        }
        let parsed = if c.mlst { ListParser::parse_mlsd(&line) } else { ListParser::parse_posix(&line).or_else(|_| ListParser::parse_dos(&line)) };
        if let Ok(f) = parsed {
            if !matches!(f.name(), "" | "." | "..") && !f.name().contains('/') {
                out.push(f);
            }
        }
    }
    Ok(out)
}

/// `CWD` が通れば、フォルダ（リンクの先の種類を決めるため）
async fn is_dir(c: &Conn, full: &str) -> bool {
    c.ftp.lock().await.cwd(full).await.is_ok()
}

async fn list_inner(c: &Conn, rel: &str, resolve_links: bool) -> FsResult<Vec<Listed>> {
    let full = remote(&c.root, rel)?;
    let mut out = Vec::new();
    for f in raw_list(c, &full).await? {
        let path = if rel.is_empty() { f.name().to_string() } else { format!("{rel}/{}", f.name()) };
        let link = f.is_symlink();
        let dir = if link { resolve_links && is_dir(c, &child(&full, f.name())).await } else { f.is_directory() };
        out.push(Listed { entry: entry_at(&path, &f, dir), link });
    }
    Ok(out)
}

/// フォルダの中身（並び順は決めない）。フォルダ自身は含めない
pub async fn list(c: &Conn, rel: &str) -> FsResult<Vec<DavEntry>> {
    Ok(list_inner(c, rel, true).await?.into_iter().map(|l| l.entry).collect())
}

/// インデックスには、リンク先を調べず、リンクと隠し項目を入れない。
pub async fn index_entries(c: &Conn, rel: &str) -> FsResult<Vec<DavEntry>> {
    Ok(list_inner(c, rel, false).await?.into_iter().filter(|l| !l.link && !l.entry.hidden).map(|l| l.entry).collect())
}

fn root_entry() -> DavEntry {
    DavEntry { name: String::new(), path: String::new(), kind: Kind::Dir, size: None, modified: None, hidden: false, mime: None, etag: None }
}

async fn stat_inner(c: &Conn, rel: &str, resolve_links: bool) -> FsResult<DavEntry> {
    if rel.is_empty() {
        return Ok(root_entry());
    }
    let full = remote(&c.root, rel)?;
    if c.mlst {
        let line = c.ftp.lock().await.mlst(Some(&full)).await.map_err(missing)?;
        let f = ListParser::parse_mlst(&line).map_err(|_| FsError::new("server", "サーバーから正しい応答がありません"))?;
        let link = f.is_symlink();
        let dir = if link { resolve_links && is_dir(c, &full).await } else { f.is_directory() };
        return Ok(entry_at(rel, &f, dir));
    }
    let (parent, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    list_inner(c, parent, resolve_links).await?.into_iter().map(|l| l.entry).find(|e| e.name == name).ok_or_else(|| FsError::new("not_found", format!("見つかりません: {rel}")))
}

pub async fn stat(c: &Conn, rel: &str) -> FsResult<DavEntry> {
    stat_inner(c, rel, true).await
}

/// あれば Some、無ければ None（それ以外の失敗は、そのまま）
async fn lookup(c: &Conn, rel: &str) -> FsResult<Option<DavEntry>> {
    match stat(c, rel).await {
        Ok(e) => Ok(Some(e)),
        Err(e) if e.code == "not_found" => Ok(None),
        Err(e) => Err(e),
    }
}

pub async fn mkdir(c: &Conn, rel: &str) -> FsResult<DavEntry> {
    if rel.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は作れません"));
    }
    let full = remote(&c.root, rel)?;
    if lookup(c, rel).await?.is_some() {
        return Err(FsError::new("exists", "同じ名前があります"));
    }
    c.ftp.lock().await.mkdir(&full).await.map_err(err)?;
    stat(c, rel).await
}

fn remove_path<'a>(c: &'a Conn, rel: String) -> BoxFuture<'a, FsResult<()>> {
    Box::pin(async move {
        let full = remote(&c.root, &rel)?;
        // リンクは、先を辿らず、リンクそのものを消す
        let e = stat_inner(c, &rel, false).await?;
        if e.kind == Kind::Dir {
            for child in list_inner(c, &rel, false).await? {
                remove_path(c, child.entry.path).await?;
            }
            c.ftp.lock().await.rmdir(&full).await.map_err(err)
        } else {
            c.ftp.lock().await.rm(&full).await.map_err(err)
        }
    })
}

pub async fn check_cut(c: &Conn, rel: &str) -> FsResult<()> {
    let (parent, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    let e = list_inner(c, parent, false).await?.into_iter().find(|l| l.entry.name == name);
    if e.is_none_or(|e| e.link) {
        return Err(FsError::new("unsupported", format!("リンクでないことを確認できません: {rel}")));
    }
    Ok(())
}

/// 完全に削除する（元に戻せない）。フォルダは中身ごと
pub async fn remove(c: &Conn, rel: &str) -> FsResult<()> {
    if rel.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は削除できません"));
    }
    for (i, _) in rel.match_indices('/') {
        if stat_inner(c, &rel[..i], false).await?.kind != Kind::Dir {
            return Err(FsError::new("unsupported", "リンクを経由する削除はできません"));
        }
    }
    remove_path(c, rel.to_string()).await
}

/// Removes a single file (never a directory) or an empty directory (never recursively).
pub async fn remove_empty(c: &Conn, rel: &str, expect_dir: bool) -> FsResult<()> {
    if rel.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は削除できません"));
    }
    for (i, _) in rel.match_indices('/') {
        if stat_inner(c, &rel[..i], false).await?.kind != Kind::Dir {
            return Err(FsError::new("unsupported", "リンクを経由する削除はできません"));
        }
    }
    let (parent, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    let found = list_inner(c, parent, false)
        .await?
        .into_iter()
        .find(|l| l.entry.name == name)
        .ok_or_else(|| FsError::new("not_found", format!("見つかりません: {rel}")))?;
    if found.link {
        return Err(FsError::new("unsupported", format!("リンクは削除できません: {rel}")));
    }
    let full = remote(&c.root, rel)?;
    if expect_dir {
        if found.entry.kind != Kind::Dir {
            return Err(FsError::new("not_dir", format!("フォルダではありません: {rel}")));
        }
        let res = c.ftp.lock().await.rmdir(&full).await;
        if let Err(e) = res {
            if list_inner(c, rel, false).await.is_ok_and(|items| !items.is_empty()) {
                return Err(FsError::new("not_empty", format!("フォルダが空ではありません: {rel}")));
            }
            return Err(err(e));
        }
        Ok(())
    } else {
        if found.entry.kind == Kind::Dir {
            return Err(FsError::new("is_dir", format!("フォルダは削除できません: {rel}")));
        }
        c.ftp.lock().await.rm(&full).await.map_err(err)
    }
}

/// フォルダの大きさ（中のファイルの合計）。読むフォルダが `SIZE_DIR_LIMIT` を超えたら、途中までの値で止める。
/// 戻り値は（合計の大きさ, ファイルの数, フォルダの数, 途中で止めたか）
pub async fn size(c: &Conn, rel: &str) -> FsResult<(u64, u64, u64, bool)> {
    let (mut size, mut files, mut dirs) = (0u64, 0u64, 0u64);
    let mut queue = vec![rel.to_string()];
    let mut visited = 0usize;
    while let Some(dir) = queue.pop() {
        if visited >= SIZE_DIR_LIMIT {
            return Ok((size, files, dirs, true));
        }
        visited += 1;
        for l in list_inner(c, &dir, false).await? {
            match l.entry.kind {
                Kind::Dir => {
                    dirs += 1;
                    queue.push(l.entry.path);
                }
                Kind::File => {
                    files += 1;
                    size += l.entry.size.unwrap_or(0);
                }
            }
        }
    }
    Ok((size, files, dirs, false))
}

/// 同じフォルダに確保する作業用ディレクトリの中のファイル
pub fn part_rel(rel: &str) -> String {
    format!("{}/data", staging_name(rel))
}

// STOR truncates. Reserve a private namespace with MKD before sending any data.
pub async fn reserve(c: &Conn, rel: &str) -> FsResult<String> {
    let part = part_rel(rel);
    let dir = remote(&c.root, part.strip_suffix("/data").unwrap())?;
    c.ftp.lock().await.mkdir(dir).await.map_err(err)?;
    Ok(part)
}

async fn release_dir(c: &Conn, part: &str) {
    let Some(parent) = part.strip_suffix("/data") else { return };
    if let Ok(dir) = remote(&c.root, parent) {
        let _ = c.ftp.lock().await.rmdir(dir).await;
    }
}

/// 書く前の確認。`if_match` が無ければ作成（同名があれば `exists`）、あれば上書き（版が変わっていたら `precondition`）
async fn check_precondition(c: &Conn, rel: &str, if_match: Option<&str>) -> FsResult<()> {
    let current = lookup(c, rel).await?;
    match (if_match, current) {
        (None, Some(_)) => Err(FsError::new("exists", "同じ名前があります")),
        (Some(want), Some(e)) if e.etag.as_deref() != Some(want) => Err(FsError::new("precondition", "読んだあとに、相手のファイルが変わっています")),
        (Some(_), None) => Err(FsError::new("precondition", "読んだあとに、相手のファイルが無くなっています")),
        _ => Ok(()),
    }
}

/// Never emulate an unsupported RNTO by deleting the old item.
async fn finish_rename(c: &Conn, tmp_rel: &str, rel: &str) -> FsResult<()> {
    let (tmp, dest) = (remote(&c.root, tmp_rel)?, remote(&c.root, rel)?);
    c.ftp.lock().await.rename(&tmp, &dest).await.map_err(err)
}

/// 書きかけを捨てる（失敗しても、何もしない）
async fn discard(conns: &Conns, place: &str, base: &str, tmp_rel: &str) {
    let _ = with(conns, place, base, |c| {
        let tmp_rel = tmp_rel.to_string();
        async move {
            let tmp = remote(&c.root, &tmp_rel)?;
            let result = c.ftp.lock().await.rm(&tmp).await.map_err(err);
            release_dir(&c, &tmp_rel).await;
            result
        }
    })
    .await;
}

/// 中身を受け取りながら書く（`rx` が閉じたら終わり。`size` と合わなければ、書きかけを捨てて失敗にする）。
/// 貸し出された接続を、書き終えるまで使う（一覧などは、別の接続で動く）
#[allow(clippy::too_many_arguments)]
pub async fn put_stream(
    lease: Lease,
    conns: Conns,
    place: String,
    base: String,
    rel: String,
    size: u64,
    if_match: Option<String>,
    mut rx: tokio::sync::mpsc::Receiver<Bytes>,
    progress: Option<Progress>,
) -> FsResult<DavEntry> {
    if rel.is_empty() {
        return Err(FsError::new("invalid", "いちばん上には書けません"));
    }
    let c = lease.conn.clone();
    check_precondition(&c, &rel, if_match.as_deref()).await?;
    let tmp_rel = reserve(&c, &rel).await?;
    let tmp = remote(&c.root, &tmp_rel)?;
    let mut started = false;
    let written: FsResult<()> = async {
        let mut ftp = c.ftp.lock().await;
        let mut up = ftp.put_with_stream(&tmp).await.map_err(err)?;
        started = true;
        let mut done = 0u64;
        while let Some(chunk) = rx.recv().await {
            up.write_all(&chunk).await.map_err(io_err)?;
            done += chunk.len() as u64;
            if let Some(p) = &progress {
                p(done, size);
            }
        }
        if done != size {
            // サーバーの返事を受けてから消す。返事の前はまだ書いていることがあり、消した後にまた現れる。
            // 返事の来ない接続は、待ち続けない
            let _ = tokio::time::timeout(CLEAN_UP, up.finish()).await;
            return Err(FsError::new("io", "送信が途中で止まりました"));
        }
        up.finish().await.map_err(err)
    }
    .await;
    if let Err(e) = written {
        // この接続は、転送の途中で止まったので、返さずに捨てる
        drop(c);
        drop(lease);
        if started {
            discard(&conns, &place, &base, &tmp_rel).await;
        }
        return Err(e);
    }
    // 書いている間に、相手が変わっていないか、もう一度確認してから付け替える
    let done = async {
        check_precondition(&c, &rel, if_match.as_deref()).await?;
        finish_rename(&c, &tmp_rel, &rel).await?;
        release_dir(&c, &tmp_rel).await;
        stat(&c, &rel).await
    }
    .await;
    match done {
        Ok(entry) => {
            drop(c);
            lease.release();
            Ok(entry)
        }
        Err(mut e) => {
            drop(c);
            lease.release();
            // A lost rename reply does not establish where the file is now.
            e.message.push_str(&format!("（一時項目が残っている場合があります: {tmp_rel}）"));
            Err(e)
        }
    }
}

/// ファイルの大きさ（フォルダは `not_found`）
pub async fn file_size(c: &Conn, rel: &str) -> FsResult<u64> {
    let e = stat(c, rel).await?;
    if e.kind == Kind::Dir {
        return Err(FsError::new("not_found", "ファイルではありません"));
    }
    Ok(e.size.unwrap_or(0))
}

/// ファイルの一部を読む（`total` は、ファイルの大きさ）。サーバーが途中からの読みに応えなければ、先頭から読み捨てる
pub async fn read_range(c: &Conn, rel: &str, range: Range, total: u64) -> FsResult<Vec<u8>> {
    let full = remote(&c.root, rel)?;
    let mut ftp = c.ftp.lock().await;
    let mut skip = 0u64;
    let mut stream = if range.start > 0 {
        ftp.resume_transfer(range.start as usize).await.map_err(err)?;
        match ftp.retr_as_stream(&full).await {
            Ok(s) => s,
            Err(_) => {
                // 途中からの読み（REST）を断られた。先頭から読み始めて、手前を捨てる
                ftp.resume_transfer(0).await.map_err(err)?;
                skip = range.start;
                ftp.retr_as_stream(&full).await.map_err(err)?
            }
        }
    } else {
        ftp.retr_as_stream(&full).await.map_err(err)?
    };
    if skip > 0 {
        tokio::io::copy(&mut (&mut stream).take(skip), &mut tokio::io::sink()).await.map_err(io_err)?;
    }
    let mut buf = Vec::with_capacity(range.len().min(1 << 24) as usize);
    (&mut stream).take(range.len()).read_to_end(&mut buf).await.map_err(io_err)?;
    if range.end + 1 >= total {
        stream.finish().await.map_err(err)?;
    } else {
        // 途中でやめた転送（データ接続を閉じる。小さいファイルではサーバーが先に「完了」を返していて ABOR の返事と食い違いやすいので、
        // ABOR は送らない）。転送の返事は次の命令の前に読まれる。続く `NOOP` が通れば食い違いは無いので、この接続を使い続ける
        // （大きいファイルを分けて読むときに、区切りのたびにログインし直さない）。通らなければ捨てる
        drop(stream);
        let in_step = tokio::time::timeout(std::time::Duration::from_secs(5), ftp.noop()).await.is_ok_and(|r| r.is_ok());
        if !in_step {
            c.broken.store(true, Ordering::Relaxed);
        }
    }
    Ok(buf)
}

/// ファイルの中身を、先頭から順に `tx` へ渡す。受け取る側がやめたら、そこで終わる
pub async fn stream_to(c: &Conn, rel: &str, tx: tokio::sync::mpsc::Sender<Bytes>) -> FsResult<()> {
    let full = remote(&c.root, rel)?;
    let mut ftp = c.ftp.lock().await;
    let mut r = ftp.retr_as_stream(&full).await.map_err(err)?;
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = r.read(&mut buf).await.map_err(io_err)?;
        if n == 0 {
            break;
        }
        if tx.send(Bytes::copy_from_slice(&buf[..n])).await.is_err() {
            // 転送の途中でやめた接続は、状態が分からないので返さない
            c.broken.store(true, Ordering::Relaxed);
            return Ok(());
        }
    }
    r.finish().await.map_err(err)
}

/// ファイルを、`dest` へ受け取る（`dest.part` へ書き終えてから付け替える。失敗では `.part` を残さない）
pub async fn download(c: &Conn, rel: &str, dest: &Path, progress: Option<Progress>) -> FsResult<()> {
    let total = file_size(c, rel).await?;
    let full = remote(&c.root, rel)?;
    let part = crate::fs::write_temp_for(dest)?;
    let mut out = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&part).await.map_err(|e| FsError::io(&e, &part))?;
    let res = async {
        let mut ftp = c.ftp.lock().await;
        let mut r = ftp.retr_as_stream(&full).await.map_err(err)?;
        let mut buf = vec![0u8; 256 * 1024];
        let mut done = 0u64;
        loop {
            let n = r.read(&mut buf).await.map_err(io_err)?;
            if n == 0 {
                break;
            }
            out.write_all(&buf[..n]).await.map_err(|e| FsError::io(&e, &part))?;
            done += n as u64;
            if let Some(p) = &progress {
                p(done, total.max(done));
            }
        }
        out.flush().await.map_err(|e| FsError::io(&e, &part))?;
        drop(out);
        r.finish().await.map_err(err)?;
        crate::fs::publish(&part, dest, false).map_err(|e| FsError::io(&e, dest))
    }
    .await;
    if res.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    res
}

/// このデバイスのファイルを、`reserve` した一時のパスへ送る（その後は `replace` か `discard_upload`）
pub async fn upload_to(c: &Conn, tmp_rel: &str, local: &Path, progress: Option<Progress>) -> FsResult<()> {
    let tmp = remote(&c.root, tmp_rel)?;
    let sent: FsResult<()> = async {
        let mut file = tokio::fs::File::open(local).await.map_err(|e| FsError::io(&e, local))?;
        let total = file.metadata().await.map_err(|e| FsError::io(&e, local))?.len();
        let mut ftp = c.ftp.lock().await;
        let mut up = ftp.put_with_stream(&tmp).await.map_err(err)?;
        let mut buf = vec![0u8; 256 * 1024];
        let mut done = 0u64;
        loop {
            let n = file.read(&mut buf).await.map_err(|e| FsError::io(&e, local))?;
            if n == 0 {
                break;
            }
            up.write_all(&buf[..n]).await.map_err(io_err)?;
            done += n as u64;
            if let Some(p) = &progress {
                p(done, total.max(done));
            }
        }
        up.finish().await.map_err(err)
    }
    .await;
    if sent.is_err() {
        c.broken.store(true, Ordering::Relaxed);
    }
    sent
}

/// `upload_to` で書いたものを捨てる（失敗しても、何もしない）
pub async fn discard_upload(c: &Conn, tmp_rel: &str) {
    if let Ok(tmp) = remote(&c.root, tmp_rel) {
        let _ = c.ftp.lock().await.rm(&tmp).await;
    }
    release_dir(c, tmp_rel).await;
}

/// `upload_to` で書いたものを `rel` にする。失敗したら `rel` は元のまま
pub async fn replace(c: &Conn, tmp_rel: &str, rel: &str) -> FsResult<()> {
    let (tmp, dest) = (remote(&c.root, tmp_rel)?, remote(&c.root, rel)?);
    let renamed = c.ftp.lock().await.rename(&tmp, &dest).await;
    if let Err(e) = renamed {
        // 上書きの rename が無いサーバーでは、元を脇へ退けてから付け替える
        if lookup(c, rel).await?.is_none() {
            return Err(err(e));
        }
        let aside = remote(&c.root, &staging_name(rel))?;
        c.ftp.lock().await.rename(&dest, &aside).await.map_err(err)?;
        let renamed = c.ftp.lock().await.rename(&tmp, &dest).await;
        if let Err(e) = renamed {
            let mut e = err(e);
            if c.ftp.lock().await.rename(&aside, &dest).await.is_err() {
                e.message.push_str(&format!("（元のファイルは {aside} にあります）"));
            }
            return Err(e);
        }
        let _ = c.ftp.lock().await.rm(&aside).await;
    }
    release_dir(c, tmp_rel).await;
    Ok(())
}

/// このデバイスのファイルを、一時の名前へ書いてから付け替える
async fn upload(c: &Conn, rel: &str, local: &Path) -> FsResult<()> {
    let tmp_rel = reserve(c, rel).await?;
    upload_to(c, &tmp_rel, local, None).await?;
    check_precondition(c, rel, None).await?;
    finish_rename(c, &tmp_rel, rel).await?;
    release_dir(c, &tmp_rel).await;
    Ok(())
}

/// 移動・コピーの前の確認。同じもの・自分の中へは断る。宛先に同名があれば、上書きのときだけ続ける
async fn check_transfer(c: &Conn, from: &str, to: &str, overwrite: bool, moving: bool) -> FsResult<()> {
    let dir_of = |p: &str| format!("{}/", p.trim_end_matches('/'));
    if from == to {
        return Err(FsError::new("same_path", "移す元と先が同じです"));
    }
    if to.starts_with(&dir_of(from)) {
        return Err(FsError::new("into_self", "フォルダを自分の中へは移せません"));
    }
    // 先の上のフォルダへ、元を重ねない（先を消すと、元も消えてしまう）
    if moving && from.starts_with(&dir_of(to)) {
        return Err(FsError::new("into_self", "元を含むフォルダへは、重ねて移せません"));
    }
    if lookup(c, to).await?.is_some() && !overwrite {
        return Err(FsError::new("exists", "宛先に同じ名前があります"));
    }
    Ok(())
}

pub async fn mv(c: &Conn, from: &str, to: &str, overwrite: bool) -> FsResult<DavEntry> {
    if from.is_empty() || to.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は動かせません"));
    }
    let (f, t) = (remote(&c.root, from)?, remote(&c.root, to)?);
    check_transfer(c, from, to, overwrite, true).await?;
    if lookup(c, to).await?.is_some() {
        return Err(FsError::new("exists", "同じ名前への移動は安全に行えません"));
    }
    c.ftp.lock().await.rename(&f, &t).await.map_err(err)?;
    stat_done(c, to).await
}

/// The transfer itself is done, but its result could not be read. `partial` keeps it from being taken for a plain failure (and from being repeated)
async fn stat_done(c: &Conn, rel: &str) -> FsResult<DavEntry> {
    stat(c, rel).await.map_err(|e| FsError::new("partial", format!("終わりましたが、結果を確認できませんでした: {}", e.message)))
}

/// コピー（ファイルは、このデバイスの一時ファイルを経由する。フォルダは、中身を 1 つずつ。接続は、その都度借りる）。
/// 隠した別の名前へ写し終えてから、付け替える。失敗・中止時は一時項目が残り得る
pub async fn copy(conns: &Conns, place: &str, base: &str, from: &str, to: &str, overwrite: bool, stop: Stop) -> FsResult<DavEntry> {
    if from.is_empty() || to.is_empty() {
        return Err(FsError::new("invalid", "いちばん上はコピーできません"));
    }
    with(conns, place, base, |c| {
        let (from, to) = (from.to_string(), to.to_string());
        async move { check_transfer(&c, &from, &to, overwrite, false).await }
    })
    .await?;
    let tmp = staging_name(to);
    // A dropped connection cannot tell us whether a create succeeded.
    let copied = match select(stop, copy_path(conns, place, base, from.to_string(), tmp.clone())).await {
        Either::Left(_) => Err(aborted()),
        Either::Right((r, _)) => r,
    };
    let done = match copied {
        Err(e) => Err(e),
        Ok(()) => {
            with(conns, place, base, |c| {
                let (tmp, to) = (tmp.clone(), to.to_string());
                async move {
                    if let Some(old) = lookup(&c, &to).await? {
                        if !overwrite || old.kind == Kind::Dir {
                            return Err(FsError::new("exists", "宛先に同じ名前があります"));
                        }
                    }
                    finish_rename(&c, &tmp, &to).await
                }
            })
            .await
        }
    };
    done.map_err(|mut e| {
        e.message.push_str(&format!("（一時項目が残っている場合があります: {tmp}）"));
        e
    })?;
    with(conns, place, base, |c| {
        let to = to.to_string();
        async move { stat_done(&c, &to).await }
    })
    .await
}

fn copy_path<'a>(conns: &'a Conns, place: &'a str, base: &'a str, from: String, to: String) -> BoxFuture<'a, FsResult<()>> {
    Box::pin(async move {
        let src = with(conns, place, base, |c| {
            let from = from.clone();
            async move { stat(&c, &from).await }
        })
        .await?;
        if src.kind == Kind::Dir {
            with(conns, place, base, |c| {
                let to = to.clone();
                async move {
                    let full = remote(&c.root, &to)?;
                    let mut ftp = c.ftp.lock().await;
                    ftp.mkdir(full).await.map_err(err)
                }
            })
            .await?;
            let children = with(conns, place, base, |c| {
                let from = from.clone();
                async move { list_inner(&c, &from, true).await }
            })
            .await?;
            for ch in children {
                // フォルダへのリンクは、辿らない（輪になっていると、終わらない）
                if ch.link && ch.entry.kind == Kind::Dir {
                    continue;
                }
                let name = ch.entry.name.clone();
                copy_path(conns, place, base, format!("{from}/{name}"), format!("{to}/{name}")).await?;
            }
            return Ok(());
        }
        let local = temp_dest(&src.name)?;
        let mut downloaded = false;
        let result = async {
            with(conns, place, base, |c| {
                let (from, local) = (from.clone(), local.clone());
                async move { download(&c, &from, &local, None).await }
            })
            .await?;
            downloaded = true;
            with(conns, place, base, |c| {
                let (to, local) = (to.clone(), local.clone());
                async move { upload(&c, &to, &local).await }
            })
            .await
        }
        .await;
        if downloaded {
            let _ = tokio::fs::remove_file(&local).await;
        }
        if let Some(dir) = local.parent() {
            let _ = tokio::fs::remove_dir(dir).await;
        }
        result
    })
}
