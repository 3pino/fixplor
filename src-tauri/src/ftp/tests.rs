//! FTP の試験。小さな模擬サーバー（メモリの中のファイル木。`MLSD`・`LIST`・`RETR`・`STOR` など、使うものだけ）へ、本物の接続で話しかける。
//! FTPS（TLS）と、本物のサーバーとの相性は、実機で確認する。

use super::ops::{self, err, part_rel};
use super::pool::{lease, with};
use crate::fs::Kind;
use crate::sftp::ops::Range;
use crate::webdav::commands::{never, Conns};
use crate::webdav::secret::MemoryStore;
use bytes::Bytes;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use suppaftp::types::Response;
use suppaftp::{FtpError, Status};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

#[derive(Default)]
struct Store {
    files: BTreeMap<String, Vec<u8>>,
    dirs: BTreeSet<String>,
}

type Shared = Arc<Mutex<Store>>;

#[derive(Clone, Copy)]
struct Features {
    /// `MLSD`・`MLST` を使える（無ければ `LIST` の文面）
    mlst: bool,
    /// `REST`（途中からの読み）に応える
    rest: bool,
}

struct Fake {
    port: u16,
    store: Shared,
}

impl Fake {
    fn base(&self) -> String {
        format!("ftp://127.0.0.1:{}/", self.port)
    }

    fn file(&self, path: &str) -> Option<Vec<u8>> {
        self.store.lock().unwrap().files.get(path).cloned()
    }

    fn has_dir(&self, path: &str) -> bool {
        self.store.lock().unwrap().dirs.contains(path)
    }

    fn names(&self) -> Vec<String> {
        let s = self.store.lock().unwrap();
        s.files.keys().chain(s.dirs.iter()).cloned().collect()
    }
}

async fn start(features: Features) -> Fake {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let store: Shared = Arc::default();
    {
        let mut s = store.lock().unwrap();
        s.dirs.insert("/pub".into());
        s.files.insert("/a.txt".into(), b"abc".to_vec());
        s.files.insert("/pub/b.txt".into(), b"hello".to_vec());
        s.files.insert("/pub/digits.bin".into(), b"0123456789".to_vec());
    }
    let shared = store.clone();
    tokio::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else { return };
            tokio::spawn(session(sock, shared.clone(), features));
        }
    });
    Fake { port, store }
}

fn parent_of(path: &str) -> String {
    match path.rsplit_once('/') {
        Some(("", _)) | None => "/".into(),
        Some((p, _)) => p.into(),
    }
}

fn norm(arg: &str) -> String {
    let t = arg.trim_end_matches('/');
    if t.is_empty() {
        "/".into()
    } else {
        t.into()
    }
}

/// フォルダの直下（名前・フォルダか・大きさ）
fn children(s: &Store, dir: &str) -> Vec<(String, bool, usize)> {
    let prefix = if dir == "/" { "/".to_string() } else { format!("{dir}/") };
    let mut out = Vec::new();
    for (k, v) in &s.files {
        if let Some(rest) = k.strip_prefix(&prefix) {
            if !rest.is_empty() && !rest.contains('/') {
                out.push((rest.to_string(), false, v.len()));
            }
        }
    }
    for k in &s.dirs {
        if let Some(rest) = k.strip_prefix(&prefix) {
            if !rest.is_empty() && !rest.contains('/') {
                out.push((rest.to_string(), true, 0));
            }
        }
    }
    out
}

fn exists(s: &Store, path: &str) -> bool {
    path == "/" || s.files.contains_key(path) || s.dirs.contains(path)
}

fn mlsx(name: &str, dir: bool, size: usize) -> String {
    if dir {
        format!("type=dir;modify=20240101000000; {name}")
    } else {
        format!("type=file;size={size};modify=20240101000000; {name}")
    }
}

fn posix_line(name: &str, dir: bool, size: usize) -> String {
    format!("{}rwxr-xr-x 1 user group {size} Jan  1  2024 {name}", if dir { "d" } else { "-" })
}

/// 木のキー（`fs::name` の形）を、回線へ流すバイト列にする
fn sent(text: &str) -> Vec<u8> {
    crate::fs::name::to_bytes(text).unwrap()
}

async fn reply(w: &mut tokio::net::tcp::OwnedWriteHalf, text: &str) {
    w.write_all(&sent(&format!("{text}\r\n"))).await.unwrap();
}

async fn session(sock: TcpStream, store: Shared, features: Features) {
    let (r, mut w) = sock.into_split();
    let mut r = BufReader::new(r);
    reply(&mut w, "220 fake ready").await;
    let mut pasv: Option<TcpListener> = None;
    let mut rnfr: Option<String> = None;
    let mut rest = 0usize;
    let mut user = String::new();
    loop {
        let mut raw = Vec::new();
        if r.read_until(b'\n', &mut raw).await.unwrap_or(0) == 0 {
            return;
        }
        // 名前はバイト列のまま受ける（UTF-8 でなくてもよい）
        while matches!(raw.last(), Some(b'\r' | b'\n')) {
            raw.pop();
        }
        let line = crate::fs::name::from_bytes(&raw);
        let (cmd, arg) = line.split_once(' ').unwrap_or((line.as_str(), ""));
        let cmd = cmd.to_uppercase();
        match cmd.as_str() {
            "USER" => {
                user = arg.to_string();
                reply(&mut w, "331 password please").await;
            }
            "PASS" => {
                if user == "bad" || (user == "taro" && arg != "secret") {
                    reply(&mut w, "530 Login incorrect").await;
                } else {
                    reply(&mut w, "230 welcome").await;
                }
            }
            "FEAT" => {
                if features.mlst {
                    w.write_all(b"211-Extensions supported:\r\n MLST type*;size*;modify*;\r\n UTF8\r\n211 End\r\n").await.unwrap();
                } else {
                    reply(&mut w, "211 No features").await;
                }
            }
            "OPTS" | "TYPE" | "NOOP" => reply(&mut w, "200 ok").await,
            "PASV" => {
                let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let p = l.local_addr().unwrap().port();
                pasv = Some(l);
                reply(&mut w, &format!("227 Entering Passive Mode (127,0,0,1,{},{})", p >> 8, p & 255)).await;
            }
            "REST" => {
                if features.rest {
                    rest = arg.parse().unwrap_or(0);
                    reply(&mut w, "350 restarting").await;
                } else {
                    reply(&mut w, "502 REST not implemented").await;
                }
            }
            "CWD" => {
                let ok = exists(&store.lock().unwrap(), &norm(arg));
                reply(&mut w, if ok { "250 ok" } else { "550 No such directory" }).await;
            }
            "MLST" => {
                let p = norm(arg);
                let entry = {
                    let s = store.lock().unwrap();
                    if let Some(f) = s.files.get(&p) {
                        Some(mlsx(&p, false, f.len()))
                    } else if s.dirs.contains(&p) || p == "/" {
                        Some(mlsx(&p, true, 0))
                    } else {
                        None
                    }
                };
                match entry {
                    Some(e) => w.write_all(&sent(&format!("250-Listing {p}\r\n {e}\r\n250 End\r\n"))).await.unwrap(),
                    None => reply(&mut w, "550 No such file").await,
                }
            }
            "MLSD" | "LIST" => {
                let p = norm(arg);
                let found = {
                    let s = store.lock().unwrap();
                    if s.dirs.contains(&p) || p == "/" {
                        Some(children(&s, &p))
                    } else {
                        None
                    }
                };
                let Some(items) = found else {
                    reply(&mut w, "550 No such directory").await;
                    continue;
                };
                let Some(l) = pasv.take() else {
                    reply(&mut w, "425 Use PASV first").await;
                    continue;
                };
                reply(&mut w, "150 here comes the listing").await;
                let (mut data, _) = l.accept().await.unwrap();
                let mut text = String::new();
                if cmd == "MLSD" {
                    text.push_str(&format!("{}\r\n", mlsx(&p, true, 0).replace("type=dir", "type=cdir")));
                    for (n, d, s) in items {
                        text.push_str(&format!("{}\r\n", mlsx(&n, d, s)));
                    }
                } else {
                    for (n, d, s) in items {
                        text.push_str(&format!("{}\r\n", posix_line(&n, d, s)));
                    }
                }
                data.write_all(&sent(&text)).await.unwrap();
                drop(data);
                reply(&mut w, "226 done").await;
            }
            "RETR" => {
                let p = norm(arg);
                let body = store.lock().unwrap().files.get(&p).cloned();
                let Some(body) = body else {
                    reply(&mut w, "550 No such file").await;
                    continue;
                };
                let Some(l) = pasv.take() else {
                    reply(&mut w, "425 Use PASV first").await;
                    continue;
                };
                reply(&mut w, "150 sending").await;
                let (mut data, _) = l.accept().await.unwrap();
                let from = rest.min(body.len());
                rest = 0;
                // 受け手が送り終える前にやめたら、多くのサーバーのように 426 を返す
                let sent = data.write_all(&body[from..]).await.is_ok();
                drop(data);
                reply(&mut w, if sent { "226 done" } else { "426 transfer aborted" }).await;
            }
            "STOR" => {
                let p = norm(arg);
                if !exists(&store.lock().unwrap(), &parent_of(&p)) {
                    reply(&mut w, "550 No such directory").await;
                    continue;
                }
                let Some(l) = pasv.take() else {
                    reply(&mut w, "425 Use PASV first").await;
                    continue;
                };
                // 受け始めるときに作り、受け終えてから遅れて書く。書く前に消したものは、また現れる（rclone と同じ）
                store.lock().unwrap().files.insert(p.clone(), Vec::new());
                reply(&mut w, "150 receiving").await;
                let (mut data, _) = l.accept().await.unwrap();
                let mut body = Vec::new();
                data.read_to_end(&mut body).await.unwrap();
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                store.lock().unwrap().files.insert(p, body);
                reply(&mut w, "226 done").await;
            }
            "MKD" => {
                let p = norm(arg);
                let created = {
                    let mut s = store.lock().unwrap();
                    if exists(&s, &p) || !exists(&s, &parent_of(&p)) {
                        false
                    } else {
                        s.dirs.insert(p.clone());
                        true
                    }
                };
                if created {
                    reply(&mut w, &format!("257 \"{p}\" created")).await;
                } else {
                    reply(&mut w, "550 Create directory operation failed").await;
                }
            }
            "DELE" => {
                let removed = store.lock().unwrap().files.remove(&norm(arg)).is_some();
                reply(&mut w, if removed { "250 deleted" } else { "550 No such file" }).await;
            }
            "RMD" => {
                let p = norm(arg);
                let removed = {
                    let mut s = store.lock().unwrap();
                    children(&s, &p).is_empty() && s.dirs.remove(&p)
                };
                if removed {
                    reply(&mut w, "250 removed").await;
                } else {
                    reply(&mut w, "550 Remove directory operation failed").await;
                }
            }
            "RNFR" => {
                let p = norm(arg);
                if exists(&store.lock().unwrap(), &p) {
                    rnfr = Some(p);
                    reply(&mut w, "350 ready for RNTO").await;
                } else {
                    reply(&mut w, "550 No such file").await;
                }
            }
            "RNTO" => {
                let to = norm(arg);
                let Some(from) = rnfr.take() else {
                    reply(&mut w, "503 RNFR first").await;
                    continue;
                };
                let renamed = {
                    let mut s = store.lock().unwrap();
                    if exists(&s, &to) {
                        false
                    } else {
                        let moved_files: Vec<_> = s.files.keys().filter(|k| **k == from || k.starts_with(&format!("{from}/"))).cloned().collect();
                        for k in moved_files {
                            let v = s.files.remove(&k).unwrap();
                            s.files.insert(format!("{to}{}", &k[from.len()..]), v);
                        }
                        let moved_dirs: Vec<_> = s.dirs.iter().filter(|k| **k == from || k.starts_with(&format!("{from}/"))).cloned().collect();
                        for k in moved_dirs {
                            s.dirs.remove(&k);
                            s.dirs.insert(format!("{to}{}", &k[from.len()..]));
                        }
                        true
                    }
                };
                if renamed {
                    reply(&mut w, "250 renamed").await;
                } else {
                    // 多くのサーバーのように、既にある名前へは付け替えない
                    reply(&mut w, "550 Rename failed: already exists").await;
                }
            }
            "QUIT" => {
                reply(&mut w, "221 bye").await;
                return;
            }
            _ => reply(&mut w, "502 not implemented").await,
        }
    }
}

const FULL: Features = Features { mlst: true, rest: true };

fn conns_with(base: &str, login: Option<(&str, &str)>) -> Conns {
    let conns = Conns::new(Arc::new(MemoryStore::default()));
    if let Some((user, pass)) = login {
        conns.creds.set("p", base, user, Some(pass)).unwrap();
    }
    conns
}

async fn names_in(conns: &Conns, base: &str, dir: &str) -> Vec<(String, Kind)> {
    let mut v = with(conns, "p", base, |c| {
        let dir = dir.to_string();
        async move { ops::list(&c, &dir).await }
    })
    .await
    .unwrap()
    .into_iter()
    .map(|e| (e.name, e.kind))
    .collect::<Vec<_>>();
    v.sort_by(|a, b| a.0.cmp(&b.0));
    v
}

/// 中身を送って書く（`dav_put_open`・`dav_put_chunk`・`dav_put_finish` と同じ流れ）
async fn put(conns: &Conns, base: &str, rel: &str, body: &[u8], if_match: Option<String>) -> crate::fs::FsResult<crate::webdav::DavEntry> {
    let held = lease(conns, "p", base, false).await?;
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
    let task = tokio::spawn(ops::put_stream(held, conns.clone(), "p".into(), base.to_string(), rel.to_string(), body.len() as u64, if_match, rx, None));
    for chunk in body.chunks(4) {
        tx.send(Bytes::copy_from_slice(chunk)).await.unwrap();
    }
    drop(tx);
    task.await.unwrap()
}

/// Shift_JIS・EUC-JP・読めないバイトの名前と、見た目が同じ 2 つの名前。指したものだけが変わり、バイト列はそのまま
#[tokio::test]
async fn names_that_are_not_utf8_keep_their_bytes() {
    use crate::fs::name::from_bytes;
    let raws: [&[u8]; 5] = [b"\x83e\x83X\x83g.txt", b"\xa5\xc6\xa5\xb9\xa5\xc8.txt", b"a\x80.txt", b"a\x81.txt", b"\x95\x5c.txt"];
    for features in [FULL, Features { mlst: false, rest: true }] {
        let fake = start(features).await;
        let dir = from_bytes(b"/\x83t\x83H");
        {
            let mut s = fake.store.lock().unwrap();
            s.dirs.insert(dir.clone());
            for raw in raws {
                s.files.insert(format!("{dir}/{}", from_bytes(raw)), raw.to_vec());
            }
        }
        let conns = conns_with(&fake.base(), None);
        let base = fake.base();
        let folder = dir[1..].to_string();
        let mut listed = names_in(&conns, &base, &folder).await.into_iter().map(|(name, _)| name).collect::<Vec<_>>();
        let mut expected = raws.map(from_bytes).to_vec();
        listed.sort();
        expected.sort();
        assert_eq!(listed, expected);
        let at = |raw: &[u8]| format!("{folder}/{}", from_bytes(raw));
        let key = |raw: &[u8]| format!("{dir}/{}", from_bytes(raw));

        let read = with(&conns, "p", &base, |c| {
            let rel = at(raws[4]);
            async move { ops::read_range(&c, &rel, Range { start: 0, end: 5 }, 6).await }
        })
        .await
        .unwrap();
        assert_eq!(read, raws[4]);

        with(&conns, "p", &base, |c| {
            let rel = at(raws[2]);
            async move { ops::remove(&c, &rel).await }
        })
        .await
        .unwrap();
        assert_eq!(fake.file(&key(raws[2])), None);
        for other in [raws[0], raws[1], raws[3], raws[4]] {
            assert_eq!(fake.file(&key(other)).as_deref(), Some(other), "{other:?}");
        }

        // 名前を UTF-8 へ変える
        with(&conns, "p", &base, |c| {
            let (from, to) = (at(raws[0]), format!("{folder}/テスト.txt"));
            async move { ops::mv(&c, &from, &to, false).await }
        })
        .await
        .unwrap();
        assert_eq!(fake.file(&key(raws[0])), None);
        assert_eq!(fake.file(&format!("{dir}/テスト.txt")).as_deref(), Some(raws[0]));
        assert_eq!(fake.file(&key(raws[1])).as_deref(), Some(raws[1]));
    }
}

#[tokio::test]
async fn 一覧は_機械で読める形_から種類と大きさを読む() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), Some(("taro", "secret")));
    assert_eq!(names_in(&conns, &fake.base(), "").await, vec![("a.txt".into(), Kind::File), ("pub".into(), Kind::Dir)]);
    let list = with(&conns, "p", &fake.base(), |c| async move { ops::list(&c, "pub").await }).await.unwrap();
    let b = list.iter().find(|e| e.name == "b.txt").unwrap();
    assert_eq!((b.path.as_str(), b.size, b.modified.is_some(), b.etag.is_some()), ("pub/b.txt", Some(5), true, true));
    // 一覧には、フォルダ自身（cdir）を含めない
    assert_eq!(list.len(), 2);
}

#[tokio::test]
async fn list_の文面_mlsd_が無いサーバー_でも_一覧と_stat_ができる() {
    let fake = start(Features { mlst: false, rest: true }).await;
    let conns = conns_with(&fake.base(), None);
    assert_eq!(names_in(&conns, &fake.base(), "").await, vec![("a.txt".into(), Kind::File), ("pub".into(), Kind::Dir)]);
    let e = with(&conns, "p", &fake.base(), |c| async move { ops::stat(&c, "pub/b.txt").await }).await.unwrap();
    assert_eq!((e.name.as_str(), e.size), ("b.txt", Some(5)));
    let missing = with(&conns, "p", &fake.base(), |c| async move { ops::stat(&c, "pub/none").await }).await.unwrap_err();
    assert_eq!(missing.code, "not_found");
}

#[tokio::test]
async fn フォルダを作る_同名があれば_exists() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let made = with(&conns, "p", &fake.base(), |c| async move { ops::mkdir(&c, "pub/sub").await }).await.unwrap();
    assert_eq!((made.name.as_str(), made.kind), ("sub", Kind::Dir));
    assert!(fake.has_dir("/pub/sub"));
    let again = with(&conns, "p", &fake.base(), |c| async move { ops::mkdir(&c, "pub/sub").await }).await.unwrap_err();
    assert_eq!(again.code, "exists");
}

#[tokio::test]
async fn 書き込み_作成_上書き_版が変わっていれば断る() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let base = fake.base();
    let made = put(&conns, &base, "pub/new.txt", b"hello world", None).await.unwrap();
    assert_eq!(made.size, Some(11));
    assert_eq!(fake.file("/pub/new.txt").unwrap(), b"hello world");
    // 書きかけの一時ファイルは残らない
    assert!(fake.file(&format!("/{}", part_rel("pub/new.txt"))).is_none());
    assert!(!fake.names().iter().any(|n| n.contains("fixplor-")));
    // 同名への「作成」は、黙って上書きしない
    assert_eq!(put(&conns, &base, "pub/new.txt", b"x", None).await.unwrap_err().code, "exists");
    // 読んだ版が違えば、上書きしない
    assert_eq!(put(&conns, &base, "pub/new.txt", b"x", Some("0-0".into())).await.unwrap_err().code, "precondition");
    assert_eq!(fake.file("/pub/new.txt").unwrap(), b"hello world");
    // This server refuses RNTO over an existing file. Never delete the old one first.
    assert!(put(&conns, &base, "pub/new.txt", b"short", made.etag.clone()).await.is_err());
    assert_eq!(fake.file("/pub/new.txt").unwrap(), b"hello world");
    // 送る大きさが合わなければ、書きかけを捨てて失敗にする
    let held = lease(&conns, "p", &base, false).await.unwrap();
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
    let task = tokio::spawn(ops::put_stream(held, conns.clone(), "p".into(), base.clone(), "pub/short.txt".into(), 10, None, rx, None));
    tx.send(Bytes::from_static(b"abc")).await.unwrap();
    drop(tx);
    assert!(task.await.unwrap().is_err());
    assert!(fake.file("/pub/short.txt").is_none());
}

#[tokio::test]
async fn 画面を通さずに運ぶ_途中で中止しても_元が残り_書きかけは残らない() {
    use crate::netcopy::{get_local, put_from, put_local, Proto, Remote};
    use crate::webdav::commands::{run_stoppable, Jobs};
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let big: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("big.bin");
    std::fs::write(&src, &big).unwrap();
    let remote = |path: &str| Remote { proto: Proto::Ftp, place: "p".into(), base: fake.base(), path: path.into() };

    put_local(&conns, &src, &remote("pub/big.bin"), never(), None).await.unwrap();
    assert_eq!(fake.file("/pub/big.bin").unwrap(), big);
    put_from(&conns, &remote("pub/b.txt"), &remote("c.txt"), never(), None).await.unwrap();
    assert_eq!(fake.file("/c.txt").unwrap(), b"hello");
    // 同名があれば断り、相手のファイルはそのまま
    let e = put_local(&conns, &src, &remote("pub/b.txt"), never(), None).await.unwrap_err();
    assert_eq!(e.code, "exists");
    assert_eq!(fake.file("/pub/b.txt").unwrap(), b"hello");
    let out = dir.path().join("out.bin");
    get_local(&conns, &remote("pub/big.bin"), &out, never(), None).await.unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), big);

    // 最初の進み具合で中止する
    let jobs = Arc::new(Jobs::default());
    let cancel = |job: &'static str| {
        let jobs = jobs.clone();
        let progress: crate::webdav::Progress = Arc::new(move |_, _| {
            jobs.cancel(job);
        });
        Some(progress)
    };
    let to = remote("pub/half.bin");
    let e = run_stoppable(&jobs, Some("up"), |stop| put_local(&conns, &src, &to, stop, cancel("up"))).await.unwrap_err();
    assert_eq!(e.code, "aborted");
    // 遅れて書くサーバーが、書き終えるのを待つ
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert!(!fake.names().iter().any(|n| n.contains("half.bin") || n.contains(".fixplor-")), "{:?}", fake.names());
    assert_eq!(std::fs::read(&src).unwrap(), big);
    let (from, half) = (remote("pub/big.bin"), dir.path().join("half.bin"));
    let e = run_stoppable(&jobs, Some("dl"), |stop| get_local(&conns, &from, &half, stop, cancel("dl"))).await.unwrap_err();
    assert_eq!(e.code, "aborted");
    // 元のファイルと、先に受け取ったものだけ
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    assert_eq!(fake.file("/pub/big.bin").unwrap(), big);
}

#[tokio::test]
async fn 一部を読む_途中から_終わりまで_と_rest_を断るサーバー() {
    for rest in [true, false] {
        let fake = start(Features { mlst: true, rest }).await;
        let conns = conns_with(&fake.base(), None);
        let read = |start: u64, end: u64| {
            let (conns, base) = (conns.clone(), fake.base());
            async move {
                with(&conns, "p", &base, |c| async move { ops::read_range(&c, "pub/digits.bin", Range { start, end }, 10).await }).await.unwrap()
            }
        };
        assert_eq!(read(2, 5).await, b"2345", "rest={rest}");
        assert_eq!(read(0, 9).await, b"0123456789", "rest={rest}");
        assert_eq!(read(7, 9).await, b"789", "rest={rest}");
        assert_eq!(read(0, 3).await, b"0123", "rest={rest}");
        // 途中でやめたあとも、ふつうに使える
        assert_eq!(names_in(&conns, &fake.base(), "pub").await.len(), 2, "rest={rest}");
    }
}

#[tokio::test]
async fn 途中でやめた読み取りのあとも_同じ接続を使い続ける() {
    let fake = start(FULL).await;
    // 大きいファイルは、サーバーが送り終える前にやめる（426）。小さいファイルは、先に完了（226）が返る
    fake.store.lock().unwrap().files.insert("/pub/big.bin".into(), vec![7; 32 << 20]);
    let conns = conns_with(&fake.base(), None);
    let held = lease(&conns, "p", &fake.base(), false).await.unwrap();
    for (path, total) in [("pub/big.bin", 32 << 20), ("pub/digits.bin", 10)] {
        for start in [0, 5] {
            let part = ops::read_range(&held.conn, path, Range { start, end: start + 2 }, total).await.unwrap();
            assert_eq!(part.len(), 3);
            assert!(!held.conn.broken.load(Ordering::Relaxed), "{path} {start}");
        }
    }
    // 続けて、他の操作もできる
    assert_eq!(ops::file_size(&held.conn, "pub/digits.bin").await.unwrap(), 10);
}

#[tokio::test]
async fn 受け取る_ファイルへ書いて_part_を残さない() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let dest = tempfile::tempdir().unwrap();
    let out = dest.path().join("b.txt");
    with(&conns, "p", &fake.base(), |c| {
        let out = out.clone();
        async move { ops::download(&c, "pub/b.txt", &out, None).await }
    })
    .await
    .unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), b"hello");
    assert!(!dest.path().join("b.txt.part").exists());
    // 無いファイルは、not_found で、何も残さない
    let e = with(&conns, "p", &fake.base(), |c| {
        let out = dest.path().join("none");
        async move { ops::download(&c, "pub/none", &out, None).await }
    })
    .await
    .unwrap_err();
    assert_eq!(e.code, "not_found");
    assert!(!dest.path().join("none").exists() && !dest.path().join("none.part").exists());
}

#[tokio::test]
async fn 移動_上書きを明示しても先に消さない() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let base = fake.base();
    let moved = with(&conns, "p", &base, |c| async move { ops::mv(&c, "a.txt", "pub/a2.txt", false).await }).await.unwrap();
    assert_eq!(moved.path, "pub/a2.txt");
    assert!(fake.file("/a.txt").is_none() && fake.file("/pub/a2.txt").is_some());
    // 宛先に同名があれば、上書きを明示しない限り断る
    let blocked = with(&conns, "p", &base, |c| async move { ops::mv(&c, "pub/a2.txt", "pub/b.txt", false).await }).await.unwrap_err();
    assert_eq!(blocked.code, "exists");
    assert_eq!(fake.file("/pub/b.txt").unwrap(), b"hello");
    assert!(with(&conns, "p", &base, |c| async move { ops::mv(&c, "pub/a2.txt", "pub/b.txt", true).await }).await.is_err());
    assert_eq!(fake.file("/pub/b.txt").unwrap(), b"hello");
    assert_eq!(fake.file("/pub/a2.txt").unwrap(), b"abc");
    // 自分の中へは移せない
    let into_self = with(&conns, "p", &base, |c| async move { ops::mv(&c, "pub", "pub/in", false).await }).await.unwrap_err();
    assert_eq!(into_self.code, "into_self");
}

#[tokio::test]
async fn upload_does_not_touch_the_old_staging_name() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    put(&conns, &fake.base(), "pub/.x.fixplor-part", b"mine", None).await.unwrap();
    put(&conns, &fake.base(), "pub/x", b"new", None).await.unwrap();
    assert_eq!(fake.file("/pub/.x.fixplor-part").unwrap(), b"mine");
}

#[tokio::test]
async fn 削除_フォルダは中身ごと() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let base = fake.base();
    with(&conns, "p", &base, |c| async move { ops::mkdir(&c, "pub/deep").await }).await.unwrap();
    put(&conns, &base, "pub/deep/x.txt", b"x", None).await.unwrap();
    with(&conns, "p", &base, |c| async move { ops::remove(&c, "pub").await }).await.unwrap();
    assert!(fake.names().iter().all(|n| !n.starts_with("/pub")), "{:?}", fake.names());
    assert!(fake.file("/a.txt").is_some());
    let gone = with(&conns, "p", &base, |c| async move { ops::remove(&c, "pub").await }).await.unwrap_err();
    assert_eq!(gone.code, "not_found");
}

#[tokio::test]
async fn コピー_フォルダは中身ごと_宛先がファイルなら断る() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let base = fake.base();
    let copied = ops::copy(&conns, "p", &base, "pub", "pub2", false, never()).await.unwrap();
    assert_eq!((copied.name.as_str(), copied.kind), ("pub2", Kind::Dir));
    assert_eq!(fake.file("/pub2/b.txt").unwrap(), b"hello");
    assert_eq!(fake.file("/pub2/digits.bin").unwrap(), b"0123456789");
    assert!(fake.file("/pub/b.txt").is_some(), "元は残る");
    assert_eq!(ops::copy(&conns, "p", &base, "a.txt", "pub/b.txt", false, never()).await.unwrap_err().code, "exists");
    assert!(!fake.names().iter().any(|n| n.contains("fixplor-")));
    assert!(ops::copy(&conns, "p", &base, "a.txt", "pub/b.txt", true, never()).await.is_err());
    assert_eq!(fake.file("/pub/b.txt").unwrap(), b"hello");
}

#[tokio::test]
async fn a_cancelled_copy_leaves_nothing_at_the_destination() {
    use crate::webdav::commands::{run_stoppable, Jobs};
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let base = fake.base();
    let before = fake.names();
    let jobs = Jobs::default();
    let r = run_stoppable(&jobs, Some("j"), |stop| {
        assert!(jobs.cancel("j"));
        ops::copy(&conns, "p", &base, "pub", "pub2", false, stop)
    })
    .await;
    assert_eq!(r.unwrap_err().code, "aborted");
    assert!(jobs.is_empty());
    assert_eq!(fake.names(), before);
}

#[tokio::test]
async fn a_cancelled_put_removes_its_unfinished_file() {
    use crate::webdav::commands::{settle, stop_signal, until_stopped, Jobs};
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let base = fake.base();
    let jobs = Jobs::default();
    let stop = stop_signal(&jobs, Some("j"));
    let held = lease(&conns, "p", &base, false).await.unwrap();
    let (tx, rx) = tokio::sync::mpsc::channel(2);
    let rx = until_stopped(stop.clone(), rx);
    let task = tokio::spawn(settle(stop, ops::put_stream(held, conns.clone(), "p".into(), base.clone(), "pub/cut.txt".into(), 100, None, rx, None)));
    tx.send(Bytes::from_static(b"abc")).await.unwrap();
    assert!(jobs.cancel("j"));
    assert_eq!(task.await.unwrap().unwrap_err().code, "aborted");
    assert!(!fake.names().iter().any(|n| n.contains("cut.txt")), "{:?}", fake.names());
}

#[tokio::test]
async fn フォルダの大きさ_ファイルとフォルダの数() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let got = with(&conns, "p", &fake.base(), |c| async move { ops::size(&c, "").await }).await.unwrap();
    assert_eq!(got, (3 + 5 + 10, 3, 1, false));
}

#[tokio::test]
async fn ログイン_誤りは_auth_資格情報が無ければ匿名() {
    let fake = start(FULL).await;
    let bad = conns_with(&fake.base(), Some(("bad", "x")));
    let e = with(&bad, "p", &fake.base(), |c| async move { ops::list(&c, "").await }).await.unwrap_err();
    assert_eq!(e.code, "auth");
    let wrong = conns_with(&fake.base(), Some(("taro", "nope")));
    assert_eq!(with(&wrong, "p", &fake.base(), |c| async move { ops::list(&c, "").await }).await.unwrap_err().code, "auth");
    // 資格情報が無ければ、anonymous で入る
    let anon = conns_with(&fake.base(), None);
    assert_eq!(names_in(&anon, &fake.base(), "").await.len(), 2);
}

#[tokio::test]
async fn つないだ接続は_使い回す() {
    let fake = start(FULL).await;
    let conns = conns_with(&fake.base(), None);
    let base = fake.base();
    let first = lease(&conns, "p", &base, false).await.unwrap();
    let c1 = Arc::as_ptr(&first.conn);
    first.release();
    let second = lease(&conns, "p", &base, false).await.unwrap();
    assert_eq!(Arc::as_ptr(&second.conn), c1, "置いておいた接続を使う");
    // 同時に使うときは、別の接続
    let other = lease(&conns, "p", &base, false).await.unwrap();
    assert_ne!(Arc::as_ptr(&other.conn), Arc::as_ptr(&second.conn));
    // 返さずに落とした接続は、置かない
    drop(second);
    drop(other);
    let pool_idle = conns.ftp.idle_count("p", &base);
    assert_eq!(pool_idle, 0);
}

/// 開いて編集の書き戻し: 開いた版のままなら置き換え、変わっていれば元を残す。新しく作るときは上書きしない。書きかけは残らない
#[tokio::test]
async fn an_edit_replaces_only_the_version_it_was_made_from() {
    use crate::edits::server::{Network, Proto, Server, Target};
    let fake = start(FULL).await;
    let base = fake.base();
    let net = Network(conns_with(&base, None));
    let target = Target { proto: Proto::Ftp, place: "p".into(), base };
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("src");
    std::fs::write(&src, "mine, longer than before").unwrap();
    let read = |p: &str| fake.store.lock().unwrap().files.get(p).map(|b| String::from_utf8_lossy(b).into_owned());

    let version = net.stat(&target, "pub/b.txt").await.unwrap().unwrap();
    net.put(&target, "pub/b.txt", &src, Some(&version), None, never()).await.unwrap();
    assert_eq!(read("/pub/b.txt").as_deref(), Some("mine, longer than before"));

    fake.store.lock().unwrap().files.insert("/pub/b.txt".into(), b"theirs".to_vec());
    assert_eq!(net.put(&target, "pub/b.txt", &src, Some(&version), None, never()).await.unwrap_err().code, "precondition");
    assert_eq!(net.put(&target, "pub/b.txt", &src, None, None, never()).await.unwrap_err().code, "exists");
    assert_eq!(read("/pub/b.txt").as_deref(), Some("theirs"));
    let store = fake.store.lock().unwrap();
    assert!(!store.files.keys().chain(store.dirs.iter()).any(|p| p.contains(".fixplor-")), "{:?}", store.dirs);
}

#[test]
fn サーバーの返事は_画面が分岐に使う名前になる() {
    let reply = |status: Status, text: &str| err(FtpError::UnexpectedResponse(Response::new(status, text.as_bytes().to_vec())));
    assert_eq!(reply(Status::NotLoggedIn, "Login incorrect").code, "auth");
    assert_eq!(reply(Status::NotAvailable, "Too many connections").code, "offline");
    assert_eq!(reply(Status::FileUnavailable, "Permission denied.").code, "denied");
    assert_eq!(reply(Status::FileUnavailable, "No such file or directory").code, "not_found");
    assert_eq!(reply(Status::FileUnavailable, "Remove directory operation failed.").code, "io");
    assert_eq!(reply(Status::ExceededStorage, "Disk full").code, "no_space");
    assert_eq!(reply(Status::NotImplemented, "no").code, "unsupported");
    assert_eq!(err(FtpError::BadResponse).code, "server");
    assert_eq!(err(FtpError::ConnectionError(std::io::Error::other("x"))).code, "offline");
}

#[test]
fn 書きかけの名前は_同じフォルダの隠しファイル() {
    assert_ne!(part_rel("a.txt"), part_rel("a.txt"));
    assert!(part_rel("pub/b.txt").starts_with("pub/.fixplor-"));
}
