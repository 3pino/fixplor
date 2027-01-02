//! SMB の置き場所への操作（一覧・作成・書き込み・移動・コピー・削除・大きさ・読み出し）。
//! 失敗は、ローカルの `fs_*`・WebDAV・SFTP と同じ `FsError.code` に写す。
//!
//! 黙って上書きしないための仕様（SFTP と同じ）:
//!  - 作成は、同名があれば `exists`
//!  - 上書きは、一覧で読んだ「版」（更新時刻と大きさ。`DavEntry.etag`）が同じときだけ。変わっていれば `precondition`
//!  - 移動・コピーは、上書きを明示したときだけ上書きする
//!
//! 書き込みは、同じフォルダの一時の名前（固有名を排他的に作成）へ書いてから付け替える。
//! 移動は、同じ共有の中だけ。共有をまたぐ移動は、コピーして消す。
//!
//! コピーと共有をまたぐ移動は、中止を区切りごとに確認する。途中の要求は待つので、作ったものが分かり、それだけを消せる
//!
//! 速さのために:
//!  - SMB の中のコピーは、まずサーバーの中で済ませる（`FSCTL_SRV_COPYCHUNK`。中身がネットワークを通らない）。使えなければ、読んで書く
//!  - 読み書きは、`BLOCK` ずつ、同時に `DEPTH` 個まで要求を出す（往復の時間で頭打ちにしない）
//!  - フォルダのコピーは、ファイルを同時に `FILES_AT_ONCE` 件まで運ぶ

use super::pool::Conn;
use crate::fs::{FsError, FsResult, Kind};
use crate::webdav::url::segments;
use crate::webdav::commands::{aborted, until_stopped, Stop};
use crate::webdav::{DavEntry, Progress, SIZE_DIR_LIMIT};
use bytes::Bytes;
use futures_util::future::BoxFuture;
use futures_util::stream::{self, FuturesUnordered};
use futures_util::StreamExt;
use smbrs::binrw_util::prelude::{FileTime, SizedWideString};
use smbrs::resource::SetLen;
use smbrs::{
    CreateOptions, DirAccessMask, Directory, Error as SmbError, FileAccessMask, FileAttributes, FileCreateArgs, FileDirectoryInformation, FileDispositionInformation, FileRenameInformation, GetLen, NotifyFilter, ReadAt,
    Resource, ResourceHandle, SrvCopychunkCopy, SrvCopychunkItem, SrvRequestResumeKeyRequest, Status, WriteAt,
};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

/// 1 回に読み書きする大きさ
const BLOCK: usize = 1024 * 1024;

/// 1 つのファイルで、同時に出す読み書きの要求の数
pub(super) const DEPTH: usize = 8;

/// フォルダのコピーで、同時に運ぶファイルの数
const FILES_AT_ONCE: usize = 4;

/// server-side copy の 1 回の要求のチャンクの数（1 チャンク `BLOCK`）。
/// Windows と Samba の既定の上限（256 チャンク・1 チャンク 1 MiB・合計 16 MiB）に収める
const SRV_COPY_CHUNKS: usize = 16;

/// 1601-01-01 から 1970-01-01 までのミリ秒
const FILETIME_EPOCH_MS: i64 = 11_644_473_600_000;

pub fn err(e: SmbError) -> FsError {
    if let SmbError::InvalidMessage(msg) = &e {
        if msg.contains("Signing may be disabled to allow guest or anonymous logins.") {
            return FsError::new(
                "auth",
                "SMB: サーバーにゲストとして扱われました。ユーザー名とパスワードを確認するか、ゲストで接続する場合はユーザー名を空にしてください",
            );
        }
    }
    let code = match &e {
        SmbError::UnexpectedMessageStatus(s) | SmbError::ReceivedErrorMessage(s, _) => status_code(*s),
        SmbError::ConnectionStopped
        | SmbError::TransportError(_)
        | SmbError::IoError(_)
        | SmbError::OperationTimeout(..)
        | SmbError::NegotiationError(_)
        | SmbError::MessageProcessingError(_) => "offline",
        // smb-0.12 は名前付きパイプの FSCTL 失敗（切断など）を SendReceiveError の文字列へ包む
        SmbError::RpcError(smb_rpc::SmbRpcError::SendReceiveError(msg)) if is_disconnect_msg(msg) => "offline",
        SmbError::MissingPermissions(_) => "denied",
        SmbError::SspiError(_) => "auth",
        SmbError::NotFound(_) => "not_found",
        _ => "io",
    };
    FsError::new(code, format!("SMB: {e}"))
}

fn is_disconnect_msg(msg: &str) -> bool {
    msg.contains("Client connection is stopped")
        || msg.contains("Failed to send message to worker")
        || msg.contains("Failed to receive message")
        || msg.contains("Transport")
        || msg.contains("timed out")
}

/// NT のステータスを、`FsError.code` にする
pub fn status_code(s: u32) -> &'static str {
    match s {
        Status::U32_OBJECT_NAME_NOT_FOUND | Status::U32_OBJECT_PATH_NOT_FOUND | Status::U32_BAD_NETWORK_NAME => "not_found",
        Status::U32_ACCESS_DENIED | Status::U32_SHARING_VIOLATION => "denied",
        Status::U32_LOGON_FAILURE => "auth",
        Status::U32_OBJECT_NAME_COLLISION => "exists",
        Status::U32_DIRECTORY_NOT_EMPTY => "not_empty",
        Status::U32_FILE_IS_A_DIRECTORY => "is_dir",
        Status::U32_NETWORK_NAME_DELETED | Status::U32_USER_SESSION_DELETED => "offline",
        _ => "io",
    }
}

/// 共有の中の 1 か所（`path` は `\` 区切りで、共有の根は空）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct At {
    pub share: String,
    pub path: String,
}

impl At {
    fn child(&self, name: &str) -> At {
        At { share: self.share.clone(), path: if self.path.is_empty() { name.to_string() } else { format!("{}\\{name}", self.path) } }
    }

    /// 同じ共有か（名前の大文字小文字は区別しない）
    fn same_share(&self, other: &At) -> bool {
        self.share.eq_ignore_ascii_case(&other.share)
    }
}

/// SMB names are UTF-16. A name travels as the wire string of `fs::name` (an unpaired surrogate as a mark, which the
/// library turns back). The marks of bytes are not a name here: they must not become part of one on the server
fn utf16(path: &str) -> FsResult<Vec<u16>> {
    crate::fs::name::to_wide(path).ok_or_else(|| FsError::new("bad_name", "この名前は、この場所では扱えません"))
}

/// 接続先からの相対パスを、共有の中の場所にする。いちばん上（共有の一覧）は `None`。`..` などは断る
pub fn locate(root: &[String], rel: &str) -> FsResult<Option<At>> {
    for part in root {
        utf16(part)?;
    }
    utf16(rel)?;
    let mut segs: Vec<String> = root.to_vec();
    segs.extend(segments(rel)?.into_iter().map(str::to_string));
    let mut it = segs.into_iter();
    let Some(share) = it.next() else { return Ok(None) };
    Ok(Some(At { share, path: it.collect::<Vec<_>>().join("\\") }))
}

fn need(root: &[String], rel: &str) -> FsResult<At> {
    locate(root, rel)?.ok_or_else(|| FsError::new("invalid", "共有の一覧では、書き込みや削除はできません"))
}

fn ms(t: FileTime) -> i64 {
    t.since_epoch().as_millis() as i64 - FILETIME_EPOCH_MS
}

fn etag_of(modified: i64, size: u64) -> String {
    format!("{modified}-{size}")
}

fn join_rel(rel: &str, name: &str) -> String {
    if rel.is_empty() {
        name.to_string()
    } else {
        format!("{rel}/{name}")
    }
}

fn entry(rel: &str, name: &str, dir: bool, size: u64, modified: i64, hidden: bool) -> DavEntry {
    DavEntry {
        name: name.to_string(),
        path: rel.to_string(),
        kind: if dir { Kind::Dir } else { Kind::File },
        size: if dir { None } else { Some(size) },
        modified: Some(modified),
        hidden,
        mime: None,
        etag: if dir { None } else { Some(etag_of(modified, size)) },
    }
}

fn handle(r: &Resource) -> Option<&ResourceHandle> {
    match r {
        Resource::File(f) => Some(f.handle()),
        Resource::Directory(d) => Some(&d.handle),
        Resource::Pipe(_) => None,
    }
}

async fn close(r: &Resource) {
    if let Some(h) = handle(r) {
        let _ = h.close().await;
    }
}

async fn open(conn: &Conn, at: &At, args: &FileCreateArgs) -> FsResult<Resource> {
    let unc = conn.connect_share(&at.share).await?.with_path(&at.path);
    conn.client.create_file(&unc, args).await.map_err(err)
}

fn read_attrs() -> FileCreateArgs {
    FileCreateArgs::make_open_existing(FileAccessMask::new().with_file_read_attributes(true).with_synchronize(true))
}

/// `at` のファイルの版（読めなければ None）
async fn written_etag(conn: &Conn, at: &At) -> Option<String> {
    let res = open(conn, at, &read_attrs()).await.ok()?;
    let etag = match &res {
        Resource::File(f) => f.get_len().await.ok().map(|size| etag_of(ms(f.handle().modified().into()), size)),
        _ => None,
    };
    close(&res).await;
    etag
}

fn read_data() -> FileCreateArgs {
    let mut a = FileCreateArgs::make_open_existing(FileAccessMask::new().with_file_read_data(true).with_file_read_attributes(true).with_synchronize(true));
    a.options = CreateOptions::new().with_non_directory_file(true);
    a
}

fn delete_access(dir: bool) -> FileCreateArgs {
    let mut a = FileCreateArgs::make_open_existing(FileAccessMask::new().with_delete(true).with_file_read_attributes(true).with_synchronize(true));
    a.options = CreateOptions::new().with_open_reparse_point(true).with_directory_file(dir).with_non_directory_file(!dir);
    a
}

/// 失敗した処理の段階名をエラーメッセージへ添える
pub(super) fn stage(name: &str, mut e: FsError) -> FsError {
    e.message = if let Some(rest) = e.message.strip_prefix("SMB: ") {
        format!("SMB [{name}]: {rest}")
    } else {
        format!("SMB [{name}]: {}", e.message)
    };
    e
}

/// 共有の一覧（ディスクの共有だけ。`C$` などの管理用は出さない）
async fn list_shares(conn: &Conn) -> FsResult<Vec<DavEntry>> {
    use smb_rpc::interface::SrvSvc;

    conn.connect_ipc().await?;
    let pipe = conn.client.open_pipe(&conn.host, "srvsvc").await.map_err(|e| stage("open_pipe", err(e)))?;
    let items: Vec<super::srvsvc::ShareItem> = match pipe.bind::<SrvSvc<_>>().await {
        Ok(mut srvsvc) => srvsvc
            .netr_share_enum(&conn.host)
            .await
            .map_err(|e| stage("netr_share_enum", err(SmbError::RpcError(e))))?
            .into_iter()
            .filter_map(|s| {
                let name = s.netname.as_ref()?.to_string();
                Some(super::srvsvc::ShareItem {
                    name,
                    is_disk: s.share_type.kind() == smb_rpc::interface::ShareKind::Disk,
                })
            })
            .collect(),
        Err(SmbError::InvalidMessage(msg)) if msg.contains("ProposedTransferSyntaxesNotSupported") => {
            super::srvsvc::list_shares_ndr32(&conn.client, &conn.host).await?
        }
        Err(e) => return Err(stage("srvsvc_bind", err(e))),
    };
    let mut out = Vec::new();
    for s in items {
        let name = s.name.trim_end_matches('\0').to_string();
        if name.is_empty() || name.ends_with('$') || !s.is_disk {
            continue;
        }
        out.push(entry(&name, &name, true, 0, 0, false));
    }
    Ok(out)
}

/// フォルダの中の（名前, フォルダか, 大きさ, 更新, 隠しか）
async fn read_dir(conn: &Conn, at: &At, index_only: bool) -> FsResult<Vec<(String, bool, u64, i64, bool)>> {
    let res = open(conn, at, &FileCreateArgs::make_open_existing(DirAccessMask::new().with_list_directory(true).with_synchronize(true).into())).await?;
    let Resource::Directory(dir) = res else {
        close(&res).await;
        return Err(FsError::new("not_dir", "フォルダではありません"));
    };
    let dir = Arc::new(dir);
    let mut out = Vec::new();
    let result: FsResult<()> = async {
        let mut stream = Directory::query::<FileDirectoryInformation>(&dir, "*").await.map_err(err)?;
        while let Some(item) = stream.next().await {
            let i = item.map_err(err)?;
            let name = crate::fs::name::from_wide(&i.file_name);
            if name == "." || name == ".." || (index_only && (i.file_attributes.hidden() || i.file_attributes.reparse_point())) {
                continue;
            }
            out.push((name, i.file_attributes.directory(), i.end_of_file, ms(i.last_write_time), i.file_attributes.hidden()));
        }
        Ok(())
    }
    .await;
    let _ = dir.handle.close().await;
    result?;
    Ok(out)
}

/// フォルダの中身（並び順は決めない）。フォルダ自身は含めない。いちばん上（共有名なし）は、共有の一覧
pub async fn list(conn: &Conn, rel: &str, index_only: bool) -> FsResult<Vec<DavEntry>> {
    let Some(at) = locate(&conn.root, rel)? else { return list_shares(conn).await };
    Ok(read_dir(conn, &at, index_only).await?.into_iter().map(|(name, dir, size, modified, hidden)| entry(&join_rel(rel, &name), &name, dir, size, modified, hidden)).collect())
}

/// `changed` for each change in a folder (CHANGE_NOTIFY), until stopped or the server ends the watch.
/// The list of shares has no changes to tell
pub async fn watch(conn: &Conn, rel: &str, stop: CancellationToken, changed: &(dyn Fn() + Send + Sync)) -> FsResult<()> {
    let Some(at) = locate(&conn.root, rel)? else { return Ok(()) };
    let res = open(conn, &at, &FileCreateArgs::make_open_existing(DirAccessMask::new().with_list_directory(true).with_synchronize(true).into())).await?;
    let Resource::Directory(dir) = res else {
        close(&res).await;
        return Err(FsError::new("not_dir", "フォルダではありません"));
    };
    let dir = Arc::new(dir);
    let filter = NotifyFilter::new().with_file_name(true).with_dir_name(true).with_attributes(true).with_size(true).with_last_write(true).with_creation(true);
    let result = 'watch: loop {
        let stream = match Directory::watch_stream(&dir, filter, false) {
            Ok(stream) => stream,
            Err(e) => break Err(err(e)),
        };
        // 一度に届いた分は、1 回で伝える
        let mut batches = stream.ready_chunks(256);
        loop {
            let batch = tokio::select! {
                _ = stop.cancelled() => break 'watch Ok(()),
                batch = batches.next() => batch,
            };
            let Some(batch) = batch else { break 'watch Ok(()) };
            changed();
            match batch.into_iter().find_map(Result::err) {
                // 変更が多くてサーバーが並べられなかった。頼み直す
                Some(SmbError::BufferTooSmall { .. }) => break,
                Some(e) => break 'watch Err(err(e)),
                None => {}
            }
        }
    };
    // 閉じると、サーバーは待っている通知の要求を終える
    let _ = dir.handle.close().await;
    result
}

pub async fn stat(conn: &Conn, rel: &str) -> FsResult<DavEntry> {
    let name = rel.rsplit('/').next().unwrap_or("").to_string();
    let Some(at) = locate(&conn.root, rel)? else { return Ok(entry(rel, &name, true, 0, 0, false)) };
    let res = open(conn, &at, &read_attrs()).await?;
    let out = match &res {
        Resource::Directory(d) => entry(rel, &name, true, 0, ms(d.handle.modified().into()), false),
        Resource::File(f) => {
            let size = f.get_len().await.map_err(err)?;
            entry(rel, &name, false, size, ms(f.handle().modified().into()), false)
        }
        Resource::Pipe(_) => return Err(FsError::new("invalid", "ファイルでもフォルダでもありません")),
    };
    close(&res).await;
    Ok(out)
}

async fn exists(conn: &Conn, at: &At) -> FsResult<bool> {
    match open(conn, at, &read_attrs()).await {
        Ok(r) => {
            close(&r).await;
            Ok(true)
        }
        Err(e) if e.code == "not_found" => Ok(false),
        Err(e) => Err(e),
    }
}

async fn is_dir(conn: &Conn, at: &At) -> FsResult<bool> {
    let r = open(conn, at, &read_attrs()).await?;
    let dir = r.is_dir();
    close(&r).await;
    Ok(dir)
}

fn dir_args() -> FileCreateArgs {
    FileCreateArgs::make_create_new(FileAttributes::new().with_directory(true), CreateOptions::new().with_directory_file(true))
}

async fn make_dir(conn: &Conn, at: &At) -> FsResult<()> {
    let r = open(conn, at, &dir_args()).await?;
    close(&r).await;
    Ok(())
}

pub async fn mkdir(conn: &Conn, rel: &str) -> FsResult<DavEntry> {
    if rel.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は作れません"));
    }
    let at = need(&conn.root, rel)?;
    if at.path.is_empty() {
        return Err(FsError::new("invalid", "共有は作れません"));
    }
    make_dir(conn, &at).await.map_err(|e| if e.code == "exists" { FsError::new("exists", "同じ名前があります") } else { e })?;
    stat(conn, rel).await
}

/// 1 つを消す（フォルダは空のとき）
async fn delete_one(conn: &Conn, at: &At, dir: bool) -> FsResult<()> {
    let r = open(conn, at, &delete_access(dir)).await?;
    let res = match handle(&r) {
        Some(h) => h.set_info(FileDispositionInformation::default()).await.map_err(err),
        None => Ok(()),
    };
    close(&r).await;
    res
}

async fn reject_link(conn: &Conn, at: &At) -> FsResult<()> {
    let mut args = read_attrs();
    args.options = CreateOptions::new().with_open_reparse_point(true);
    let r = open(conn, at, &args).await?;
    let attrs = match handle(&r) {
        Some(h) => h.query_info::<smbrs::FileBasicInformation>().await.map_err(err),
        None => Err(FsError::new("invalid", "属性を確認できません")),
    };
    close(&r).await;
    if attrs?.file_attributes.reparse_point() {
        return Err(FsError::new("unsupported", "再解析ポイントはたどれません"));
    }
    Ok(())
}

/// Before a folder is deleted or copied: it has no links. Otherwise nothing is started, as it would stop halfway.
/// Returns the size of the files in it
fn check_links<'a>(conn: &'a Conn, at: At, job: Option<&'a Job>) -> BoxFuture<'a, FsResult<u64>> {
    Box::pin(async move {
        let mut total = 0;
        for (name, dir, size, ..) in read_dir(conn, &at, false).await? {
            if let Some(job) = job {
                job.check()?;
            }
            if dir {
                let child = at.child(&name);
                reject_link(conn, &child).await?;
                total += check_links(conn, child, job).await?;
            } else {
                total += size;
            }
        }
        Ok(total)
    })
}

fn remove_path<'a>(conn: &'a Conn, at: At) -> BoxFuture<'a, FsResult<()>> {
    Box::pin(async move {
        reject_link(conn, &at).await?;
        if is_dir(conn, &at).await? {
            for (name, dir, ..) in read_dir(conn, &at, false).await? {
                let child = at.child(&name);
                if dir {
                    remove_path(conn, child).await?;
                } else {
                    delete_one(conn, &child, false).await?;
                }
            }
            delete_one(conn, &at, true).await
        } else {
            delete_one(conn, &at, false).await
        }
    })
}

/// 完全に削除する（元に戻せない）。フォルダは中身ごと
pub async fn remove(conn: &Conn, rel: &str) -> FsResult<()> {
    if rel.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は削除できません"));
    }
    let at = need(&conn.root, rel)?;
    if at.path.is_empty() {
        return Err(FsError::new("invalid", "共有は削除できません"));
    }
    check_parents(conn, &at).await?;
    reject_link(conn, &at).await?;
    if is_dir(conn, &at).await? {
        check_links(conn, at.clone(), None).await?;
    }
    remove_path(conn, at).await
}

/// Removes a single file (never a directory) or an empty directory (never recursively).
pub async fn remove_empty(conn: &Conn, rel: &str, expect_dir: bool) -> FsResult<()> {
    if rel.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は削除できません"));
    }
    let at = need(&conn.root, rel)?;
    if at.path.is_empty() {
        return Err(FsError::new("invalid", "共有は削除できません"));
    }
    check_parents(conn, &at).await?;
    reject_link(conn, &at).await?;
    let dir = is_dir(conn, &at).await?;
    if expect_dir && !dir {
        return Err(FsError::new("not_dir", format!("フォルダではありません: {rel}")));
    }
    if !expect_dir && dir {
        return Err(FsError::new("is_dir", format!("フォルダは削除できません: {rel}")));
    }
    delete_one(conn, &at, expect_dir).await
}

async fn check_parents(conn: &Conn, at: &At) -> FsResult<()> {
    for (i, _) in at.path.match_indices('\\') {
        reject_link(conn, &At { share: at.share.clone(), path: at.path[..i].to_owned() }).await?;
    }
    Ok(())
}

/// フォルダの大きさ（中のファイルの合計）。読むフォルダが `SIZE_DIR_LIMIT` を超えたら、途中までの値で `partial`。
/// 戻り値は（合計の大きさ, ファイルの数, フォルダの数, 途中で止めたか）
pub async fn size(conn: &Conn, rel: &str) -> FsResult<(u64, u64, u64, bool)> {
    size_within(conn, rel, SIZE_DIR_LIMIT).await
}

async fn size_within(conn: &Conn, rel: &str, dir_limit: usize) -> FsResult<(u64, u64, u64, bool)> {
    let (mut size, mut files, mut dirs) = (0u64, 0u64, 0u64);
    let mut queue = vec![rel.to_string()];
    let mut visited = 0usize;
    while let Some(dir) = queue.pop() {
        if visited >= dir_limit {
            return Ok((size, files, dirs, true));
        }
        visited += 1;
        for e in list(conn, &dir, false).await? {
            match e.kind {
                Kind::Dir => {
                    dirs += 1;
                    queue.push(e.path);
                }
                Kind::File => {
                    files += 1;
                    size += e.size.unwrap_or(0);
                }
            }
        }
    }
    Ok((size, files, dirs, false))
}

/// 書きかけのファイルの名前（同じフォルダの、隠しファイル）
fn part_at(dest: &At) -> At {
    staging_at(dest)
}

/// 名前を付け替える（同じ共有の中。`replace` なら、同名を置き換える）
async fn rename(conn: &Conn, from: &At, to: &At, replace: bool) -> FsResult<()> {
    if !from.same_share(to) {
        return Err(FsError::new("unsupported", "共有をまたいだ名前の付け替えはできません"));
    }
    let dir = is_dir(conn, from).await?;
    rename_known(conn, from, to, replace, dir).await
}

/// `rename`（フォルダかどうかが分かっているとき。聞き直さない）
async fn rename_known(conn: &Conn, from: &At, to: &At, replace: bool, dir: bool) -> FsResult<()> {
    let file_name = utf16(&to.path)?.into_iter().collect::<SizedWideString>();
    let r = open(conn, from, &delete_access(dir)).await?;
    let res = match handle(&r) {
        Some(h) => h.set_info(FileRenameInformation { replace_if_exists: replace.into(), root_directory: 0, file_name }).await.map_err(err),
        None => Ok(()),
    };
    close(&r).await;
    res
}

/// 書く前の確認。`if_match` が無ければ作成（同名があれば `exists`）、あれば上書き（版が変わっていたら `precondition`）
async fn check_precondition(conn: &Conn, at: &At, rel: &str, if_match: Option<&str>) -> FsResult<()> {
    let current = match stat(conn, rel).await {
        Ok(e) => Some(e),
        Err(e) if e.code == "not_found" => None,
        Err(e) => return Err(e),
    };
    let _ = at;
    match (if_match, current) {
        (None, Some(_)) => Err(FsError::new("exists", "同じ名前があります")),
        (Some(want), Some(e)) if e.etag.as_deref() != Some(want) => Err(FsError::new("precondition", "読んだあとに、相手のファイルが変わっています")),
        (Some(_), None) => Err(FsError::new("precondition", "読んだあとに、相手のファイルが無くなっています")),
        _ => Ok(()),
    }
}

fn new_file_args() -> FileCreateArgs {
    let mut a = FileCreateArgs::make_create_new(FileAttributes::new(), CreateOptions::new().with_non_directory_file(true));
    a.desired_access = FileAccessMask::new().with_file_write_data(true).with_file_read_attributes(true).with_file_write_attributes(true).with_delete(true).with_synchronize(true);
    a
}

/// コピーの宛先（server-side copy は、宛先にも読む権限を求める）
fn copy_dest_args() -> FileCreateArgs {
    let mut a = new_file_args();
    a.desired_access = a.desired_access.with_file_read_data(true);
    a
}

/// `buf` を埋めるまで読む（ファイルの終わりなら、そこまで）。読めた大きさを返す
async fn read_up_to<F: ReadAt + Sync>(file: &F, buf: &mut [u8], mut pos: u64) -> FsResult<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        let n = file.read_at(&mut buf[filled..], pos).await.map_err(err)?;
        if n == 0 {
            break;
        }
        filled += n;
        pos += n as u64;
    }
    Ok(filled)
}

async fn write_all(file: &smbrs::File, mut data: &[u8], mut offset: u64) -> FsResult<()> {
    while !data.is_empty() {
        let n = file.write_at(data, offset).await.map_err(err)?;
        if n == 0 {
            return Err(FsError::new("io", "SMB: 書き込みが進みません"));
        }
        data = &data[n..];
        offset += n as u64;
    }
    Ok(())
}

/// 1 つ分を書く（書けた大きさを返す）
async fn write_part(file: &smbrs::File, part: Bytes, at: u64) -> FsResult<u64> {
    write_all(file, &part, at).await?;
    Ok(part.len() as u64)
}

/// `rx` の中身を、先頭から順に書く（`BLOCK` ずつ、同時に `DEPTH` 個まで）。書けた大きさを返す
async fn write_stream(file: &smbrs::File, rx: tokio::sync::mpsc::Receiver<Bytes>, size: u64, progress: &Option<Progress>) -> FsResult<u64> {
    let mut next = 0u64;
    let parts = stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|c| (c, rx)) })
        .flat_map(|chunk: Bytes| stream::iter((0..chunk.len()).step_by(BLOCK).map(move |o| chunk.slice(o..(o + BLOCK).min(chunk.len())))))
        .map(|part| {
            let at = next;
            next += part.len() as u64;
            write_part(file, part, at)
        })
        .buffer_unordered(DEPTH);
    let mut parts = std::pin::pin!(parts);
    let mut written = 0u64;
    while let Some(n) = parts.next().await {
        written += n?;
        if let Some(p) = progress {
            p(written, size.max(written));
        }
    }
    Ok(written)
}

/// 中身を受け取りながら書く（`rx` が閉じたら終わり。`size` と合わなければ、書きかけを捨てて失敗にする）
pub async fn put_stream(conn: &Conn, rel: &str, size: u64, if_match: Option<String>, rx: tokio::sync::mpsc::Receiver<Bytes>, progress: Option<Progress>) -> FsResult<DavEntry> {
    Ok(put_stream_tagged(conn, rel, size, if_match, rx, progress).await?.0)
}

/// `put_stream` と同じ。付け替える前に読んだ、書いたファイルの版も返す
pub async fn put_stream_tagged(conn: &Conn, rel: &str, size: u64, if_match: Option<String>, rx: tokio::sync::mpsc::Receiver<Bytes>, progress: Option<Progress>) -> FsResult<(DavEntry, Option<String>)> {
    if rel.is_empty() {
        return Err(FsError::new("invalid", "いちばん上には書けません"));
    }
    let dest = need(&conn.root, rel)?;
    if dest.path.is_empty() {
        return Err(FsError::new("invalid", "共有には書けません"));
    }
    check_precondition(conn, &dest, rel, if_match.as_deref()).await?;
    let tmp = part_at(&dest);
    let res = open(conn, &tmp, &new_file_args()).await?;
    let Resource::File(file) = res else {
        close(&res).await;
        return Err(FsError::new("io", "SMB: 書きかけのファイルを作れません"));
    };
    let written = match write_stream(&file, rx, size, &progress).await {
        Ok(n) if n == size => Ok(()),
        Ok(_) => Err(FsError::new("io", "送信が途中で止まりました")),
        Err(e) => Err(e),
    };
    // A server may only say when the file is closed that it could not write it all
    let closed = file.handle().close().await.map_err(err);
    drop(file);
    if let Err(e) = written.and(closed) {
        let _ = delete_one(conn, &tmp, false).await;
        return Err(e);
    }
    let written = written_etag(conn, &tmp).await;
    // 書いている間に、相手が変わっていないか、もう一度確認してから付け替える
    if let Err(e) = check_precondition(conn, &dest, rel, if_match.as_deref()).await {
        let _ = delete_one(conn, &tmp, false).await;
        return Err(e);
    }
    // A new file never replaces one that appeared meanwhile
    rename_known(conn, &tmp, &dest, if_match.is_some(), false).await.map_err(|mut e| {
        e.message.push_str(&format!("（一時項目が残っている場合があります: {}）", tmp.path));
        e
    })?;
    Ok((stat(conn, rel).await?, written))
}

/// このデバイスのファイルを、SMB の `rel` へ書く（新しく作る。同名があれば `exists`）。
/// `stop` で止めると、書きかけを消してから失敗にする
pub async fn put_local(conn: &Conn, rel: &str, src: &Path, stop: Stop, progress: Option<Progress>) -> FsResult<DavEntry> {
    let file = tokio::fs::File::open(src).await.map_err(|e| FsError::io(&e, src))?;
    let meta = file.metadata().await.map_err(|e| FsError::io(&e, src))?;
    if meta.is_dir() {
        return Err(FsError::new("is_dir", "ファイルではありません"));
    }
    let size = meta.len();
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
    let rx = until_stopped(stop, rx);
    let (read, put) = futures_util::join!(send_file(file, size, src, tx), put_stream(conn, rel, size, None, rx, progress));
    // 読めなかったときは、書く側の「途中で止まりました」より、読めなかった理由を返す
    read?;
    put
}

/// このデバイスのファイルを読んで、`tx` へ順に渡す。読むのは `size` まで（読んでいる間に伸びた分は送らない）
async fn send_file(file: tokio::fs::File, size: u64, src: &Path, tx: tokio::sync::mpsc::Sender<Bytes>) -> FsResult<()> {
    let mut file = file.take(size);
    loop {
        let mut buf = vec![0u8; 4 * BLOCK];
        let mut filled = 0;
        while filled < buf.len() {
            let n = file.read(&mut buf[filled..]).await.map_err(|e| FsError::io(&e, src))?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            return Ok(());
        }
        buf.truncate(filled);
        // 書く側が先に止まった（失敗）。理由は書く側が返す
        if tx.send(Bytes::from(buf)).await.is_err() {
            return Ok(());
        }
    }
}

/// サーバーの中でコピーする（`FSCTL_SRV_COPYCHUNK`。中身はネットワークを通らない）。サーバーの上限に収まるよう、`SRV_COPY_CHUNKS` 個ずつ要求する。
/// 全部を運ぶ前に中止されたら `false`。`sent` には、進み具合に数えた大きさが残る
async fn srv_copy(from: &smbrs::File, to: &smbrs::File, total: u64, job: &Job, sent: &mut u64) -> smbrs::Result<bool> {
    to.set_len(total).await?;
    let key = from.fsctl(SrvRequestResumeKeyRequest(())).await?.resume_key;
    let mut pos = 0u64;
    while pos < total {
        if job.stopped() {
            return Ok(false);
        }
        let chunks: Vec<SrvCopychunkItem> = (0..SRV_COPY_CHUNKS as u64)
            .map(|i| pos + i * BLOCK as u64)
            .take_while(|&s| s < total)
            .map(|s| SrvCopychunkItem { source_offset: s, target_offset: s, length: (total - s).min(BLOCK as u64) as u32 })
            .collect();
        let res = to.fsctl(SrvCopychunkCopy { source_key: key, chunks }).await?;
        let wrote = u64::from(res.total_bytes_written);
        if wrote == 0 {
            return Err(SmbError::InvalidState("server-side copy: コピーが進みません".to_string()));
        }
        job.carried(wrote);
        *sent += wrote;
        pos += wrote;
    }
    Ok(true)
}

/// 1 つ分を読んで、同じ位置へ書く（運んだ大きさを返す）
async fn copy_block(from: &smbrs::File, to: &smbrs::File, pos: u64, total: u64) -> FsResult<u64> {
    let mut buf = vec![0u8; (total - pos).min(BLOCK as u64) as usize];
    let n = read_up_to(from, &mut buf, pos).await?;
    write_all(to, &buf[..n], pos).await?;
    Ok(n as u64)
}

/// 読んで書いてコピーする（server-side copy が使えないとき。`BLOCK` ずつ、同時に `DEPTH` 個まで）。`from` と `to` は、別の接続でもよい
async fn copy_by_client(from: &smbrs::File, to: &smbrs::File, total: u64, job: &Job) -> FsResult<()> {
    let mut running = FuturesUnordered::new();
    let mut next = 0u64;
    loop {
        // Nothing new is asked for once the job is to stop. What was asked is waited for, so the handles can be closed
        while running.len() < DEPTH && next < total && !job.stopped() {
            running.push(copy_block(from, to, next, total));
            next += BLOCK as u64;
        }
        match running.next().await {
            Some(n) => job.carried(n?),
            None if next >= total => return Ok(()),
            None => return Err(aborted()),
        }
    }
}

/// 1 つのファイルを、一時の名前へ書き写してから付け替える。`src` は `source`、`dst` は `conn` で開く。
/// 2 つが同じ接続なら、まずサーバーの中でコピーする
async fn copy_file(source: &Conn, src: &At, conn: &Conn, dst: &At, job: &Job) -> FsResult<()> {
    let r = open(source, src, &read_data()).await?;
    let Resource::File(from) = r else {
        close(&r).await;
        return Err(FsError::new("is_dir", "ファイルではありません"));
    };
    let tmp = part_at(dst);
    job.temp(&tmp);
    // 書くだけの権限の共有では、読む権限を付けて開けない（そのときは server-side copy を使わない）
    let w = match open(conn, &tmp, &copy_dest_args()).await {
        Err(e) if e.code == "denied" => open(conn, &tmp, &new_file_args()).await,
        other => other,
    };
    let w = match w {
        Ok(w) => w,
        Err(e) => {
            let _ = from.handle().close().await;
            return Err(e);
        }
    };
    let Resource::File(to) = w else {
        close(&w).await;
        let _ = from.handle().close().await;
        return Err(FsError::new("io", "SMB: 書きかけのファイルを作れません"));
    };
    let copied: FsResult<()> = async {
        let total = from.get_len().await.map_err(err)?;
        job.expects(total);
        let off = if src.same_share(dst) { &conn.srv_copy_off_same } else { &conn.srv_copy_off_cross };
        if std::ptr::eq(source, conn) && total > 0 && to.access().file_read_data() && !off.load(Ordering::Relaxed) {
            let mut sent = 0;
            match srv_copy(&from, &to, total, job, &mut sent).await {
                Ok(true) => return Ok(()),
                Ok(false) => return Err(aborted()),
                Err(e) => {
                    let e = err(e);
                    if e.code == "offline" {
                        return Err(e);
                    }
                    // この接続では、もう試さない（対応していないサーバーで、毎回失敗しないように）
                    off.store(true, Ordering::Relaxed);
                    // 失敗の文には共有のパスが入ることがあるので、種類のみ
                    eprintln!("[smb] server-side copy が使えないので、読んで書きます: {}", e.code);
                    job.retract(sent);
                    to.set_len(0).await.map_err(err)?;
                }
            }
        }
        copy_by_client(&from, &to, total, job).await
    }
    .await;
    if from.handle().close().await.is_ok() {
        job.step();
    }
    // A server may only say when the file is closed that it could not write it all
    let closed = to.handle().close().await.map_err(err);
    if closed.is_ok() {
        job.step();
    }
    let put = match copied.and(closed) {
        Ok(()) => rename_known(conn, &tmp, dst, false, false).await,
        Err(e) => Err(e),
    };
    match put {
        Ok(()) => job.gone(&tmp),
        // The source is whole, so nothing is lost with the temporary file
        Err(_) => job.discard(conn, &tmp).await,
    }
    put
}

/// コピーする（フォルダは中身ごと）。ファイルは、`gate` の数まで同時に運ぶ。
/// 失敗しても、始めた他のコピーは最後まで待つ（途中で止めると、一時のファイルが残る）。最初の失敗を返す
fn copy_path<'a>(conn: &'a Conn, src: At, dst: At, dir: bool, gate: &'a Semaphore, job: &'a Job) -> BoxFuture<'a, FsResult<()>> {
    Box::pin(async move {
        let permit = gate.acquire().await.map_err(|_| aborted())?;
        job.check()?;
        reject_link(conn, &src).await?;
        if !dir {
            copy_file(conn, &src, conn, &dst, job).await?;
            job.made(dst, false);
            drop(permit);
            return Ok(());
        }
        make_dir(conn, &dst).await?;
        job.made(dst.clone(), true);
        let children = read_dir(conn, &src, false).await?;
        drop(permit);
        let results = futures_util::future::join_all(children.into_iter().map(|(name, child_dir, ..)| copy_path(conn, src.child(&name), dst.child(&name), child_dir, gate, job))).await;
        results.into_iter().collect::<FsResult<Vec<()>>>().map(|_| ())
    })
}

static STAGING_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// A new hidden name next to `dest`. Items are copied there first, so an unfinished copy never has the real name
fn staging_at(dest: &At) -> At {
    let n = STAGING_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let name = format!(".fixplor-{nanos:x}-{n}.part");
    let path = match dest.path.rsplit_once('\\') {
        Some((dir, _)) => format!("{dir}\\{name}"),
        None => name,
    };
    At { share: dest.share.clone(), path }
}

/// Copies to a staging name, then renames. A failed or cancelled copy leaves nothing at the destination, and a
/// cancelled one removes what it made at the staging name. `overwrite` replaces what is at `to` only after the copy is complete
async fn copy_into_place(conn: &Conn, from: &At, to: &At, dir: bool, overwrite: bool, job: &Job) -> FsResult<()> {
    let tmp = staging_at(to);
    // A folder is there from the first step on. A file has this name only once it is whole
    if dir {
        job.temp(&tmp);
    }
    let gate = Semaphore::new(FILES_AT_ONCE);
    if let Err(mut e) = copy_path(conn, from.clone(), tmp.clone(), dir, &gate, job).await {
        if job.stopped() {
            return Err(job.give_up(conn, &tmp).await);
        }
        // A lost reply is not proof of ownership. Never recursively clean a path.
        e.message.push_str(&format!("（一時項目が残っている場合があります: {}）", tmp.path));
        return Err(e);
    }
    if !dir {
        job.temp(&tmp);
    }
    rename_known(conn, &tmp, to, overwrite && !dir, dir).await.map_err(|mut e| {
        e.message.push_str(&format!("（一時項目が残っている場合があります: {}）", tmp.path));
        e
    })?;
    job.gone(&tmp);
    Ok(())
}

/// The transfer itself is done, but its result could not be read. `partial` keeps it from being taken for a plain failure (and from being repeated)
async fn stat_done(conn: &Conn, rel: &str) -> FsResult<DavEntry> {
    stat(conn, rel).await.map_err(|e| FsError::new("partial", format!("終わりましたが、結果を確認できませんでした: {}", e.message)))
}

/// 移動・コピーの前の確認。同じもの・自分の中へは断る。宛先に同名があれば、上書きのときだけ続ける
async fn check_transfer(conn: &Conn, from: &At, to: &At, overwrite: bool, moving: bool) -> FsResult<()> {
    let norm = |a: &At| format!("{}\\{}", a.share.to_lowercase(), a.path.to_lowercase());
    let dir_of = |a: &At| format!("{}\\", norm(a).trim_end_matches('\\'));
    if norm(from) == norm(to) {
        return Err(FsError::new("same_path", "移す元と先が同じです"));
    }
    if norm(to).starts_with(&dir_of(from)) {
        return Err(FsError::new("into_self", "フォルダを自分の中へは移せません"));
    }
    if moving && norm(from).starts_with(&dir_of(to)) {
        return Err(FsError::new("into_self", "元を含むフォルダへは、重ねて移せません"));
    }
    if exists(conn, to).await? && !overwrite {
        return Err(FsError::new("exists", "宛先に同じ名前があります"));
    }
    Ok(())
}

fn need_path(root: &[String], rel: &str) -> FsResult<At> {
    let at = need(root, rel)?;
    if at.path.is_empty() {
        return Err(FsError::new("invalid", "共有そのものは動かせません"));
    }
    Ok(at)
}

mod job;
use job::Job;
mod moves;
pub(crate) use moves::{move_streams, put_zone};

pub async fn mv(conn: &Conn, from: &str, to: &str, overwrite: bool, stop: Stop, progress: Option<Progress>) -> FsResult<DavEntry> {
    if from.is_empty() || to.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は動かせません"));
    }
    let (f, t) = (need_path(&conn.root, from)?, need_path(&conn.root, to)?);
    let job = Job::new(stop, progress);
    job.bounded_move(&[conn], async {
        check_transfer(conn, &f, &t, overwrite, true).await?;
        check_parents(conn, &f).await?;
        check_parents(conn, &t).await?;
        if f.same_share(&t) {
            job.if_given_up("サーバーが応答しないため、移動できたか確認できません");
            rename(conn, &f, &t, overwrite).await?;
            job.arrived();
            job.if_given_up("移動しましたが、サーバーが応答しないため結果を確認できません");
        } else {
            moves::across(conn, &f, &t, overwrite, &job).await?;
        }
        stat_done(conn, to).await
    })
    .await
}

pub async fn copy(conn: &Conn, from: &str, to: &str, overwrite: bool, stop: Stop, progress: Option<Progress>) -> FsResult<DavEntry> {
    if from.is_empty() || to.is_empty() {
        return Err(FsError::new("invalid", "いちばん上はコピーできません"));
    }
    let (f, t) = (need_path(&conn.root, from)?, need_path(&conn.root, to)?);
    let job = Job::new(stop, progress);
    job.bounded(&[conn], async {
        check_transfer(conn, &f, &t, overwrite, false).await?;
        let dir = is_dir(conn, &f).await?;
        if dir {
            reject_link(conn, &f).await?;
            job.expects(check_links(conn, f.clone(), Some(&job)).await?);
        }
        copy_into_place(conn, &f, &t, dir, overwrite, &job).await?;
        job.if_given_up("コピーしましたが、サーバーが応答しないため結果を確認できません");
        stat_done(conn, to).await
    })
    .await
}

/// Copies one file of another place to `to_rel`, which must not exist. The bytes pass neither the screen nor a local
/// file. Two places of one account on one server are served by one connection, which can copy inside a share
pub async fn copy_between(source: &Conn, from_rel: &str, conn: &Conn, to_rel: &str, stop: Stop, progress: Option<Progress>) -> FsResult<DavEntry> {
    let (f, t) = (need_path(&source.root, from_rel)?, need_path(&conn.root, to_rel)?);
    let reader = if conn.same_login(source) { conn } else { source };
    let job = Job::new(stop, progress);
    job.bounded(&[conn, source], async {
        check_parents(reader, &f).await?;
        check_parents(conn, &t).await?;
        reject_link(reader, &f).await?;
        if exists(conn, &t).await? {
            return Err(FsError::new("exists", "宛先に同じ名前があります"));
        }
        if let Err(mut e) = copy_file(reader, &f, conn, &t, &job).await {
            if job.stopped() {
                return Err(job.give_up(conn, &t).await);
            }
            if let Some(path) = job.stuck() {
                e.message.push_str(&format!("（一時項目が残っている場合があります: {path}）"));
            }
            return Err(e);
        }
        job.if_given_up("コピーしましたが、サーバーが応答しないため結果を確認できません");
        stat_done(conn, to_rel).await
    })
    .await
}

/// ファイルの大きさ（フォルダは `not_found`）
pub async fn file_size(conn: &Conn, rel: &str) -> FsResult<u64> {
    let e = stat(conn, rel).await?;
    if e.kind == Kind::Dir {
        return Err(FsError::new("not_found", "ファイルではありません"));
    }
    Ok(e.size.unwrap_or(0))
}

pub use crate::sftp::ops::Range;

/// `range` の長さをそのままメモリに確保するので、上限は呼ぶ側で確認すること
pub async fn read_range(conn: &Conn, rel: &str, range: Range) -> FsResult<Vec<u8>> {
    let at = need(&conn.root, rel)?;
    let r = open(conn, &at, &read_data()).await?;
    let Resource::File(file) = r else {
        close(&r).await;
        return Err(FsError::new("not_found", "ファイルではありません"));
    };
    let mut out = vec![0u8; range.len() as usize];
    let res = read_full_range(&file, &mut out, range.start).await;
    let _ = file.handle().close().await;
    res?;
    Ok(out)
}

/// `out` を、`start` から埋める（`BLOCK` ずつ、同時に `DEPTH` 個まで読む）。途中でファイルが終わったら失敗
// この future は Send が要る（`tauri::async_runtime::spawn` の中で使う）。stream の組み合わせ（クロージャーが参照を返す）だと、
// コンパイラーが Send を証明できないので、名前のある async fn を FuturesUnordered に積む
async fn read_full_range<F: ReadAt + Sync>(file: &F, out: &mut [u8], start: u64) -> FsResult<()> {
    let mut parts = out.chunks_mut(BLOCK).enumerate();
    let mut running = futures_util::stream::FuturesUnordered::new();
    loop {
        while running.len() < DEPTH {
            let Some((i, part)) = parts.next() else { break };
            running.push(read_exact_at(file, part, start + (i * BLOCK) as u64));
        }
        match running.next().await {
            Some(r) => r?,
            None => return Ok(()),
        }
    }
}

/// `part` をちょうど埋める。途中でファイルが終わったら失敗
async fn read_exact_at<F: ReadAt + Sync>(file: &F, part: &mut [u8], pos: u64) -> FsResult<()> {
    let want = part.len();
    if read_up_to(file, part, pos).await? < want {
        return Err(FsError::new("io", "ファイルの途中で読み取りが終わりました"));
    }
    Ok(())
}

/// `file` の中身を、`out`（パスは `path`）へ先頭から順に書く（読むのは `BLOCK` ずつ、同時に `DEPTH` 個まで）。
/// 読んでいる間にファイルが短くなったら、読めたところまで
async fn read_into(file: &smbrs::File, total: u64, out: &mut tokio::fs::File, path: &Path, progress: &Option<Progress>) -> FsResult<()> {
    let blocks = stream::iter((0..total).step_by(BLOCK))
        .map(move |pos| async move {
            let want = (total - pos).min(BLOCK as u64) as usize;
            let mut buf = vec![0u8; want];
            let n = read_up_to(file, &mut buf, pos).await?;
            buf.truncate(n);
            Ok::<_, FsError>((buf, want))
        })
        .buffered(DEPTH);
    let mut blocks = std::pin::pin!(blocks);
    let mut done = 0u64;
    while let Some(block) = blocks.next().await {
        let (buf, want) = block?;
        out.write_all(&buf).await.map_err(|e| FsError::io(&e, path))?;
        done += buf.len() as u64;
        if let Some(p) = progress {
            p(done, total.max(done));
        }
        if buf.len() < want {
            break;
        }
    }
    out.flush().await.map_err(|e| FsError::io(&e, path))
}

/// Removes a partially written local file if the future returns an error or is aborted (dropped).
struct RemoveOnDrop(Option<std::path::PathBuf>);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// SMB のファイルを、このデバイスの `path` へ書く（`fresh` なら新しく作る。同名があれば失敗）。失敗や中止では、書きかけを消す
async fn receive(conn: &Conn, rel: &str, path: &Path, fresh: bool, progress: &Option<Progress>) -> FsResult<()> {
    let at = need(&conn.root, rel)?;
    let r = open(conn, &at, &read_data()).await?;
    let Resource::File(file) = r else {
        close(&r).await;
        return Err(FsError::new("not_found", "ファイルではありません"));
    };
    let mut guard = RemoveOnDrop(None);
    let res: FsResult<()> = async {
        let total = file.get_len().await.map_err(err)?;
        let mut opts = tokio::fs::OpenOptions::new();
        opts.write(true);
        if fresh {
            opts.create_new(true);
        } else {
            opts.create(true).truncate(true);
        }
        let mut out = opts.open(path).await.map_err(|e| FsError::io(&e, path))?;
        guard.0 = Some(path.to_path_buf());
        read_into(&file, total, &mut out, path, progress).await?;
        out.sync_all().await.map_err(|e| FsError::io(&e, path))
    }
    .await;
    let _ = file.handle().close().await;
    if res.is_ok() {
        guard.0 = None;
    }
    res
}

/// `rel` の中身を、先頭から順に `tx` へ渡す。受け取る側がやめたら、そこで終わる
pub async fn stream_to(conn: &Conn, rel: &str, tx: tokio::sync::mpsc::Sender<Bytes>) -> FsResult<()> {
    let at = need(&conn.root, rel)?;
    let r = open(conn, &at, &read_data()).await?;
    let Resource::File(file) = r else {
        close(&r).await;
        return Err(FsError::new("not_found", "ファイルではありません"));
    };
    let res: FsResult<()> = async {
        let total = file.get_len().await.map_err(err)?;
        let mut pos = 0u64;
        while pos < total {
            let mut buf = vec![0u8; (total - pos).min(4 * BLOCK as u64) as usize];
            read_full_range(&file, &mut buf, pos).await?;
            pos += buf.len() as u64;
            if tx.send(Bytes::from(buf)).await.is_err() {
                break;
            }
        }
        Ok(())
    }
    .await;
    let _ = file.handle().close().await;
    res
}

/// SMB のファイルを、このデバイスの `dest` へ新しく受け取る（同名があれば `exists`）。
/// 一時の名前へ書いてから付け替える
pub async fn get_local(conn: &Conn, rel: &str, dest: &Path, progress: Option<Progress>) -> FsResult<crate::fs::Entry> {
    let tmp = crate::fs::write_temp_for(dest)?;
    receive(conn, rel, &tmp, true, &progress).await?;
    crate::fs::commit_new(&tmp, dest)
}

/// ファイルを、`dest` へ受け取る（`dest.part` へ書き終えてから付け替える。失敗・中止では `.part` を残さない）
pub async fn download(conn: &Conn, rel: &str, dest: &Path, progress: Option<Progress>) -> FsResult<()> {
    let part = crate::fs::write_temp_for(dest)?;
    let mut guard = RemoveOnDrop(None);
    receive(conn, rel, &part, true, &progress).await?;
    guard.0 = Some(part.clone());
    let res = crate::fs::publish(&part, dest, false).map_err(|e| FsError::io(&e, dest));
    if res.is_ok() {
        guard.0 = None;
    }
    res
}

#[cfg(test)]
mod range_tests {
    use super::*;

    struct Source {
        end: u64,
    }

    impl ReadAt for Source {
        async fn read_at(&self, buf: &mut [u8], offset: u64) -> smbrs::Result<usize> {
            assert!(buf.len() <= BLOCK);
            // 短い読み取りも返す。次の読み取りは実際に読めた位置から続く。
            let n = buf.len().min(BLOCK / 2).min(self.end.saturating_sub(offset) as usize);
            for (i, b) in buf[..n].iter_mut().enumerate() {
                *b = ((offset + i as u64) % 251) as u8;
            }
            Ok(n)
        }
    }

    #[tokio::test]
    async fn 十六メガを超えても指定の末尾まで返す() {
        let mut out = vec![0; 17 * BLOCK];
        let start = 13;
        let source = Source { end: start + out.len() as u64 };
        read_full_range(&source, &mut out, start).await.unwrap();
        assert!(out.iter().enumerate().all(|(i, &b)| b == ((start + i as u64) % 251) as u8));
    }

    #[tokio::test]
    async fn 途中でファイルが短くなったら失敗を返す() {
        assert!(read_full_range(&Source { end: 3 }, &mut [0; 4], 0).await.is_err());
    }

    #[test]
    fn remove_on_drop_deletes_file_unless_disarmed() {
        let dir = tempfile::tempdir().unwrap();
        let partial = dir.path().join("partial.tmp");
        std::fs::write(&partial, b"part").unwrap();
        {
            let _guard = RemoveOnDrop(Some(partial.clone()));
        }
        assert!(!partial.exists(), "armed guard must remove partial file on drop");

        let kept = dir.path().join("kept.tmp");
        std::fs::write(&kept, b"done").unwrap();
        {
            let mut guard = RemoveOnDrop(Some(kept.clone()));
            guard.0 = None;
        }
        assert!(kept.exists(), "disarmed guard must keep finished file");
    }
}
