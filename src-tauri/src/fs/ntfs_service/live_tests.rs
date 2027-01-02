//! 本物のサービスを相手にした試験。`windows/index/test-ci.ps1` が、管理者として、サービスの様子を変えながら 1 つずつ呼ぶ。

use super::installer::{install_verified, installed_revision, verify, MSI_SHA256};
use super::*;
use crate::fs::dirindex::{spawn_background, DirIndex, IndexState};
use crate::fs::jump::{self, Request};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn wait(what: &str, seconds: u64, ok: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(seconds);
    while !ok() {
        assert!(Instant::now() < until, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// サービスが受け持つドライブの根と、全部のドライブを受け持っているか。
/// NTFS でないドライブや、USN ジャーナルの無いドライブは受け持たない（ジャーナルは作らない）
fn covered_roots() -> (Vec<PathBuf>, bool) {
    wait("every read to end", 60, || drives().ready & (1 << 2) != 0 && drives().building == 0);
    let ready = drives().ready;
    let (covered, rest): (Vec<_>, Vec<_>) = crate::fs::dirindex::default_roots().into_iter().partition(|r| r.to_str().and_then(path_drive_bit).is_some_and(|b| ready & b != 0));
    println!("covered: {covered:?}, not covered: {rest:?}");
    (covered, rest.is_empty())
}

/// ジャンプと同じ道筋で探す
fn jump_paths(index: &DirIndex, words: &[&str], dirs_only: bool, near: Option<&Path>) -> (Vec<PathBuf>, IndexState) {
    let anchors = near.map(|p| jump::Anchor { place: "local".into(), dir: p.to_str().unwrap().replace('\\', "/"), kind: "here".into() }).into_iter().collect();
    let req = Request { words: words.iter().map(|w| w.to_string()).collect(), items: Vec::new(), anchors, local: "local".into(), index: true, dirs_only, exclude: Vec::new(), limit: 100 };
    let answer = jump::search(index, &req, &AtomicBool::new(false));
    (answer.hits.into_iter().map(|h| PathBuf::from(h.path)).collect(), answer.index.state)
}

#[test]
#[ignore = "サービスをインストールする"]
fn live_1_install() {
    let msi = Path::new(env!("CARGO_MANIFEST_DIR")).join(r"windows-service\fixplor-ntfs-index.msi");
    assert_eq!(status().unwrap().state, ServiceState::NotInstalled);
    let verified = verify(&msi, MSI_SHA256).unwrap();
    // 照合した MSI を開いたまま、Windows インストーラーが読めること
    assert_eq!(install_verified(&verified), Ok(ActionOutcome::Completed));
    assert!(installed_revision().unwrap() > 0);
    wait("the first read", 180, || drives().ready & (1 << 2) != 0 && drives().building == 0);
    let status = status().unwrap();
    assert_eq!(status.state, ServiceState::Active);
    assert!(status.drives.contains(&"C:".to_string()) && !status.update_available, "{status:?}");
}

#[test]
#[ignore = "サービスが必要"]
fn live_2_jump_uses_the_service() {
    let tmp = tempfile::Builder::new().prefix("fxlive-").tempdir_in(r"C:\").unwrap();
    let token = tmp.path().file_name().unwrap().to_str().unwrap().replace("fxlive-", "fxt").to_lowercase();
    let make = |dir: &str| {
        let dir = tmp.path().join(dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("{token} 請求書.txt"));
        std::fs::write(&file, "").unwrap();
        file
    };
    let (a, b, hidden) = (make("a"), make(r"b\deep"), make("node_modules"));
    let index = DirIndex::load(None);
    // 書いた直後の 1 回目から、別のフォルダの全部が返る。
    let (found, _) = jump_paths(&index, &[&token, "請求"], false, None);
    assert!(found.contains(&a) && found.contains(&b) && !found.contains(&hidden), "{found:?}");
    let (found, _) = jump_paths(&index, &["fxlive-", "deep"], true, None);
    assert!(found.contains(&tmp.path().join(r"b\deep")), "{found:?}");
    let near = tmp.path().join("b");
    let (found, _) = jump_paths(&index, &["e"], false, Some(&near));
    assert!(found.iter().any(|p| p.starts_with(&near)), "よくある語でも、近くのものは候補に残る: {found:?}");
    std::fs::rename(&a, a.with_file_name(format!("{token} moved.txt"))).unwrap();
    let (found, _) = jump_paths(&index, &[&token], false, None);
    assert!(!found.contains(&a) && found.iter().any(|p| p.ends_with(format!("{token} moved.txt"))), "{found:?}");
    // アプリの中のインデックスは使っていない。
    assert_eq!(index.status().count, 0);

    for word in ["a", "windows", "exe", &token] {
        let start = Instant::now();
        let (found, state) = jump_paths(&index, &[word], false, None);
        println!("jump '{word}': {} hits, {state:?}, {} ms", found.len(), start.elapsed().as_millis());
    }
    assert_eq!(index.service_shortfall(), 0, "すべて最後まで答えた");
}

#[test]
#[ignore = "サービスが必要"]
fn live_3_startup_does_not_crawl_covered_drives() {
    let (covered, all) = covered_roots();
    // left by an earlier run: it knows the covered drives, so they are not read again
    let index = Arc::new(DirIndex::knowing(&covered));
    spawn_background(&index);
    let until = Instant::now() + Duration::from_secs(5);
    while Instant::now() < until {
        assert!(!all || (!index.status().building && index.status().count == covered.len()), "a covered drive was read");
        std::thread::sleep(Duration::from_millis(20));
    }
    if all {
        assert_eq!(jump_paths(&index, &["windows"], false, None).1, IndexState::Ready);
    }
}

#[test]
#[ignore = "サービスが必要。途中で停止する"]
fn live_4_falls_back_when_the_service_stops() {
    let (covered, _) = covered_roots();
    // left by an earlier run, with a folder which is not on the disk to tell it from what is read now
    let earlier = covered[0].join("fxlive-earlier-run");
    let index = Arc::new(DirIndex::knowing(&[covered.clone(), vec![earlier.clone()]].concat()));
    spawn_background(&index);
    std::thread::sleep(Duration::from_secs(2));
    // drives which the service does not cover are read first
    wait("the other drives are read", 300, || !index.status().building);
    assert!(index.has_root(&earlier), "a covered drive was read again");
    let start = Instant::now();
    assert!(std::process::Command::new("sc.exe").args(["stop", "FixplorNtfsIndex"]).status().unwrap().success());
    wait("the service stops", 5, || status().unwrap().state == ServiceState::Stopped);
    println!("stopped in {} ms", start.elapsed().as_millis());
    // the earlier index is searched from the first search on, also while the app reads the drives again
    let found = || jump_paths(&index, &["fxlive-earlier-run"], true, None);
    assert!(found().0.iter().any(|p| p.ends_with("fxlive-earlier-run")));
    wait("the app's own crawl starts", 5, || index.status().building);
    let (paths, state) = found();
    assert!(paths.iter().any(|p| p.ends_with("fxlive-earlier-run")), "{paths:?}");
    assert_eq!(state, IndexState::Rebuilding);
}
