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

fn all_drives() -> u32 {
    crate::fs::dirindex::default_roots().iter().filter_map(|r| path_drive_bit(r.to_str()?)).fold(0, |a, b| a | b)
}

/// ジャンプと同じ道筋で探す
fn jump_paths(index: &DirIndex, words: &[&str], dirs_only: bool, near: Option<&Path>) -> (Vec<PathBuf>, IndexState) {
    let anchors = near.map(|p| jump::Anchor { place: "local".into(), dir: p.to_str().unwrap().replace('\\', "/"), kind: "here".into() }).into_iter().collect();
    let req = Request { words: words.iter().map(|w| w.to_string()).collect(), items: Vec::new(), anchors, local: "local".into(), index: true, dirs_only, exclude: Vec::new(), limit: 100 };
    let answer = jump::search(index, &req, &AtomicBool::new(false));
    (answer.hits.into_iter().map(|h| PathBuf::from(h.path)).collect(), answer.index.state)
}

#[test]
#[ignore = "サービスを入れる"]
fn live_1_install() {
    let msi = Path::new(env!("CARGO_MANIFEST_DIR")).join(r"windows-service\fixplor-ntfs-index.msi");
    assert_eq!(status().unwrap().state, ServiceState::NotInstalled);
    let verified = verify(&msi, MSI_SHA256).unwrap();
    // 確かめた MSI を開いたまま、Windows インストーラーが読めること
    assert_eq!(install_verified(&verified), Ok(ActionOutcome::Completed));
    assert!(installed_revision().unwrap() > 0);
    wait("the first read", 180, || drives().ready & (1 << 2) != 0 && drives().building == 0);
    let status = status().unwrap();
    assert_eq!(status.state, ServiceState::Active);
    assert!(status.drives.contains(&"C:".to_string()) && !status.update_available, "{status:?}");
}

#[test]
#[ignore = "サービスが動いていること"]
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
#[ignore = "サービスが全部のドライブを受け持っていること"]
fn live_3_startup_does_not_crawl_covered_drives() {
    wait("every drive", 120, || drives().ready == all_drives());
    let index = Arc::new(DirIndex::load(None));
    spawn_background(&index);
    let until = Instant::now() + Duration::from_secs(5);
    while Instant::now() < until {
        assert!(!index.status().building && index.status().count == 0, "{:?}", index.status());
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(jump_paths(&index, &["windows"], false, None).1, IndexState::Ready);
}

#[test]
#[ignore = "サービスが動いていること。途中で止める"]
fn live_4_falls_back_when_the_service_stops() {
    let index = Arc::new(DirIndex::load(None));
    spawn_background(&index);
    std::thread::sleep(Duration::from_secs(2));
    assert!(!index.status().building);
    let start = Instant::now();
    assert!(std::process::Command::new("sc.exe").args(["stop", "FixplorNtfsIndex"]).status().unwrap().success());
    wait("the service stops", 5, || status().unwrap().state == ServiceState::Stopped);
    println!("stopped in {} ms", start.elapsed().as_millis());
    // 止まったあとの検索が、空の結果を「完了」とは言わず、走査を始めさせる。
    let (_, state) = jump_paths(&index, &["windows"], false, None);
    assert_ne!(state, IndexState::Ready);
    wait("the app's own crawl starts", 5, || index.status().building);
    wait("something is found without the service", 60, || !jump_paths(&index, &["users"], true, None).0.is_empty());
}
