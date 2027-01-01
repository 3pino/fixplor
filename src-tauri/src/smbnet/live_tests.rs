//! 本物の SMB サーバーを使う試験（CI の Linux で、Samba を立てて動かす）。
//! `FIXPLOR_SMB_TEST`（接続先。例 `smb://127.0.0.1/`）・`FIXPLOR_SMB_USER`・`FIXPLOR_SMB_PASS` が無ければ、何もしないで通る。
//! サーバーには、書ける共有 `fixplor` と `fixplor2` が要る。

use super::ops::{self, Range};
use super::pool::{connect_for_test, Conn};
use crate::webdav::commands::never;
use bytes::Bytes;
use std::sync::atomic::Ordering;
use std::time::Duration;

const MIB: usize = 1024 * 1024;

fn conn() -> Option<Conn> {
    let base = std::env::var("FIXPLOR_SMB_TEST").ok().filter(|s| !s.is_empty())?;
    let user = std::env::var("FIXPLOR_SMB_USER").unwrap_or_default();
    let pass = std::env::var("FIXPLOR_SMB_PASS").unwrap_or_default();
    Some(connect_for_test(&base, &user, &pass).expect("接続先を読めません"))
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
    ops::copy(&c, &format!("{dir}/a.bin"), &format!("{dir}/b.bin"), false, never()).await.unwrap();
    assert!(read_all(&c, &format!("{dir}/b.bin"), data.len()).await == data);
    assert!(!c.srv_copy_off_same.load(Ordering::Relaxed), "server-side copy が使われていません");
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
    ops::copy(&c, &format!("{dir}/a.bin"), &format!("{dir}/b.bin"), false, never()).await.unwrap();
    assert!(read_all(&c, &format!("{dir}/b.bin"), data.len()).await == data);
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
    ops::mv(&c, &format!("{dir}/😀.txt"), &format!("{dir}/𠮷.txt"), false, never()).await.unwrap();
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
    ops::copy(&c, &src, &dst, false, never()).await.unwrap();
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
    ops::copy(&c, &src, &format!("{dir}/dst"), false, never()).await.unwrap();
    for (name, data) in &files {
        assert!(&read_all(&c, &format!("{dir}/dst/{name}"), data.len()).await == data, "{name} が違います");
    }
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

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_a_folder_copy_preserves_the_source_and_never_publishes_a_partial_copy() {
    use crate::webdav::commands::{run_stoppable, Jobs};

    let Some(c) = conn() else { return };
    let dir = format!("fixplor/{}", unique("cancel-copy"));
    ops::mkdir(&c, &dir).await.unwrap();
    ops::mkdir(&c, &format!("{dir}/src")).await.unwrap();
    for i in 0..12 {
        put(&c, &format!("{dir}/src/{i}.bin"), &pattern(4 * MIB, i)).await;
    }
    let jobs = Jobs::default();
    let (from, to) = (format!("{dir}/src"), format!("{dir}/dst"));
    let copy = run_stoppable(&jobs, Some("cp"), |stop| ops::copy(&c, &from, &to, false, stop));
    let cancel = async {
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        jobs.cancel("cp");
    };
    let (r, ()) = futures_util::join!(copy, cancel);
    let names: Vec<String> = ops::list(&c, &dir, false).await.unwrap().into_iter().map(|e| e.name).collect();
    // The server may be faster than the cancel. Either way nothing half-done is visible
    match r {
        Ok(_) => assert_eq!(ops::size(&c, &to).await.unwrap(), ops::size(&c, &from).await.unwrap()),
        Err(e) => {
            assert_eq!(e.code, "aborted");
            assert!(names.iter().all(|n| n == "src" || n.starts_with(".fixplor-")));
        }
    }
    assert_eq!(ops::size(&c, &from).await.unwrap(), (48 * MIB as u64, 12, 0, false));
    // Cleanup only: a request sent before the cancel can still land, leaving the folder `not_empty`
    let _ = ops::remove(&c, &dir).await;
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
    assert_eq!(ops::mv(&c, &from, &to, false, never()).await.unwrap_err().code, "exists");
    ops::remove(&c, &to).await.unwrap();

    ops::mv(&c, &from, &to, false, never()).await.unwrap();
    assert_eq!(ops::stat(&c, &from).await.unwrap_err().code, "not_found");
    assert!(read_all(&c, &format!("{to}/sub/a.bin"), data.len()).await == data);
    ops::mv(&c, &to, &from, false, never()).await.unwrap();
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
    assert_eq!(ops::mv(&c, &from, &alias, true, never()).await.unwrap_err().code, "same_path");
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
