//! SFTP の、サーバーに依らない部分の試験（パスの対応・Range・Content-Type・失敗の写し方）。
//! サーバーへつなぐ部分は、実機で確認する（削除とコピーが途中で止まらないことだけは、メモリの中のサーバーで確かめる）。

use super::ops::{copy, distinct, err, mime_of, parse_range, remote, remove, Range, Wanted};
use crate::webdav::commands::never;
use crate::webdav::secret::{Creds, MemoryStore};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{Attrs, File, FileAttributes, Handle, Name, SftpHandle, Status, StatusCode};
use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};

/// An SFTP server in memory: path → is it a folder. Every request that would change it is written down
struct Tree {
    items: BTreeMap<String, bool>,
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
    fn attrs(&self, id: u32, path: &str) -> Result<Attrs, StatusCode> {
        self.items.get(path).map(|&dir| Attrs { id, attrs: attrs_of(dir) }).ok_or(StatusCode::NoSuchFile)
    }

    fn change(&mut self, id: u32, what: &str, path: &str) -> Result<Status, StatusCode> {
        self.changes.lock().unwrap().push(format!("{what} {path}"));
        match what {
            "mkdir" => self.items.insert(path.to_string(), true),
            _ => self.items.remove(path),
        };
        Ok(done(id))
    }
}

impl russh_sftp::server::Handler for Tree {
    type Error = StatusCode;

    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, StatusCode> {
        self.listed.remove(path.as_bytes());
        Ok(Handle { id, handle: SftpHandle::from(path) })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, StatusCode> {
        if !self.listed.insert(handle.as_bytes().to_vec()) {
            return Err(StatusCode::Eof);
        }
        let prefix = format!("{}/", String::from_utf8_lossy(handle.as_bytes()));
        let files = self
            .items
            .iter()
            .filter_map(|(path, &dir)| {
                let name = path.strip_prefix(&prefix).filter(|name| !name.contains('/'))?;
                Some(File { filename: name.to_string(), longname: String::new(), attrs: attrs_of(dir) })
            })
            .collect();
        Ok(Name { id, files })
    }

    async fn close(&mut self, id: u32, _handle: SftpHandle) -> Result<Status, StatusCode> {
        Ok(done(id))
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        self.attrs(id, &path)
    }

    async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        self.attrs(id, &path)
    }

    async fn remove(&mut self, id: u32, filename: String) -> Result<Status, StatusCode> {
        self.change(id, "remove", &filename)
    }

    async fn rmdir(&mut self, id: u32, path: String) -> Result<Status, StatusCode> {
        self.change(id, "rmdir", &path)
    }

    async fn mkdir(&mut self, id: u32, path: String, _attrs: FileAttributes) -> Result<Status, StatusCode> {
        self.change(id, "mkdir", &path)
    }
}

async fn serve(items: &[(&str, bool)]) -> (SftpSession, Arc<Mutex<Vec<String>>>) {
    let (client, server) = tokio::io::duplex(64 * 1024);
    let changes: Arc<Mutex<Vec<String>>> = Default::default();
    let tree = Tree { items: items.iter().map(|&(path, dir)| (path.to_string(), dir)).collect(), changes: changes.clone(), listed: Default::default() };
    russh_sftp::server::run(server, tree).await;
    (SftpSession::new(client).await.expect("the server answers"), changes)
}

#[tokio::test]
async fn a_folder_holding_a_name_that_cannot_be_asked_for_is_left_as_it_is() {
    let (sftp, changes) = serve(&[
        ("/h", true),
        ("/h/d", true),
        ("/h/d/a.txt", false),
        ("/h/d/sub", true),
        ("/h/d/sub/z\u{FFFD}.txt", false),
        ("/h/d/y.txt", false),
        ("/h/ok", true),
        ("/h/ok/a.txt", false),
    ])
    .await;
    assert_eq!(remove(&sftp, "/h", "d").await.unwrap_err().code, "bad_name");
    assert_eq!(copy(&sftp, "/h", "d", "e", false, never()).await.unwrap_err().code, "bad_name");
    // Nothing was deleted, and no partial copy was started
    assert_eq!(*changes.lock().unwrap(), Vec::<String>::new());
    // A folder of names that can be asked for is deleted as before
    remove(&sftp, "/h", "ok").await.unwrap();
    assert_eq!(*changes.lock().unwrap(), ["remove /h/ok/a.txt", "rmdir /h/ok"]);
}

#[test]
fn a_name_that_lost_its_bytes_is_never_sent_to_the_server() {
    // U+FFFD is what is left of bytes that could not be read: the path may name another file
    for rel in ["a\u{FFFD}.txt".to_string(), "\u{FFFD}/b".to_string(), crate::fs::name::from_bytes(b"a\x80")] {
        assert_eq!(remote("/home/me", &rel).unwrap_err().code, "bad_name", "{rel}");
    }
    assert_eq!(remote("/h\u{FFFD}", "a").unwrap_err().code, "bad_name");
}

#[test]
fn names_that_arrive_as_one_string_stay_separate_items() {
    let mut seen = Default::default();
    let names = ["a\u{FFFD}", "a\u{FFFD}", "a\u{FFFD}", "b"].map(|n| distinct(&mut seen, n.to_string()));
    assert_eq!(names, ["a\u{FFFD}", "a\u{FFFD}\u{FFFD}", "a\u{FFFD}\u{FFFD}\u{FFFD}", "b"]);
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
