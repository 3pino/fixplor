//! SFTP の、サーバーに依らない部分の試験（パスの対応・Range・Content-Type・失敗の写し方）。
//! サーバーへつなぐ部分は、実機で確認する（UTF-8 でない名前のバイトがそのまま往復することは、メモリの中のサーバーと OpenSSH の `sftp-server` で試験する）。

use super::ops::{err, list, mime_of, mv, parse_range, remote, remove, Range, Wanted};
#[cfg(target_os = "linux")]
use super::ops::{copy, mkdir, read_range, rename_new, stat};
#[cfg(target_os = "linux")]
use crate::webdav::commands::never;
use crate::webdav::secret::{Creds, MemoryStore};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{Attrs, File, FileAttributes, Handle, Name, SftpHandle, SftpString, Status, StatusCode};
use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};

/// An SFTP server in memory: the bytes of a path → is it a folder. Every request that would change it is written down
struct Tree {
    items: BTreeMap<Vec<u8>, bool>,
    changes: Arc<Mutex<Vec<String>>>,
    listed: HashSet<Vec<u8>>,
}

fn done(id: u32) -> Status {
    Status { id, status_code: StatusCode::Ok, error_message: "Ok".into(), language_tag: "en-US".into() }
}

fn attrs_of(dir: bool) -> FileAttributes {
    let mut a = FileAttributes::empty();
    if dir {
        a.set_dir(true);
    } else {
        a.set_regular(true);
    }
    a.size = Some(1);
    a
}

impl Tree {
    fn attrs(&self, id: u32, path: &[u8]) -> Result<Attrs, StatusCode> {
        self.items.get(path).map(|&dir| Attrs { id, attrs: attrs_of(dir) }).ok_or(StatusCode::NoSuchFile)
    }

    fn change(&mut self, id: u32, what: &str, path: &[u8]) -> Result<Status, StatusCode> {
        self.changes.lock().unwrap().push(format!("{what} {}", crate::fs::name::from_bytes(path)));
        self.items.remove(path).ok_or(StatusCode::NoSuchFile)?;
        Ok(done(id))
    }
}

impl russh_sftp::server::Handler for Tree {
    type Error = StatusCode;

    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn opendir(&mut self, id: u32, path: SftpString) -> Result<Handle, StatusCode> {
        self.listed.remove(path.as_bytes());
        Ok(Handle { id, handle: SftpHandle::from(path) })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, StatusCode> {
        if !self.listed.insert(handle.as_bytes().to_vec()) {
            return Err(StatusCode::Eof);
        }
        let prefix = [handle.as_bytes(), b"/"].concat();
        let files = self
            .items
            .iter()
            .filter_map(|(path, &dir)| {
                let name = path.strip_prefix(prefix.as_slice()).filter(|name| !name.contains(&b'/'))?;
                Some(File { filename: name.into(), longname: String::new(), attrs: attrs_of(dir) })
            })
            .collect();
        Ok(Name { id, files })
    }

    async fn close(&mut self, id: u32, _handle: SftpHandle) -> Result<Status, StatusCode> {
        Ok(done(id))
    }

    async fn lstat(&mut self, id: u32, path: SftpString) -> Result<Attrs, StatusCode> {
        self.attrs(id, &path)
    }

    async fn stat(&mut self, id: u32, path: SftpString) -> Result<Attrs, StatusCode> {
        self.attrs(id, &path)
    }

    async fn remove(&mut self, id: u32, filename: SftpString) -> Result<Status, StatusCode> {
        self.change(id, "remove", &filename)
    }

    async fn rmdir(&mut self, id: u32, path: SftpString) -> Result<Status, StatusCode> {
        self.change(id, "rmdir", &path)
    }

    async fn rename(&mut self, id: u32, oldpath: SftpString, newpath: SftpString) -> Result<Status, StatusCode> {
        let dir = *self.items.get(oldpath.as_bytes()).ok_or(StatusCode::NoSuchFile)?;
        self.change(id, "rename", &oldpath)?;
        self.items.insert(newpath.into_bytes(), dir);
        Ok(done(id))
    }
}

async fn serve(items: &[(&[u8], bool)]) -> (SftpSession, Arc<Mutex<Vec<String>>>) {
    let (client, server) = tokio::io::duplex(64 * 1024);
    let changes: Arc<Mutex<Vec<String>>> = Default::default();
    let tree = Tree { items: items.iter().map(|&(path, dir)| (path.to_vec(), dir)).collect(), changes: changes.clone(), listed: Default::default() };
    russh_sftp::server::run(server, tree).await;
    (SftpSession::new(client).await.expect("the server answers"), changes)
}

#[tokio::test]
async fn names_that_are_not_utf8_are_operated_on_as_their_bytes() {
    // Three names that read alike or would become one string with the bytes replaced
    let (sftp, changes) = serve(&[
        (b"/h", true),
        (b"/h/d", true),
        (b"/h/d/\x83e", false),
        (b"/h/d/\x83f", false),
        ("/h/d/\u{30c6}".as_bytes(), false),
    ])
    .await;
    let mut names: Vec<String> = list(&sftp, "/h", "d", false).await.unwrap().into_iter().map(|e| e.name).collect();
    names.sort();
    let wire = |b: &[u8]| crate::fs::name::from_bytes(b);
    let mut want = vec![wire(b"\x83e"), wire(b"\x83f"), "\u{30c6}".to_string()];
    want.sort();
    assert_eq!(names, want);

    // Renaming one leaves the others as they are
    let from = format!("d/{}", wire(b"\x83f"));
    mv(&sftp, "/h", &from, "d/new", false).await.unwrap();
    assert_eq!(*changes.lock().unwrap(), [format!("rename /h/{from}")]);

    changes.lock().unwrap().clear();
    remove(&sftp, "/h", "d").await.unwrap();
    let mut removed = changes.lock().unwrap().clone();
    removed.sort();
    let mut want = vec![format!("remove /h/d/{}", wire(b"\x83e")), "remove /h/d/new".to_string(), "remove /h/d/\u{30c6}".to_string(), "rmdir /h/d".to_string()];
    want.sort();
    assert_eq!(removed, want);
}

/// The same on the real server of OpenSSH, over a pipe (no login). Passes without doing anything where it is not installed
#[cfg(target_os = "linux")]
#[tokio::test]
async fn names_that_are_not_utf8_work_on_the_openssh_server() {
    use std::ffi::OsStr;
    use std::os::fd::OwnedFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::net::UnixStream;
    use std::process::Stdio;

    let server = std::path::Path::new("/usr/lib/openssh/sftp-server");
    if !server.exists() {
        return;
    }
    let (ours, theirs) = UnixStream::pair().unwrap();
    let mut child = std::process::Command::new(server).stdin(Stdio::from(OwnedFd::from(theirs.try_clone().unwrap()))).stdout(Stdio::from(OwnedFd::from(theirs))).spawn().unwrap();
    ours.set_nonblocking(true).unwrap();
    let sftp = SftpSession::new(tokio::net::UnixStream::from_std(ours).unwrap()).await.expect("the server answers");

    let t = tempfile::tempdir().unwrap();
    let root = t.path().to_str().unwrap();
    // 「テスト」 in Shift_JIS
    let sjis: &[u8] = b"\x83e\x83X\x83g";
    let wire = crate::fs::name::from_bytes(sjis);
    let dir = t.path().join(OsStr::from_bytes(sjis));
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join(OsStr::from_bytes(sjis)), "sjis").unwrap();
    std::fs::write(dir.join("テスト"), "utf8").unwrap();
    let read = |p: std::path::PathBuf| std::fs::read_to_string(p).unwrap();

    let mut names: Vec<String> = list(&sftp, root, &wire, false).await.unwrap().into_iter().map(|e| e.name).collect();
    names.sort();
    let mut want = vec![wire.clone(), "テスト".to_string()];
    want.sort();
    assert_eq!(names, want);
    let item = format!("{wire}/{wire}");
    assert_eq!(stat(&sftp, root, &item).await.unwrap().name, wire);
    assert_eq!(read_range(&sftp, root, &item, Range { start: 0, end: 3 }).await.unwrap(), b"sjis");

    // Copy the folder, then rename the file inside to a UTF-8 name and back, over an existing file
    let copied = format!("{wire}-2");
    copy(&sftp, root, &wire, &copied, false, never()).await.unwrap();
    let copy_dir = t.path().join(OsStr::from_bytes(&[sjis, b"-2"].concat()));
    assert_eq!([read(copy_dir.join(OsStr::from_bytes(sjis))), read(copy_dir.join("テスト"))], ["sjis", "utf8"]);
    mv(&sftp, root, &format!("{copied}/{wire}"), &format!("{copied}/new"), false).await.unwrap();
    assert_eq!(read(copy_dir.join("new")), "sjis");
    mv(&sftp, root, &format!("{copied}/new"), &format!("{copied}/テスト"), true).await.unwrap();
    assert_eq!(read(copy_dir.join("テスト")), "sjis");

    let made = format!("{copied}/{wire}");
    mkdir(&sftp, root, &made).await.unwrap();
    assert!(copy_dir.join(OsStr::from_bytes(sjis)).is_dir());

    // A new file never replaces one of the same name
    std::fs::write(copy_dir.join("tmp"), "mine").unwrap();
    std::fs::write(copy_dir.join("taken"), "theirs").unwrap();
    assert_eq!(rename_new(&sftp, root, &format!("{copied}/tmp"), &format!("{copied}/taken")).await.unwrap_err().code, "exists");
    assert_eq!(read(copy_dir.join("taken")), "theirs");
    rename_new(&sftp, root, &format!("{copied}/tmp"), &format!("{copied}/free")).await.unwrap();
    assert_eq!(read(copy_dir.join("free")), "mine");

    remove(&sftp, root, &copied).await.unwrap();
    assert!(!copy_dir.exists());
    // The source is as it was
    assert_eq!([read(dir.join(OsStr::from_bytes(sjis))), read(dir.join("テスト"))], ["sjis", "utf8"]);
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn a_path_that_is_not_a_byte_name_is_never_sent_to_the_server() {
    // The mark of an unpaired surrogate (a Windows or SMB name) has no bytes
    let surrogate = crate::fs::name::from_wide(&[0x61, 0xD800]);
    assert_eq!(remote("/home/me", &surrogate).unwrap_err().code, "bad_name");
    assert_eq!(remote(&surrogate, "a").unwrap_err().code, "bad_name");
    let bytes = crate::fs::name::from_bytes(b"a\x80");
    assert_eq!(remote("/home/me", &bytes).unwrap(), format!("/home/me/{bytes}"));
}

#[test]
fn 画面のパスは_根の下のサーバーの絶対パスになる() {
    assert_eq!(remote("/home/me", "").unwrap(), "/home/me");
    assert_eq!(remote("/home/me", "docs/a b.txt").unwrap(), "/home/me/docs/a b.txt");
    // 根がいちばん上（/）のとき
    assert_eq!(remote("", "").unwrap(), "/");
    assert_eq!(remote("", "etc/hosts").unwrap(), "/etc/hosts");
}

#[test]
fn 根の外へ出るパスは断る() {
    for rel in ["../x", "a/../b", "a//b", "/a", "a\\b"] {
        assert_eq!(remote("/home/me", rel).unwrap_err().code, "invalid", "{rel}");
    }
}

#[test]
fn range_は_範囲が_1_つのものだけを読む() {
    assert_eq!(parse_range(None, 100), Wanted::Full);
    assert_eq!(parse_range(Some("bytes=0-9"), 100), Wanted::Part(Range { start: 0, end: 9 }));
    assert_eq!(parse_range(Some("bytes=90-"), 100), Wanted::Part(Range { start: 90, end: 99 }));
    assert_eq!(parse_range(Some("bytes=-10"), 100), Wanted::Part(Range { start: 90, end: 99 }));
    // 終わりが大きすぎれば、ファイルの終わりまで
    assert_eq!(parse_range(Some("bytes=50-5000"), 100), Wanted::Part(Range { start: 50, end: 99 }));
    // ファイルより長い「後ろから」は、全体
    assert_eq!(parse_range(Some("bytes=-500"), 100), Wanted::Part(Range { start: 0, end: 99 }));
}

#[test]
fn range_がファイルの外なら_満たせない_読めなければ全体() {
    assert_eq!(parse_range(Some("bytes=100-"), 100), Wanted::Unsatisfiable);
    assert_eq!(parse_range(Some("bytes=0-1"), 0), Wanted::Unsatisfiable);
    assert_eq!(parse_range(Some("bytes=0-1,5-6"), 100), Wanted::Full);
    assert_eq!(parse_range(Some("items=0-1"), 100), Wanted::Full);
    assert_eq!(parse_range(Some("bytes=9-3"), 100), Wanted::Full);
    assert_eq!(parse_range(Some("bytes=abc"), 100), Wanted::Full);
}

#[test]
fn range_の長さは_終わりを含める() {
    assert_eq!(Range { start: 0, end: 9 }.len(), 10);
    assert_eq!(Range { start: 5, end: 5 }.len(), 1);
}

#[test]
fn 表示に使う拡張子は_content_type_を返す() {
    assert_eq!(mime_of("a.PNG"), "image/png");
    assert_eq!(mime_of("x.tar.gz"), "application/octet-stream");
    assert_eq!(mime_of("noext"), "application/octet-stream");
    assert_eq!(mime_of("doc.pdf"), "application/pdf");
    assert_eq!(mime_of("pic.svg"), "image/svg+xml");
}

fn status(code: StatusCode) -> SftpError {
    SftpError::Status(Status { id: 1, status_code: code, error_message: "x".into(), language_tag: String::new() })
}

#[test]
fn サーバーの失敗は_画面が分岐に使う名前になる() {
    assert_eq!(err(status(StatusCode::NoSuchFile)).code, "not_found");
    assert_eq!(err(status(StatusCode::PermissionDenied)).code, "denied");
    assert_eq!(err(status(StatusCode::ConnectionLost)).code, "offline");
    assert_eq!(err(status(StatusCode::OpUnsupported)).code, "unsupported");
    assert_eq!(err(status(StatusCode::Failure)).code, "io");
    assert_eq!(err(SftpError::Timeout).code, "offline");
}

#[test]
fn 秘密鍵は_接続先が同じときだけ使い続ける() {
    let c = Creds::new(Arc::new(MemoryStore::default()));
    let base = "sftp://h.example/home/me/";
    c.set_with_key("p", base, "me", Some(""), Some("KEY-TEXT")).unwrap();
    assert!(c.info("p").unwrap().unwrap().has_key);
    let url = reqwest::Url::parse(base).unwrap();
    let a = c.for_ssh("p", &url).unwrap().unwrap();
    assert_eq!((a.user.as_str(), a.password, a.key.as_deref()), ("me", None, Some("KEY-TEXT")));
    // 鍵を指定しなければ、前の鍵を使い続ける（パスフレーズも）
    c.set_with_key("p", base, "me", None, None).unwrap();
    assert!(c.info("p").unwrap().unwrap().has_key);
    // 空の文字で、鍵を外す（パスワードでつなぐ）
    c.set_with_key("p", base, "me", Some("secret"), Some("")).unwrap();
    let b = c.for_ssh("p", &url).unwrap().unwrap();
    assert_eq!((b.password.as_deref(), b.key), (Some("secret"), None));
    // 接続先が別のものへは、保管した鍵を引き継がない
    c.set_with_key("p", base, "me", Some(""), Some("KEY-TEXT")).unwrap();
    assert_eq!(c.set_with_key("p", "sftp://other.example/", "me", None, None).unwrap_err().code, "invalid");
    c.set_with_key("p", "sftp://other.example/", "me", Some("pw"), None).unwrap();
    assert!(!c.info("p").unwrap().unwrap().has_key);
    // 鍵は sftp:// の接続先だけ
    assert_eq!(c.set_with_key("q", "https://h.example/dav/", "me", Some("pw"), Some("KEY")).unwrap_err().code, "invalid");
}

#[test]
fn 保管した資格情報は_別の接続先へ送らない() {
    let c = Creds::new(Arc::new(MemoryStore::default()));
    c.set("p", "sftp://a.example/", "me", Some("pw")).unwrap();
    let other = reqwest::Url::parse("sftp://b.example/").unwrap();
    assert_eq!(c.for_ssh("p", &other).unwrap_err().code, "auth");
    assert_eq!(c.for_ssh("none", &other).unwrap(), None);
}
