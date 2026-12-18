//! SMB の置き場所への操作（一覧・作成・書き込み・移動・コピー・削除・大きさ・読み出し）。
//! 失敗は、ローカルの `fs_*`・WebDAV・SFTP と同じ `FsError.code` に写す。
//!
//! 黙って上書きしない決まり（SFTP と同じ）:
//!  - 作成は、同名があれば `exists`
//!  - 上書きは、一覧で読んだ「版」（更新時刻と大きさ。`DavEntry.etag`）が同じときだけ。変わっていれば `precondition`
//!  - 移動・コピーは、上書きを明示したときだけ上書きする
//!
//! 書き込みは、同じフォルダの一時の名前（`.名前.fixplor-part`）へ書いてから付け替える。
//! 移動は、同じ共有の中だけ。共有をまたぐ移動は、コピーして消す。

use super::pool::Conn;
use crate::fs::{FsError, FsResult, Kind};
use crate::webdav::url::segments;
use crate::webdav::{DavEntry, Progress, SIZE_DIR_LIMIT};
use bytes::Bytes;
use futures_util::future::BoxFuture;
use futures_util::StreamExt;
use smbrs::binrw_util::prelude::FileTime;
use smbrs::{
    CreateOptions, DirAccessMask, Directory, Error as SmbError, FileAccessMask, FileAttributes, FileCreateArgs, FileDirectoryInformation, FileDispositionInformation, FileRenameInformation, GetLen, ReadAt, Resource,
    ResourceHandle, Status, WriteAt,
};
use std::path::Path;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;

/// 1 回に読み書きする大きさ
const BLOCK: usize = 1024 * 1024;

/// 1601-01-01 から 1970-01-01 までのミリ秒
const FILETIME_EPOCH_MS: i64 = 11_644_473_600_000;

/// SMB の失敗を、`FsError` にする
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

/// 画面のパス（接続先からの相対）を、共有の中の場所にする。いちばん上（共有の一覧）は `None`。`..` などは断る
pub fn locate(root: &[String], rel: &str) -> FsResult<Option<At>> {
    let mut segs: Vec<String> = root.to_vec();
    segs.extend(segments(rel)?.into_iter().map(str::to_string));
    let mut it = segs.into_iter();
    let Some(share) = it.next() else { return Ok(None) };
    Ok(Some(At { share, path: it.collect::<Vec<_>>().join("\\") }))
}

fn need(root: &[String], rel: &str) -> FsResult<At> {
    locate(root, rel)?.ok_or_else(|| FsError::new("invalid", "共有の一覧には、書いたり消したりできません"))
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

/// 共有の中の場所を開く
async fn open(conn: &Conn, at: &At, args: &FileCreateArgs) -> FsResult<Resource> {
    let unc = conn.connect_share(&at.share).await?.with_path(&at.path);
    conn.client.create_file(&unc, args).await.map_err(err)
}

fn read_attrs() -> FileCreateArgs {
    FileCreateArgs::make_open_existing(FileAccessMask::new().with_file_read_attributes(true).with_synchronize(true))
}

fn read_data() -> FileCreateArgs {
    let mut a = FileCreateArgs::make_open_existing(FileAccessMask::new().with_file_read_data(true).with_file_read_attributes(true).with_synchronize(true));
    a.options = CreateOptions::new().with_non_directory_file(true);
    a
}

fn delete_access(dir: bool) -> FileCreateArgs {
    let mut a = FileCreateArgs::make_open_existing(FileAccessMask::new().with_delete(true).with_file_read_attributes(true).with_synchronize(true));
    a.options = if dir { CreateOptions::new().with_directory_file(true) } else { CreateOptions::new().with_non_directory_file(true) };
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
            let name = i.file_name.to_string();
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

fn remove_path<'a>(conn: &'a Conn, at: At) -> BoxFuture<'a, FsResult<()>> {
    Box::pin(async move {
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

/// 完全に削除する（元に戻せない。確認は画面が先に取る）。フォルダは中身ごと
pub async fn remove(conn: &Conn, rel: &str) -> FsResult<()> {
    if rel.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は消せません"));
    }
    let at = need(&conn.root, rel)?;
    if at.path.is_empty() {
        return Err(FsError::new("invalid", "共有は消せません"));
    }
    remove_path(conn, at).await
}

/// フォルダの大きさ（中のファイルの合計）。読むフォルダが `SIZE_DIR_LIMIT` を超えたら、途中までの値で `partial`。
/// 戻り値は（合計の大きさ, ファイルの数, フォルダの数, 途中で止めたか）
pub async fn size(conn: &Conn, rel: &str) -> FsResult<(u64, u64, u64, bool)> {
    let (mut size, mut files, mut dirs) = (0u64, 0u64, 0u64);
    let mut queue = vec![rel.to_string()];
    let mut visited = 0usize;
    while let Some(dir) = queue.pop() {
        if visited >= SIZE_DIR_LIMIT {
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
    let (dir, name) = dest.path.rsplit_once('\\').unwrap_or(("", &dest.path));
    let tmp = format!(".{name}.fixplor-part");
    At { share: dest.share.clone(), path: if dir.is_empty() { tmp } else { format!("{dir}\\{tmp}") } }
}

/// 名前を付け替える（同じ共有の中。`replace` なら、同名を置き換える）
async fn rename(conn: &Conn, from: &At, to: &At, replace: bool) -> FsResult<()> {
    if !from.same_share(to) {
        return Err(FsError::new("unsupported", "共有をまたいだ名前の付け替えはできません"));
    }
    let dir = is_dir(conn, from).await?;
    let r = open(conn, from, &delete_access(dir)).await?;
    let res = match handle(&r) {
        Some(h) => h.set_info(FileRenameInformation { replace_if_exists: replace.into(), root_directory: 0, file_name: to.path.as_str().into() }).await.map_err(err),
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
    let mut a = FileCreateArgs::make_overwrite(FileAttributes::new(), CreateOptions::new().with_non_directory_file(true));
    a.desired_access = FileAccessMask::new().with_file_write_data(true).with_file_read_attributes(true).with_file_write_attributes(true).with_delete(true).with_synchronize(true);
    a
}

/// 全部書く（途中で止まらない）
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

/// 中身を受け取りながら書く（`rx` が閉じたら終わり。`size` と合わなければ、書きかけを捨てて失敗にする）
pub async fn put_stream(conn: &Conn, rel: &str, size: u64, if_match: Option<String>, mut rx: tokio::sync::mpsc::Receiver<Bytes>, progress: Option<Progress>) -> FsResult<DavEntry> {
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
    let mut done = 0u64;
    let written: FsResult<()> = async {
        while let Some(chunk) = rx.recv().await {
            for part in chunk.chunks(BLOCK) {
                write_all(&file, part, done).await?;
                done += part.len() as u64;
            }
            if let Some(p) = &progress {
                p(done, size);
            }
        }
        if done != size {
            return Err(FsError::new("io", "送信が途中で止まりました"));
        }
        Ok(())
    }
    .await;
    let _ = file.handle().close().await;
    drop(file);
    if let Err(e) = written {
        let _ = delete_one(conn, &tmp, false).await;
        return Err(e);
    }
    // 書いている間に、相手が変わっていないか、もう一度確認してから付け替える
    if let Err(e) = check_precondition(conn, &dest, rel, if_match.as_deref()).await {
        let _ = delete_one(conn, &tmp, false).await;
        return Err(e);
    }
    rename(conn, &tmp, &dest, true).await?;
    stat(conn, rel).await
}

/// 1 つのファイルを、一時の名前へ書き写してから付け替える
async fn copy_file(conn: &Conn, src: &At, dst: &At) -> FsResult<()> {
    let r = open(conn, src, &read_data()).await?;
    let Resource::File(from) = r else {
        close(&r).await;
        return Err(FsError::new("is_dir", "ファイルではありません"));
    };
    let tmp = part_at(dst);
    let w = match open(conn, &tmp, &new_file_args()).await {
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
        let mut buf = vec![0u8; BLOCK];
        let mut pos = 0u64;
        while pos < total {
            let n = from.read_at(&mut buf, pos).await.map_err(err)?;
            if n == 0 {
                break;
            }
            write_all(&to, &buf[..n], pos).await?;
            pos += n as u64;
        }
        Ok(())
    }
    .await;
    let _ = from.handle().close().await;
    let _ = to.handle().close().await;
    if let Err(e) = copied {
        let _ = delete_one(conn, &tmp, false).await;
        return Err(e);
    }
    rename(conn, &tmp, dst, true).await
}

fn copy_path<'a>(conn: &'a Conn, src: At, dst: At) -> BoxFuture<'a, FsResult<()>> {
    Box::pin(async move {
        if is_dir(conn, &src).await? {
            make_dir(conn, &dst).await?;
            for (name, ..) in read_dir(conn, &src, false).await? {
                copy_path(conn, src.child(&name), dst.child(&name)).await?;
            }
            Ok(())
        } else {
            copy_file(conn, &src, &dst).await
        }
    })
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

pub async fn mv(conn: &Conn, from: &str, to: &str, overwrite: bool) -> FsResult<DavEntry> {
    if from.is_empty() || to.is_empty() {
        return Err(FsError::new("invalid", "いちばん上は動かせません"));
    }
    let (f, t) = (need_path(&conn.root, from)?, need_path(&conn.root, to)?);
    check_transfer(conn, &f, &t, overwrite, true).await?;
    if exists(conn, &t).await? {
        remove_path(conn, t.clone()).await?;
    }
    if f.same_share(&t) {
        rename(conn, &f, &t, false).await?;
    } else {
        copy_path(conn, f.clone(), t).await?;
        remove_path(conn, f).await?;
    }
    stat(conn, to).await
}

pub async fn copy(conn: &Conn, from: &str, to: &str, overwrite: bool) -> FsResult<DavEntry> {
    if from.is_empty() || to.is_empty() {
        return Err(FsError::new("invalid", "いちばん上はコピーできません"));
    }
    let (f, t) = (need_path(&conn.root, from)?, need_path(&conn.root, to)?);
    check_transfer(conn, &f, &t, overwrite, false).await?;
    if exists(conn, &t).await? {
        // ファイルをファイルで上書きするときは、書き終えてから付け替える（途中で失敗しても、前の中身が残る）。それ以外は、先に消す
        let both_files = !is_dir(conn, &f).await? && !is_dir(conn, &t).await?;
        if !both_files {
            remove_path(conn, t.clone()).await?;
        }
    }
    copy_path(conn, f, t).await?;
    stat(conn, to).await
}

/// ファイルの大きさ（表示の中継用。フォルダは `not_found`）
pub async fn file_size(conn: &Conn, rel: &str) -> FsResult<u64> {
    let e = stat(conn, rel).await?;
    if e.kind == Kind::Dir {
        return Err(FsError::new("not_found", "ファイルではありません"));
    }
    Ok(e.size.unwrap_or(0))
}

/// 読む範囲（先頭からのバイト位置。`end` を含む）。SFTP と同じ
pub use crate::sftp::ops::Range;

/// ファイルの一部を読む（表示の中継用）
pub async fn read_range(conn: &Conn, rel: &str, range: Range) -> FsResult<Vec<u8>> {
    let at = need(&conn.root, rel)?;
    let r = open(conn, &at, &read_data()).await?;
    let Resource::File(file) = r else {
        close(&r).await;
        return Err(FsError::new("not_found", "ファイルではありません"));
    };
    // 応答全体の上限は中継側で確認済み。1 回の読み取りだけを小分けにし、末尾まで返す。
    let mut out = vec![0u8; range.len() as usize];
    let res = read_full_range(&file, &mut out, range.start).await;
    let _ = file.handle().close().await;
    res?;
    Ok(out)
}

async fn read_full_range(file: &impl ReadAt, out: &mut [u8], start: u64) -> FsResult<()> {
    let mut filled = 0;
    while filled < out.len() {
        let end = (filled + BLOCK).min(out.len());
        let n = file.read_at(&mut out[filled..end], start + filled as u64).await.map_err(err)?;
        if n == 0 {
            return Err(FsError::new("io", "ファイルの途中で読み取りが終わりました"));
        }
        filled += n;
    }
    Ok(())
}

/// ファイルを、`dest` へ受け取る（`dest.part` へ書き終えてから付け替える。失敗では `.part` を残さない）
pub async fn download(conn: &Conn, rel: &str, dest: &Path, progress: Option<Progress>) -> FsResult<()> {
    let at = need(&conn.root, rel)?;
    let r = open(conn, &at, &read_data()).await?;
    let Resource::File(file) = r else {
        close(&r).await;
        return Err(FsError::new("not_found", "ファイルではありません"));
    };
    let part = std::path::PathBuf::from(format!("{}.part", dest.display()));
    let res = async {
        let total = file.get_len().await.map_err(err)?;
        let mut out = tokio::fs::File::create(&part).await.map_err(|e| FsError::io(&e, &part))?;
        let mut buf = vec![0u8; BLOCK];
        let mut done = 0u64;
        while done < total {
            let n = file.read_at(&mut buf, done).await.map_err(err)?;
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
        tokio::fs::rename(&part, dest).await.map_err(|e| FsError::io(&e, dest))
    }
    .await;
    let _ = file.handle().close().await;
    if res.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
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
}
