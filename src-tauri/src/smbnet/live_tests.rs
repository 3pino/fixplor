//! 本物の SMB サーバーを使う試験（CI の Linux で、Samba を立てて動かす）。
//! `FIXPLOR_SMB_TEST`（接続先。例 `smb://127.0.0.1/`）・`FIXPLOR_SMB_USER`・`FIXPLOR_SMB_PASS` が無ければ、何もしないで通る。
//! サーバーには、書ける共有 `fixplor` と `fixplor2` が要る。

use super::ops::{self, Range};
use super::pool::{connect_for_test, Conn};
use crate::webdav::commands::{never, stop_signal, Jobs};
use crate::webdav::Progress;
use bytes::Bytes;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MIB: usize = 1024 * 1024;

fn base() -> Option<String> {
    std::env::var("FIXPLOR_SMB_TEST").ok().filter(|s| !s.is_empty())
}

fn conn_at(base: &str) -> Conn {
    let user = std::env::var("FIXPLOR_SMB_USER").unwrap_or_default();
    let pass = std::env::var("FIXPLOR_SMB_PASS").unwrap_or_default();
    connect_for_test(base, &user, &pass).expect("接続先を読めません")
}

fn conn() -> Option<Conn> {
    Some(conn_at(&base()?))
}

/// What a job told of itself: the bytes carried and to carry, at each report
type Told = Arc<Mutex<Vec<(u64, u64)>>>;

/// A progress that records, and cancels the job `id` of `jobs` once `at` of the total is carried
fn cancel_at(jobs: &Arc<Jobs>, id: &'static str, at: f64) -> (Told, Progress) {
    let (told, jobs) = (Told::default(), jobs.clone());
    let record = told.clone();
    let progress: Progress = Arc::new(move |done, total| {
        record.lock().unwrap().push((done, total));
        if done as f64 >= total as f64 * at {
            jobs.cancel(id);
        }
    });
    (told, progress)
}

fn recorded() -> (Told, Progress) {
    // Never reached: nothing is cancelled
    cancel_at(&Arc::default(), "", f64::INFINITY)
}

async fn names(c: &Conn, dir: &str) -> Vec<String> {
    let mut names: Vec<String> = ops::list(c, dir, false).await.unwrap().into_iter().map(|e| e.name).collect();
    names.sort();
    names
}

/// 試験ごとのフォルダの名前（並べて動かしてもぶつからない）
fn unique(name: &str) -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    format!("t-{name}-{nanos:x}")
}

fn pattern(len: usize, seed: u64) -> Vec<u8> {
    (0..len).map(|i| ((i as u64 * 31 + seed) % 251) as u8).collect()
}

/// 中身を流して書く（区切りは BLOCK と揃えない）
async fn put(c: &Conn, rel: &str, data: &[u8]) {
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
    let owned = data.to_vec();
    let sender = async move {
        for ch in owned.chunks(3 * MIB + 7) {
            if tx.send(Bytes::copy_from_slice(ch)).await.is_err() {
                return;
            }
        }
    };
    let (_, r) = futures_util::join!(sender, ops::put_stream(c, rel, data.len() as u64, None, rx, None));
    r.unwrap();
}

async fn read_all(c: &Conn, rel: &str, len: usize) -> Vec<u8> {
    if len == 0 {
        return Vec::new();
    }
    ops::read_range(c, rel, Range { start: 0, end: len as u64 - 1 }).await.unwrap()
}

/// フォルダの中に、書きかけ（`.fixplor-part`）が残っていない
async fn no_parts(c: &Conn, dir: &str) {
    let names: Vec<String> = ops::list(c, dir, false).await.unwrap().into_iter().map(|e| e.name).collect();
    assert!(names.iter().all(|n| !n.contains("fixplor-part")), "書きかけが残っています: {names:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_watched_folder_tells_of_changes_until_stopped() {
    let (Some(c), Some(other)) = (conn(), conn()) else { return };
    let dir = format!("fixplor/{}", unique("watch"));
    ops::mkdir(&c, &dir).await.unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let stop = tokio_util::sync::CancellationToken::new();
    let changed = move || {
        let _ = tx.send(());
    };
    let work = async {
        // the watch is asked for before the change
        tokio::time::sleep(Duration::from_millis(500)).await;
        for change in ["a.txt", "b.txt"] {
            put(&other, &format!("{dir}/{change}"), b"1").await;
            tokio::time::timeout(Duration::from_secs(10), rx.recv()).await.expect("the change is not told");
            tokio::time::sleep(Duration::from_millis(500)).await;
            while rx.try_recv().is_ok() {}
        }
        stop.cancel();
    };
    let (ended, ()) = futures_util::join!(ops::watch(&c, &dir, stop.clone(), &changed), work);
    ended.unwrap();
    // nothing holds the folder open any more
    ops::remove(&other, &dir).await.unwrap();
    assert_eq!(ops::stat(&other, &dir).await.unwrap_err().code, "not_found");
}

#[tokio::test(flavor = "multi_thread")]
async fn 大きいファイルを_同じ共有の中で_サーバーの中だけでコピーする() {
    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("srv"));
    ops::mkdir(&c, &dir).await.unwrap();
    // 1 回の要求の上限（16 MiB）を超える大きさ
    let data = pattern(20 * MIB + 5, 1);
    put(&c, &format!("{dir}/a.bin"), &data).await;
    let (told, progress) = recorded();
    ops::copy(&c, &format!("{dir}/a.bin"), &format!("{dir}/b.bin"), false, never(), Some(progress)).await.unwrap();
    assert!(read_all(&c, &format!("{dir}/b.bin"), data.len()).await == data);
    assert!(!c.srv_copy_off_same.load(Ordering::Relaxed), "server-side copy が使われていません");
    // One report for each request of the server-side copy
    let size = data.len() as u64;
    assert_eq!(*told.lock().unwrap(), [(16 * MIB as u64, size), (size, size)]);
    no_parts(&c, &dir).await;
    ops::remove(&c, &dir).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn サーバーの中のコピーが使えないときは_読んで書く() {
    let Some(c) = conn() else { return };
    c.srv_copy_off_same.store(true, Ordering::Relaxed);
    let dir = format!("fixplor/{}", unique("client"));
    ops::mkdir(&c, &dir).await.unwrap();
    let data = pattern(9 * MIB + 3, 2);
    put(&c, &format!("{dir}/a.bin"), &data).await;
    let (told, progress) = recorded();
    ops::copy(&c, &format!("{dir}/a.bin"), &format!("{dir}/b.bin"), false, never(), Some(progress)).await.unwrap();
    assert!(read_all(&c, &format!("{dir}/b.bin"), data.len()).await == data);
    let size = data.len() as u64;
    assert_eq!(told.lock().unwrap().last(), Some(&(size, size)));
    no_parts(&c, &dir).await;
    ops::remove(&c, &dir).await.unwrap();
}

/// Names go to the server as UTF-16 (`vendor/smb` `wire_name`): also the characters that take two units
#[tokio::test(flavor = "multi_thread")]
async fn 名前は_補助平面の文字も_そのまま往復する() {
    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("𠮷野家😀"));
    ops::mkdir(&c, &dir).await.unwrap();
    put(&c, &format!("{dir}/😀.txt"), b"name").await;
    ops::mv(&c, &format!("{dir}/😀.txt"), &format!("{dir}/𠮷.txt"), false, never(), None).await.unwrap();
    let names: Vec<String> = ops::list(&c, &dir, false).await.unwrap().into_iter().map(|e| e.name).collect();
    assert_eq!(names, ["𠮷.txt"]);
    assert_eq!(read_all(&c, &format!("{dir}/𠮷.txt"), 4).await, b"name");
    ops::remove(&c, &dir).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn 共有をまたいでコピーする() {
    let Some(c) = conn() else { return };
    let name = unique("cross");
    let (src, dst) = (format!("fixplor/{name}"), format!("fixplor2/{name}"));
    ops::mkdir(&c, &src).await.unwrap();
    let data = pattern(3 * MIB + 1, 3);
    put(&c, &format!("{src}/a.bin"), &data).await;
    ops::copy(&c, &src, &dst, false, never(), None).await.unwrap();
    assert!(read_all(&c, &format!("{dst}/a.bin"), data.len()).await == data);
    ops::remove(&c, &src).await.unwrap();
    ops::remove(&c, &dst).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn フォルダを中身ごとコピーする() {
    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("tree"));
    let src = format!("{dir}/src");
    ops::mkdir(&c, &dir).await.unwrap();
    ops::mkdir(&c, &src).await.unwrap();
    ops::mkdir(&c, &format!("{src}/sub")).await.unwrap();
    let mut files = Vec::new();
    for i in 0..12u64 {
        files.push((format!("x{i}.txt"), pattern(100 + i as usize * 37, i)));
    }
    for i in 0..5u64 {
        files.push((format!("sub/y{i}.txt"), pattern(i as usize * 1000, 100 + i)));
    }
    for (name, data) in &files {
        put(&c, &format!("{src}/{name}"), data).await;
    }
    let (told, progress) = recorded();
    ops::copy(&c, &src, &format!("{dir}/dst"), false, never(), Some(progress)).await.unwrap();
    for (name, data) in &files {
        assert!(&read_all(&c, &format!("{dir}/dst/{name}"), data.len()).await == data, "{name} が違います");
    }
    // The total counts the whole tree from the start
    let size: u64 = files.iter().map(|(_, data)| data.len() as u64).sum();
    let told = told.lock().unwrap().clone();
    assert!(told.iter().all(|&(_, total)| total == size), "{told:?}");
    assert_eq!(told.iter().map(|&(done, _)| done).max(), Some(size));
    let copied = ops::list(&c, &format!("{dir}/dst"), false).await.unwrap().len();
    assert_eq!(copied, 13);
    no_parts(&c, &format!("{dir}/dst")).await;
    no_parts(&c, &format!("{dir}/dst/sub")).await;
    ops::remove(&c, &dir).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn このデバイスとの間で_画面を通さずに運ぶ() {
    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("local"));
    ops::mkdir(&c, &dir).await.unwrap();
    let local = tempfile::tempdir().unwrap();
    let data = pattern(9 * MIB + 3, 4);
    let src = local.path().join("a.bin");
    std::fs::write(&src, &data).unwrap();

    ops::put_local(&c, &format!("{dir}/a.bin"), &src, never(), None).await.unwrap();
    assert!(read_all(&c, &format!("{dir}/a.bin"), data.len()).await == data);
    // 同名があれば、書かない
    let again = ops::put_local(&c, &format!("{dir}/a.bin"), &src, never(), None).await.unwrap_err();
    assert_eq!(again.code, "exists");

    let dest = local.path().join("b.bin");
    let entry = ops::get_local(&c, &format!("{dir}/a.bin"), &dest, None).await.unwrap();
    // Receiving never replaces a local file
    assert_eq!(ops::get_local(&c, &format!("{dir}/a.bin"), &dest, None).await.unwrap_err().code, "exists");
    assert_eq!(entry.size, Some(data.len() as u64));
    assert!(std::fs::read(&dest).unwrap() == data);
    // 一時のファイルが残っていない
    let names: Vec<_> = std::fs::read_dir(local.path()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(names.len(), 2, "{names:?}");
    no_parts(&c, &dir).await;
    ops::remove(&c, &dir).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn 表示の中継の読み取りは_大きい範囲も途中からも正しく返す() {
    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("range"));
    ops::mkdir(&c, &dir).await.unwrap();
    let data = pattern(12 * MIB, 5);
    put(&c, &format!("{dir}/a.bin"), &data).await;
    let (start, end) = (MIB as u64 + 13, 11 * MIB as u64 + 2);
    let got = ops::read_range(&c, &format!("{dir}/a.bin"), Range { start, end }).await.unwrap();
    assert!(got == data[start as usize..=end as usize]);
    ops::remove(&c, &dir).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_put_local_leaves_nothing_on_the_server() {
    use crate::webdav::commands::{run_stoppable, Jobs};
    use std::sync::Arc;

    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("cancel-up"));
    ops::mkdir(&c, &dir).await.unwrap();
    let local = tempfile::tempdir().unwrap();
    let src = local.path().join("big.bin");
    std::fs::write(&src, pattern(64 * MIB, 7)).unwrap();
    let jobs = Arc::new(Jobs::default());
    let jobs_cb = jobs.clone();
    let progress: crate::webdav::Progress = Arc::new(move |_done, _total| {
        jobs_cb.cancel("up");
    });
    let rel = format!("{dir}/big.bin");
    let r = run_stoppable(&jobs, Some("up"), |stop| ops::put_local(&c, &rel, &src, stop, Some(progress))).await;
    assert_eq!(r.unwrap_err().code, "aborted");
    let left: Vec<String> = ops::list(&c, &dir, false).await.unwrap().into_iter().map(|e| e.name).collect();
    assert!(left.is_empty(), "{left:?}");
    ops::remove(&c, &dir).await.unwrap();
}

/// 12 files in a folder and one below it, 1 MiB each
async fn tree(c: &Conn, src: &str) {
    ops::mkdir(c, src).await.unwrap();
    ops::mkdir(c, &format!("{src}/sub")).await.unwrap();
    for i in 0..12 {
        let sub = if i < 2 { "sub/" } else { "" };
        put(c, &format!("{src}/{sub}{i}.bin"), &pattern(MIB, i)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_a_folder_copy_removes_all_it_made() {
    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("cancel-copy"));
    ops::mkdir(&c, &dir).await.unwrap();
    tree(&c, &format!("{dir}/src")).await;
    let jobs = Arc::new(Jobs::default());
    // Half way: some files are whole in the unfinished folder, others are not started
    let (_, progress) = cancel_at(&jobs, "cp", 0.5);
    let e = ops::copy(&c, &format!("{dir}/src"), &format!("{dir}/dst"), false, stop_signal(&jobs, Some("cp")), Some(progress)).await.unwrap_err();
    assert_eq!(e.code, "aborted", "{}", e.message);
    assert_eq!(names(&c, &dir).await, ["src"]);
    assert_eq!(ops::size(&c, &format!("{dir}/src")).await.unwrap(), (12 * MIB as u64, 12, 1, false));
    ops::remove(&c, &dir).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_the_copy_of_one_file_leaves_nothing() {
    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("cancel-file"));
    ops::mkdir(&c, &dir).await.unwrap();
    // Larger than one request of the server-side copy, and than what is asked for at once when reading and writing
    put(&c, &format!("{dir}/a.bin"), &pattern(33 * MIB, 9)).await;
    for by_client in [false, true] {
        c.srv_copy_off_same.store(by_client, Ordering::Relaxed);
        let jobs = Arc::new(Jobs::default());
        let (told, progress) = cancel_at(&jobs, "cp", 0.0);
        let e = ops::copy(&c, &format!("{dir}/a.bin"), &format!("{dir}/b.bin"), false, stop_signal(&jobs, Some("cp")), Some(progress)).await.unwrap_err();
        assert_eq!(e.code, "aborted", "{}", e.message);
        assert!(told.lock().unwrap().iter().all(|&(done, total)| done < total));
        assert_eq!(names(&c, &dir).await, ["a.bin"]);
    }
    ops::remove(&c, &dir).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_a_move_between_shares_keeps_the_source_and_leaves_nothing() {
    let Some(c) = conn() else { return };
    let name = unique("cancel-mv");
    let (from, to) = (format!("fixplor/{name}"), format!("fixplor2/{name}"));
    ops::mkdir(&c, &from).await.unwrap();
    ops::mkdir(&c, &to).await.unwrap();
    tree(&c, &format!("{from}/src")).await;
    let jobs = Arc::new(Jobs::default());
    let (_, progress) = cancel_at(&jobs, "mv", 0.5);
    let e = ops::mv(&c, &format!("{from}/src"), &format!("{to}/dst"), false, stop_signal(&jobs, Some("mv")), Some(progress)).await.unwrap_err();
    assert_eq!(e.code, "aborted", "{}", e.message);
    assert!(names(&c, &to).await.is_empty());
    assert_eq!(ops::size(&c, &format!("{from}/src")).await.unwrap(), (12 * MIB as u64, 12, 1, false));
    ops::remove(&c, &from).await.unwrap();
    ops::remove(&c, &to).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_of_another_place_of_the_same_server_is_copied_by_one_connection() {
    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("places"));
    ops::mkdir(&c, &dir).await.unwrap();
    let data = pattern(20 * MIB + 5, 10);
    let size = data.len() as u64;
    put(&c, &format!("{dir}/a.bin"), &data).await;

    // A second place, registered at a folder of the same share, and one at another share
    let inner = conn_at(&format!("{}{dir}", base().unwrap()));
    let outer = conn_at(&format!("{}fixplor2", base().unwrap()));
    let name = unique("places");
    for (other, to) in [(&inner, "b.bin"), (&outer, name.as_str())] {
        let (told, progress) = recorded();
        let entry = ops::copy_between(&c, &format!("{dir}/a.bin"), other, to, never(), Some(progress)).await.unwrap();
        assert_eq!(entry.size, Some(size));
        assert!(read_all(other, to, data.len()).await == data);
        // Bytes counted by a server-side copy that the server refused are not counted twice
        assert_eq!(told.lock().unwrap().iter().map(|&(done, _)| done).max(), Some(size));
        // A taken name is not replaced
        let again = ops::copy_between(&c, &format!("{dir}/a.bin"), other, to, never(), None).await.unwrap_err();
        assert_eq!(again.code, "exists");
    }
    // Each share is signed in to on its own, so the server copies only within one share
    assert!(!inner.srv_copy_off_same.load(Ordering::Relaxed), "server-side copy が使われていません");
    ops::remove(&outer, &name).await.unwrap();
    ops::remove(&c, &dir).await.unwrap();
}

/// A relay to the server of `base` that can stop passing anything on, with both connections left open: a server that
/// has stopped answering. Returns the address to register, and the switch
async fn relay(base: &str) -> (String, Arc<AtomicBool>) {
    let url = crate::webdav::url::parse_any(base).unwrap();
    let server = format!("{}:{}", url.host_str().unwrap(), url.port().unwrap_or(445));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let stalled = Arc::new(AtomicBool::new(false));
    let switch = stalled.clone();
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            let server = tokio::net::TcpStream::connect(&server).await.unwrap();
            let ((from_client, to_client), (from_server, to_server)) = (client.into_split(), server.into_split());
            tokio::spawn(pass(from_client, to_server, stalled.clone()));
            tokio::spawn(pass(from_server, to_client, stalled.clone()));
        }
    });
    (format!("smb://127.0.0.1:{port}/"), switch)
}

async fn pass(mut from: tokio::net::tcp::OwnedReadHalf, mut to: tokio::net::tcp::OwnedWriteHalf, stalled: Arc<AtomicBool>) {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let Ok(n) = from.read(&mut buf).await else { return };
        if stalled.load(Ordering::SeqCst) {
            // Held, not closed
            std::future::pending::<()>().await;
        }
        if n == 0 || to.write_all(&buf[..n]).await.is_err() {
            return;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_ends_when_the_server_stops_answering() {
    let Some(direct) = conn() else { return };
    let dir = format!("fixplor/{}", unique("stall"));
    ops::mkdir(&direct, &dir).await.unwrap();
    ops::mkdir(&direct, &format!("{dir}/src")).await.unwrap();
    // As many files as are carried at once, so that what is asked for at once takes all the credits
    for i in 0..4 {
        put(&direct, &format!("{dir}/src/{i}.bin"), &pattern(32 * MIB, i)).await;
    }
    let (address, stalled) = relay(&base().unwrap()).await;
    let c = conn_at(&address);
    c.srv_copy_off_same.store(true, Ordering::Relaxed);

    let jobs = Arc::new(Jobs::default());
    let switch = stalled.clone();
    let progress: Progress = Arc::new(move |done, total| {
        if done >= total / 4 {
            switch.store(true, Ordering::SeqCst);
        }
    });
    let stop = stop_signal(&jobs, Some("cp"));
    let cancel = async {
        while !stalled.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        jobs.cancel("cp");
        Instant::now()
    };
    let (src, dst) = (format!("{dir}/src"), format!("{dir}/dst"));
    let copy = async {
        let ended = tokio::time::timeout(Duration::from_secs(90), ops::copy(&c, &src, &dst, false, stop, Some(progress))).await;
        (ended, Instant::now())
    };
    let ((ended, ended_at), cancelled_at) = futures_util::join!(copy, cancel);
    let e = ended.expect("cancelling did not end").unwrap_err();
    assert_eq!(e.code, "partial", "{}", e.message);
    assert!(e.message.contains(".part"), "{}", e.message);
    // Given up like other cancelled work, not after each request of the clean-up has run out of time in turn
    let took = ended_at - cancelled_at;
    assert!(took < Duration::from_secs(30), "{took:?}");
    assert!(c.abandoned.load(Ordering::Relaxed));
    assert!(!names(&direct, &dir).await.contains(&"dst".to_string()));
    let _ = ops::remove(&direct, &dir).await;
}

/// `len` bytes of the pattern from `start` on
fn pattern_from(start: usize, len: usize) -> Vec<u8> {
    (start..start + len).map(|i| ((i as u64 * 31 + 11) % 251) as u8).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_file_goes_from_one_server_to_another_as_it_is_read() {
    let Some(c) = conn() else { return };
    // Another host name is another server as far as the places tell
    let other = conn_at(&base().unwrap().replacen("127.0.0.1", "localhost", 1));
    assert!(!c.same_login(&other), "the test needs an address with 127.0.0.1");
    let from = format!("fixplor/{}", unique("big"));
    // A folder of its own, to see all that a cancelled copy leaves
    let dir = format!("fixplor2/{}", unique("big"));
    ops::mkdir(&other, &dir).await.unwrap();
    let to = format!("{dir}/big.bin");
    // More than the 256 MiB that the screen can take in one piece
    let (size, step) = (257 * MIB + 3, 4 * MIB);
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
    let send = async move {
        for start in (0..size).step_by(step) {
            if tx.send(Bytes::from(pattern_from(start, step.min(size - start)))).await.is_err() {
                return;
            }
        }
    };
    let (_, sent) = futures_util::join!(send, ops::put_stream(&c, &from, size as u64, None, rx, None));
    sent.unwrap();

    let jobs = Arc::new(Jobs::default());
    let (_, progress) = cancel_at(&jobs, "put", 0.1);
    let e = ops::copy_between(&c, &from, &other, &to, stop_signal(&jobs, Some("put")), Some(progress)).await.unwrap_err();
    assert_eq!(e.code, "aborted", "{}", e.message);
    assert!(names(&other, &dir).await.is_empty());

    let (told, progress) = recorded();
    ops::copy_between(&c, &from, &other, &to, never(), Some(progress)).await.unwrap();
    assert_eq!(told.lock().unwrap().iter().map(|&(done, _)| done).max(), Some(size as u64));
    assert_eq!(ops::stat(&other, &to).await.unwrap().size, Some(size as u64));
    for start in (0..size).step_by(step) {
        let end = (start + step).min(size);
        let got = ops::read_range(&other, &to, Range { start: start as u64, end: end as u64 - 1 }).await.unwrap();
        assert!(got == pattern_from(start, end - start), "{start} あたりが違います");
    }
    ops::remove(&c, &from).await.unwrap();
    ops::remove(&other, &dir).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_move_between_shares_and_back_verifies_the_tree() {
    let Some(c) = conn() else { return };
    let name = unique("mv");
    let (from, to) = (format!("fixplor/{name}"), format!("fixplor2/{name}"));
    ops::mkdir(&c, &from).await.unwrap();
    ops::mkdir(&c, &format!("{from}/sub")).await.unwrap();
    let data = pattern(3 * MIB + 5, 8);
    put(&c, &format!("{from}/sub/a.bin"), &data).await;
    // Taken names are not replaced, and the source stays
    ops::mkdir(&c, &to).await.unwrap();
    assert_eq!(ops::mv(&c, &from, &to, false, never(), None).await.unwrap_err().code, "exists");
    ops::remove(&c, &to).await.unwrap();

    ops::mv(&c, &from, &to, false, never(), None).await.unwrap();
    assert_eq!(ops::stat(&c, &from).await.unwrap_err().code, "not_found");
    assert!(read_all(&c, &format!("{to}/sub/a.bin"), data.len()).await == data);
    ops::mv(&c, &to, &from, false, never(), None).await.unwrap();
    assert!(read_all(&c, &format!("{from}/sub/a.bin"), data.len()).await == data);
    assert_eq!(ops::stat(&c, &to).await.unwrap_err().code, "not_found");
    ops::remove(&c, &from).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn two_names_for_the_same_share_never_authorize_overwriting_the_source() {
    let Some(c) = conn() else { return };
    let name = unique("alias");
    let from = format!("fixplor/{name}");
    let alias = format!("fixplor_alias/{name}");
    put(&c, &from, b"keep").await;
    assert_eq!(read_all(&c, &alias, 4).await, b"keep");
    assert_eq!(ops::mv(&c, &from, &alias, true, never(), None).await.unwrap_err().code, "same_path");
    assert_eq!(read_all(&c, &from, 4).await, b"keep");
    ops::remove(&c, &from).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_get_local_stops_transfer_and_leaves_no_temp_file() {
    use crate::webdav::commands::{run_job, Jobs};
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("cancel-dl"));
    ops::mkdir(&c, &dir).await.unwrap();
    let data = pattern(20 * MIB, 6);
    put(&c, &format!("{dir}/big.bin"), &data).await;

    let dst_dir = tempfile::tempdir().unwrap();
    let dest = dst_dir.path().join("big.bin");
    let jobs = Arc::new(Jobs::default());
    let jobs_cb = jobs.clone();
    let fired = Arc::new(AtomicBool::new(false));
    let fired_cb = fired.clone();
    let progress: crate::webdav::Progress = Arc::new(move |_done, _total| {
        if !fired_cb.swap(true, Ordering::SeqCst) {
            jobs_cb.cancel("dl-cancel-test");
        }
    });
    let res = run_job(&jobs, Some("dl-cancel-test"), ops::get_local(&c, &format!("{dir}/big.bin"), &dest, Some(progress))).await;
    assert!(fired.load(Ordering::SeqCst), "progress should have fired before completion");
    assert_eq!(res.unwrap_err().code, "aborted");
    assert!(jobs.is_empty());
    let leftovers: Vec<_> = std::fs::read_dir(dst_dir.path()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(leftovers.is_empty(), "partial or destination file left behind: {leftovers:?}");
    ops::remove(&c, &dir).await.unwrap();
}
