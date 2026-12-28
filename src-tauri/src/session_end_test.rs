//! A sign-out of Windows, as Fixplor gets it: once Windows asked whether the session may end, nothing of Fixplor starts
//! a process (it would not start, and Windows' dialog would hold up the sign-out).

use crate::fs::{self, dirindex::Ignore, grep::GrepOptions};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use tauri_kit::session_end::{self, test};

/// Run by the test below, in a process of its own: what is told of the session stays in the process.
#[test]
#[ignore = "a child of the test below"]
fn after_windows_asks() {
    session_end::watch();
    let started = test::Started::watch();
    assert!(test::query().iter().all(|&answer| answer != 0));
    let before = started.total();

    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("needle.txt");
    std::fs::write(&file, "needle\n").unwrap();
    let cancel = AtomicBool::new(false);
    let ignore = Ignore::new(&[]);
    // The version of a command (the page of the dependencies)
    assert!(fs::which(&["fixplor-probe".into()]).is_none());
    // The drives and the WSL distributions
    fs::places();
    // Searching, with `fd` and `rg` on the PATH: the built-in search answers instead
    fs::search(dir.path(), "needle", false, &ignore, fs::Limits::default(), &cancel, |_| {}).unwrap();
    let options = GrepOptions { show_hidden: false, case_sensitive: false, use_ignore: false };
    fs::grep::grep(dir.path(), "needle", options, &ignore, fs::Limits::default(), &cancel, |_| {}).unwrap();
    assert_eq!(fs::grep::grep_lines(&file, "needle", false, 0, 10, &cancel).unwrap().len(), 1);
    // The index service
    assert!(fs::ntfs_service::start().is_err());
    assert_eq!(started.total(), before);
}

#[test]
fn a_sign_out_starts_no_process() {
    // `fd`, `rg` and a command to ask the version of, which would be counted if started
    let tools = tempfile::tempdir().unwrap();
    let shell = std::env::var_os("ComSpec").unwrap();
    for name in ["fd.exe", "rg.exe", "fixplor-probe.exe"] {
        std::fs::copy(&shell, tools.path().join(name)).unwrap();
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let path = std::env::join_paths(std::iter::once(tools.path().to_path_buf()).chain(std::env::split_paths(&path))).unwrap();
    let out = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "session_end_test::after_windows_asks", "--ignored", "--nocapture"])
        .env("PATH", path)
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success() && said.contains("1 passed"), "{said}{}", String::from_utf8_lossy(&out.stderr));
}
