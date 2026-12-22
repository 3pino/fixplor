use super::*;
use std::fs as stdfs;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use tempfile::tempdir;

fn write(path: &Path, body: &str) {
    stdfs::write(path, body).unwrap();
}

fn read(path: &Path) -> String {
    stdfs::read_to_string(path).unwrap()
}

/// 一時のファイル（.fixplor-*.part）が残っていないこと
fn no_leftovers(dir: &Path) {
    let left: Vec<_> = stdfs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with(".fixplor-"))
        .collect();
    assert!(left.is_empty(), "一時のファイルが残っています: {left:?}");
}

#[test]
fn abs_rejects_relative_empty_and_nul() {
    assert_eq!(abs("").unwrap_err().code, "invalid");
    assert_eq!(abs("a/b").unwrap_err().code, "invalid");
    assert_eq!(abs("/a\0b").unwrap_err().code, "invalid");
    let d = tempdir().unwrap();
    assert!(abs(&d.path().to_string_lossy()).is_ok());
}

#[test]
fn list_reports_kind_size_hidden() {
    let d = tempdir().unwrap();
    write(&d.path().join("a.txt"), "hello");
    write(&d.path().join(".secret"), "");
    stdfs::create_dir(d.path().join("sub")).unwrap();
    let mut got = list(d.path()).unwrap();
    got.sort_by(|a, b| a.name.cmp(&b.name));
    let names: Vec<_> = got.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, [".secret", "a.txt", "sub"]);
    assert!(got[0].hidden);
    assert_eq!((got[1].kind, got[1].size, got[1].hidden), (Kind::File, Some(5), false));
    assert_eq!((got[2].kind, got[2].size), (Kind::Dir, None));
    assert!(got[1].modified.is_some());
    assert_eq!(got[1].path, d.path().join("a.txt").to_string_lossy());
}

#[test]
fn list_of_missing_or_file_fails_with_code() {
    let d = tempdir().unwrap();
    write(&d.path().join("f"), "x");
    assert_eq!(list(&d.path().join("nope")).unwrap_err().code, "not_found");
    assert_eq!(list(&d.path().join("f")).unwrap_err().code, "not_dir");
}

#[cfg(unix)]
#[test]
fn symlinks_show_the_target_kind_and_broken_ones_are_files() {
    let d = tempdir().unwrap();
    stdfs::create_dir(d.path().join("real")).unwrap();
    std::os::unix::fs::symlink(d.path().join("real"), d.path().join("to-dir")).unwrap();
    std::os::unix::fs::symlink(d.path().join("gone"), d.path().join("broken")).unwrap();
    let dir = entry_of(&d.path().join("to-dir")).unwrap();
    assert_eq!((dir.kind, dir.symlink, dir.broken), (Kind::Dir, true, false));
    let broken = entry_of(&d.path().join("broken")).unwrap();
    assert_eq!((broken.kind, broken.symlink, broken.broken), (Kind::File, true, true));
    // 切れたリンクがあっても、一覧は出る
    assert_eq!(list(d.path()).unwrap().len(), 3);
}

#[test]
fn mkdir_needs_a_parent_and_does_not_replace() {
    let d = tempdir().unwrap();
    assert_eq!(mkdir(&d.path().join("new")).unwrap().kind, Kind::Dir);
    assert_eq!(mkdir(&d.path().join("new")).unwrap_err().code, "exists");
    assert_eq!(mkdir(&d.path().join("no/child")).unwrap_err().code, "parent_missing");
    write(&d.path().join("f"), "x");
    assert_eq!(mkdir(&d.path().join("f/child")).unwrap_err().code, "not_dir");
}

#[test]
fn rename_moves_and_never_replaces_silently() {
    let d = tempdir().unwrap();
    let (a, b) = (d.path().join("a"), d.path().join("b"));
    write(&a, "A");
    write(&b, "B");
    assert_eq!(rename(&a, &b, false).unwrap_err().code, "exists");
    assert_eq!((read(&a), read(&b)), ("A".into(), "B".into()));
    // 上書きを明示したときだけ置き換える
    assert_eq!(rename(&a, &b, true).unwrap().name, "b");
    assert!(!a.exists());
    assert_eq!(read(&b), "A");
    assert_eq!(rename(&d.path().join("nope"), &d.path().join("x"), false).unwrap_err().code, "not_found");
    assert_eq!(rename(&b, &d.path().join("no/x"), false).unwrap_err().code, "parent_missing");
}

#[test]
fn overwrite_never_replaces_or_merges_folders() {
    let d = tempdir().unwrap();
    let (dir, other, file) = (d.path().join("dir"), d.path().join("other"), d.path().join("file"));
    stdfs::create_dir(&dir).unwrap();
    stdfs::create_dir(&other).unwrap();
    write(&other.join("keep"), "K");
    write(&file, "F");
    for (from, to) in [(&dir, &other), (&file, &other), (&dir, &file)] {
        assert_eq!(rename(from, to, true).unwrap_err().code, "exists");
        assert_eq!(copy(from, to, true).unwrap_err().code, "exists");
    }
    assert_eq!(read(&other.join("keep")), "K");
    assert_eq!(read(&file), "F");
    assert!(dir.is_dir());
    no_leftovers(d.path());
}

#[test]
fn a_folder_cannot_go_into_itself() {
    let d = tempdir().unwrap();
    let dir = d.path().join("dir");
    stdfs::create_dir_all(dir.join("inner")).unwrap();
    assert_eq!(rename(&dir, &dir.join("inner/dir"), false).unwrap_err().code, "into_self");
    assert_eq!(copy(&dir, &dir.join("copy"), false).unwrap_err().code, "into_self");
    assert_eq!(copy(&dir, &dir, true).unwrap_err().code, "same_path");
    assert!(dir.join("inner").is_dir());
    no_leftovers(&dir);
}

#[test]
fn copying_a_file_onto_itself_is_refused_and_keeps_the_body() {
    let d = tempdir().unwrap();
    let a = d.path().join("a");
    write(&a, "body");
    assert_eq!(copy(&a, &a, true).unwrap_err().code, "same_path");
    assert_eq!(rename(&a, &a, true).unwrap_err().code, "same_path");
    assert_eq!(read(&a), "body");
}

#[cfg(unix)]
#[test]
fn a_link_to_a_file_does_not_count_as_the_same_and_cannot_clobber_it() {
    let d = tempdir().unwrap();
    let (real, link) = (d.path().join("real"), d.path().join("link"));
    write(&real, "body");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    // リンクを本体の名前へ動かすと、本体が消えてしまう。上書きを明示しても通さない
    assert_eq!(rename(&link, &real, true).unwrap_err().code, "same_path");
    assert_eq!(read(&real), "body");
}

#[test]
fn copy_copies_trees_and_keeps_the_source() {
    let d = tempdir().unwrap();
    let src = d.path().join("src");
    stdfs::create_dir_all(src.join("deep/er")).unwrap();
    write(&src.join("top.txt"), "top");
    write(&src.join("deep/er/leaf.txt"), "leaf");
    let got = copy(&src, &d.path().join("dst"), false).unwrap();
    assert_eq!((got.name.as_str(), got.kind), ("dst", Kind::Dir));
    assert_eq!(read(&d.path().join("dst/top.txt")), "top");
    assert_eq!(read(&d.path().join("dst/deep/er/leaf.txt")), "leaf");
    assert_eq!(read(&src.join("deep/er/leaf.txt")), "leaf");
    no_leftovers(d.path());
}

#[test]
fn copy_keeps_the_modified_time_and_replaces_only_when_asked() {
    let d = tempdir().unwrap();
    let (a, b) = (d.path().join("a"), d.path().join("b"));
    write(&a, "new");
    write(&b, "old");
    let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
    stdfs::File::options().write(true).open(&a).unwrap().set_modified(old).unwrap();
    assert_eq!(copy(&a, &b, false).unwrap_err().code, "exists");
    assert_eq!(read(&b), "old");
    let got = copy(&a, &b, true).unwrap();
    assert_eq!(read(&b), "new");
    assert_eq!(got.modified, Some(1_000_000_000_000));
    no_leftovers(d.path());
}

#[cfg(unix)]
#[test]
fn copy_keeps_links_as_links_and_does_not_follow_them() {
    let d = tempdir().unwrap();
    let outside = d.path().join("outside");
    stdfs::create_dir(&outside).unwrap();
    write(&outside.join("big"), "do not copy me");
    let src = d.path().join("src");
    stdfs::create_dir(&src).unwrap();
    std::os::unix::fs::symlink(&outside, src.join("link")).unwrap();
    copy(&src, &d.path().join("dst"), false).unwrap();
    let copied = d.path().join("dst/link");
    assert!(stdfs::symlink_metadata(&copied).unwrap().file_type().is_symlink());
    assert_eq!(stdfs::read_link(&copied).unwrap(), outside);
}

#[cfg(unix)]
#[test]
fn a_failed_copy_leaves_nothing_at_the_destination() {
    use std::os::unix::fs::PermissionsExt;
    let d = tempdir().unwrap();
    let src = d.path().join("src");
    stdfs::create_dir(&src).unwrap();
    write(&src.join("ok"), "ok");
    write(&src.join("locked"), "secret");
    stdfs::set_permissions(src.join("locked"), stdfs::Permissions::from_mode(0o000)).unwrap();
    // root で動かすと権限で止まらない（そのときは、この確認は意味を持たない）
    if stdfs::read(src.join("locked")).is_ok() {
        return;
    }
    let dst = d.path().join("dst");
    assert_eq!(copy(&src, &dst, false).unwrap_err().code, "denied");
    assert!(!dst.exists());
    no_leftovers(d.path());
}

#[test]
fn size_counts_files_and_folders_below() {
    let d = tempdir().unwrap();
    let root = d.path().join("root");
    stdfs::create_dir_all(root.join("a/b")).unwrap();
    write(&root.join("one"), "12345");
    write(&root.join("a/b/two"), "123");
    assert_eq!(size(&root).unwrap(), Size { size: 8, files: 2, dirs: 2, partial: false });
    assert_eq!(size(&root.join("one")).unwrap(), Size { size: 5, files: 1, dirs: 0, partial: false });
    assert_eq!(size(&root.join("nope")).unwrap_err().code, "not_found");
    // 調べる項目に上限があると、そこで止めて partial にする
    let limited = size_within(&root, 1).unwrap();
    assert!(limited.partial);
    assert!(!size_within(&root, 100).unwrap().partial);
}

#[test]
fn trash_of_a_missing_path_is_not_found() {
    let d = tempdir().unwrap();
    assert_eq!(trash(&d.path().join("nope")).unwrap_err().code, "not_found");
}

// 完全に削除する（デスクトップ。Android は、保存領域の中だけで別の決まりなので、この試験は対象外）
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[test]
fn remove_deletes_files_and_folders_for_good_and_refuses_a_root() {
    let d = tempdir().unwrap();
    write(&d.path().join("f.txt"), "x");
    stdfs::create_dir_all(d.path().join("dir/sub")).unwrap();
    write(&d.path().join("dir/sub/in.txt"), "y");
    remove(&d.path().join("f.txt")).unwrap();
    remove(&d.path().join("dir")).unwrap();
    assert!(!d.path().join("f.txt").exists() && !d.path().join("dir").exists());
    assert_eq!(remove(&d.path().join("nope")).unwrap_err().code, "not_found");
    // 親が無いパス（ドライブ・根）は消さない
    assert_eq!(remove(Path::new(std::path::MAIN_SEPARATOR_STR)).unwrap_err().code, "invalid");
}

#[cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]
#[test]
fn remove_deletes_a_symlink_but_not_what_it_points_to() {
    let d = tempdir().unwrap();
    stdfs::create_dir(d.path().join("real")).unwrap();
    write(&d.path().join("real/keep.txt"), "k");
    std::os::unix::fs::symlink(d.path().join("real"), d.path().join("link")).unwrap();
    remove(&d.path().join("link")).unwrap();
    assert!(stdfs::symlink_metadata(d.path().join("link")).is_err());
    assert_eq!(read(&d.path().join("real/keep.txt")), "k");
}

#[test]
fn errors_serialize_as_code_and_message() {
    let v = serde_json::to_value(FsError::new("exists", "m")).unwrap();
    assert_eq!(v, serde_json::json!({ "code": "exists", "message": "m" }));
    let d = tempdir().unwrap();
    write(&d.path().join("f"), "x");
    let e = serde_json::to_value(entry_of(&d.path().join("f")).unwrap()).unwrap();
    assert_eq!(e["kind"], "file");
    assert!(e.get("modified").is_some() && e.get("readonly").is_some() && e.get("symlink").is_some());
    // 作成時刻は、持たない環境では null（キーはいつもある）
    assert!(e.get("created").is_some());
}

#[test]
fn write_file_creates_replaces_files_and_never_folders() {
    let d = tempdir().unwrap();
    let f = d.path().join("f.txt");
    assert_eq!(write_file(&f, b"one").unwrap().size, Some(3));
    assert_eq!(write_file(&f, b"second").unwrap().size, Some(6));
    assert_eq!(read(&f), "second");
    stdfs::create_dir(d.path().join("dir")).unwrap();
    assert_eq!(write_file(&d.path().join("dir"), b"x").unwrap_err().code, "is_dir");
    assert!(d.path().join("dir").is_dir());
    assert_eq!(write_file(&d.path().join("no/f"), b"x").unwrap_err().code, "parent_missing");
    no_leftovers(d.path());
}

// ---- 検索 ----

mod search_tests {
    use super::*;
    // この節の試験は、自前の探し方（上限・一度に渡す件数など、こちらの決まり）を見る。fd が入っている開発機でも同じ結果になるように
    use super::super::dirindex::Ignore;
    use super::super::search::{search_builtin as search, search_fd};
    use std::sync::atomic::AtomicBool;
    use std::time::Duration;

    fn mk(root: &Path, rel: &str, body: Option<&str>) {
        let p = root.join(rel);
        match body {
            Some(b) => {
                stdfs::create_dir_all(p.parent().unwrap()).unwrap();
                stdfs::write(&p, b).unwrap();
            }
            None => stdfs::create_dir_all(&p).unwrap(),
        }
    }

    fn run(root: &Path, text: &str, hidden: bool, limits: Limits) -> (Vec<String>, Outcome) {
        let cancel = AtomicBool::new(false);
        let mut got: Vec<String> = Vec::new();
        let out = search(root, text, hidden, &Ignore::default(), limits, &cancel, |b| got.extend(b.into_iter().map(|e| e.path))).unwrap();
        got.sort();
        (got, out)
    }

    fn rel(root: &Path, got: &[String]) -> Vec<String> {
        got.iter().map(|p| Path::new(p).strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/")).collect()
    }

    #[test]
    fn finds_by_name_substring_ignoring_case_in_subfolders() {
        let d = tempdir().unwrap();
        mk(d.path(), "a/Cat.png", Some("x"));
        mk(d.path(), "a/b/concat.txt", Some("x"));
        mk(d.path(), "a/b/dog.md", Some("x"));
        mk(d.path(), "CATALOG/readme", Some("x"));
        mk(d.path(), "写真/ネコ.jpg", Some("x"));
        let (got, out) = run(d.path(), " CAT ", false, Limits::default());
        assert_eq!(rel(d.path(), &got), ["CATALOG", "a/Cat.png", "a/b/concat.txt"]);
        assert_eq!(out, Outcome { partial: None });
        // 日本語・空の文字
        assert_eq!(rel(d.path(), &run(d.path(), "ネコ", false, Limits::default()).0), ["写真/ネコ.jpg"]);
        let (none, out) = run(d.path(), "  ", false, Limits::default());
        assert!(none.is_empty());
        assert_eq!(out.partial, None);
    }

    #[test]
    fn hits_are_the_same_shape_as_a_listing_entry() {
        let d = tempdir().unwrap();
        mk(d.path(), "x/hello.txt", Some("12345"));
        mk(d.path(), "x/hello-dir", None);
        let cancel = AtomicBool::new(false);
        let mut got = Vec::new();
        search(d.path(), "hello", false, &Ignore::default(), Limits::default(), &cancel, |b| got.extend(b)).unwrap();
        got.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!((got[0].kind, got[0].size), (Kind::Dir, None));
        assert_eq!((got[1].kind, got[1].size, got[1].hidden), (Kind::File, Some(5), false));
        assert!(Path::new(&got[1].path).is_absolute());
    }

    #[test]
    fn folder_filter_keeps_traversing_and_matches_relative_paths() {
        let d = tempdir().unwrap();
        mk(d.path(), "docs/notes", None);
        mk(d.path(), "docs/notes.txt", Some("x"));
        mk(d.path(), "other/notes", None);
        let limits = Limits { dirs_only: true, ..Limits::default() };
        assert_eq!(rel(d.path(), &run(d.path(), "docs/notes", false, limits).0), ["docs/notes"]);
        let cancel = AtomicBool::new(false);
        let mut got = Vec::new();
        search(d.path(), "notes", false, &Ignore::default(), limits, &cancel, |batch| got.extend(batch.into_iter().map(|e| e.path))).unwrap();
        let mut paths = rel(d.path(), &got);
        paths.sort();
        assert_eq!(paths, ["docs/notes", "other/notes"]);
    }

    #[test]
    fn hidden_items_are_skipped_and_not_entered_unless_asked() {
        let d = tempdir().unwrap();
        mk(d.path(), ".git/needle-in-git", Some("x"));
        mk(d.path(), "src/.needle", Some("x"));
        mk(d.path(), "src/needle.rs", Some("x"));
        assert_eq!(rel(d.path(), &run(d.path(), "needle", false, Limits::default()).0), ["src/needle.rs"]);
        assert_eq!(rel(d.path(), &run(d.path(), "needle", true, Limits::default()).0), [".git/needle-in-git", "src/.needle", "src/needle.rs"]);
    }

    #[test]
    fn limits_stop_the_search_and_say_why() {
        let d = tempdir().unwrap();
        for i in 0..30 {
            mk(d.path(), &format!("d{}/hit{i}.txt", i % 3), Some("x"));
        }
        // 件数
        let (got, out) = run(d.path(), "hit", false, Limits { max_hits: 7, ..Limits::default() });
        assert_eq!((got.len(), out.partial), (7, Some(Partial::Hits)));
        // 調べる数
        let (_, out) = run(d.path(), "hit", false, Limits { max_scanned: 10, ..Limits::default() });
        assert_eq!(out.partial, Some(Partial::Scan));
        // 深さ（根の直下までしか下りない）
        mk(d.path(), "deep/er/est/hit-deep.txt", Some("x"));
        let (got, out) = run(d.path(), "hit-deep", false, Limits { max_depth: 1, ..Limits::default() });
        assert!(got.is_empty());
        assert_eq!(out.partial, Some(Partial::Depth));
        let (got, out) = run(d.path(), "hit-deep", false, Limits { max_depth: 3, ..Limits::default() });
        assert_eq!((got.len(), out.partial), (1, None));
        // 時間
        let (_, out) = run(d.path(), "hit", false, Limits { max_time: Duration::ZERO, ..Limits::default() });
        assert_eq!(out.partial, Some(Partial::Time));
    }

    #[test]
    fn cancelling_stops_with_aborted_even_in_the_middle() {
        let d = tempdir().unwrap();
        for i in 0..200 {
            mk(d.path(), &format!("f{i:03}.txt"), Some("x"));
        }
        // 始める前から中止
        let cancel = AtomicBool::new(true);
        assert_eq!(search(d.path(), "f", false, &Ignore::default(), Limits::default(), &cancel, |_| {}).unwrap_err().code, "aborted");
        // 途中（1 回目の結果を受け取ったところ）で中止: 続きは探さない
        let cancel = AtomicBool::new(false);
        let mut delivered = 0;
        let e = search(d.path(), "f", false, &Ignore::default(), Limits::default(), &cancel, |b| {
            delivered += b.len();
            cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        })
        .unwrap_err();
        assert_eq!(e.code, "aborted");
        assert_eq!(delivered, 50);
    }

    #[test]
    fn a_missing_root_or_a_file_as_root_fails() {
        let d = tempdir().unwrap();
        let cancel = AtomicBool::new(false);
        let e = search(&d.path().join("nope"), "x", false, &Ignore::default(), Limits::default(), &cancel, |_| {}).unwrap_err();
        assert_eq!(e.code, "not_found");
        // ファイルを根にすると読めない
        mk(d.path(), "file.txt", Some("x"));
        assert!(search(&d.path().join("file.txt"), "x", false, &Ignore::default(), Limits::default(), &cancel, |_| {}).is_err());
    }

    #[test]
    fn hits_are_delivered_in_batches_and_the_last_partial_batch_is_not_lost() {
        let d = tempdir().unwrap();
        for i in 0..120 {
            mk(d.path(), &format!("m{i:03}.txt"), Some("x"));
        }
        let cancel = AtomicBool::new(false);
        let mut sizes = Vec::new();
        search(d.path(), "m", false, &Ignore::default(), Limits::default(), &cancel, |b| sizes.push(b.len())).unwrap();
        assert_eq!(sizes.iter().sum::<usize>(), 120);
        assert_eq!(sizes, [50, 50, 20]);
    }

    /// fd が入っているときだけ確認する（無ければ、何もしない）: fd の結果は、自前と同じ項目になる（並びは違うので、そろえて比べる）
    #[test]
    fn fd_gives_the_same_items_as_the_builtin_when_installed() {
        let d = tempdir().unwrap();
        mk(d.path(), "a/Cat.png", Some("x"));
        mk(d.path(), "a/b/concat.txt", Some("x"));
        mk(d.path(), "a/b/dog.md", Some("x"));
        mk(d.path(), "CATALOG/readme", Some("x"));
        mk(d.path(), ".git/cat-in-git", Some("x"));
        // .gitignore に書いてあっても、出す（fd の既定の無視を使わない）
        mk(d.path(), ".gitignore", Some("ignored-cat.txt\n"));
        mk(d.path(), "ignored-cat.txt", Some("x"));
        for hidden in [false, true] {
            let cancel = AtomicBool::new(false);
            let mut via_fd: Vec<String> = Vec::new();
            let Some(out) = search_fd(d.path(), " CAT ", hidden, &Ignore::default(), Limits::default(), &cancel, &mut |b| via_fd.extend(b.into_iter().map(|e| e.path))) else {
                return; // fd が無い
            };
            assert_eq!(out.unwrap().partial, None);
            via_fd.sort();
            let (builtin, _) = run(d.path(), " CAT ", hidden, Limits::default());
            assert_eq!(rel(d.path(), &via_fd), rel(d.path(), &builtin), "hidden = {hidden}");
        }
        // 件数の上限で止めると、その理由を返す
        let cancel = AtomicBool::new(false);
        let mut n = 0;
        let out = search_fd(d.path(), "cat", true, &Ignore::default(), Limits { max_hits: 2, ..Limits::default() }, &cancel, &mut |b| n += b.len()).unwrap().unwrap();
        assert_eq!((n, out.partial), (2, Some(Partial::Hits)));
        // 中止
        let cancel = AtomicBool::new(true);
        assert_eq!(search_fd(d.path(), "cat", true, &Ignore::default(), Limits::default(), &cancel, &mut |_| {}).unwrap().unwrap_err().code, "aborted");
    }

    #[test]
    fn fd_and_builtin_follow_dirindex_ignore() {
        let d = tempdir().unwrap();
        mk(d.path(), "node_modules/cat.txt", Some("x"));
        mk(d.path(), ".git/cat.txt", Some("x"));
        mk(d.path(), "skip/cat.txt", Some("x"));
        mk(d.path(), "src/skip/cat.txt", Some("x"));
        mk(d.path(), "src/cat.txt", Some("x"));
        let skip_path = d.path().join("skip").to_string_lossy().into_owned();
        let ignore = Ignore::new(&[".*".into(), "node_modules".into(), skip_path]);
        let cancel = AtomicBool::new(false);
        let mut builtin: Vec<String> = Vec::new();
        search(d.path(), "cat", true, &ignore, Limits::default(), &cancel, |b| builtin.extend(b.into_iter().map(|e| e.path))).unwrap();
        builtin.sort();
        assert_eq!(rel(d.path(), &builtin), ["src/cat.txt", "src/skip/cat.txt"]);
        if let Some(res) = search_fd(d.path(), "cat", true, &ignore, Limits::default(), &cancel, &mut |_| {}) {
            res.unwrap();
            let mut fd_hits: Vec<String> = Vec::new();
            search_fd(d.path(), "cat", true, &ignore, Limits::default(), &cancel, &mut |b| fd_hits.extend(b.into_iter().map(|e| e.path))).unwrap().unwrap();
            fd_hits.sort();
            assert_eq!(rel(d.path(), &fd_hits), ["src/cat.txt", "src/skip/cat.txt"]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_folder_is_listed_when_it_matches_but_never_entered() {
        let d = tempdir().unwrap();
        mk(d.path(), "real/inner-needle.txt", Some("x"));
        std::os::unix::fs::symlink(d.path().join("real"), d.path().join("link-needle")).unwrap();
        // 輪になるリンク
        std::os::unix::fs::symlink(d.path(), d.path().join("real/loop")).unwrap();
        let (got, out) = run(d.path(), "needle", false, Limits::default());
        assert_eq!(rel(d.path(), &got), ["link-needle", "real/inner-needle.txt"]);
        assert_eq!(out.partial, None);
    }
}

// ---- 依存（外部のコマンド）の有無 ----

mod deps_tests {
    use super::*;

    #[test]
    fn which_returns_the_first_candidate_that_runs_with_its_version() {
        // cargo は、このテストを走らせている環境に必ずある
        let found = which(&["no-such-command-xyz".to_string(), "cargo".to_string()]).expect("cargo");
        assert_eq!(found.command, "cargo");
        assert!(found.version.to_lowercase().contains("cargo"), "{}", found.version);
    }

    #[test]
    fn which_is_none_when_nothing_runs_and_refuses_odd_names() {
        assert_eq!(which(&["no-such-command-xyz".to_string()]), None);
        assert_eq!(which(&[]), None);
        // パス・空白・引数を含む名前は、起動しない
        assert_eq!(which(&["/bin/echo".to_string(), "cargo --list".to_string(), "".to_string(), "a;b".to_string()]), None);
    }
}

#[test]
fn normalize_trash_key_strips_verbatim_prefixes_and_matches_case() {
    use super::ops::normalize_trash_key;
    assert_eq!(
        normalize_trash_key(Path::new(r"\\?\C:\Users\Me\Downloads\a.txt"), true),
        r"c:\users\me\downloads\a.txt"
    );
    assert_eq!(
        normalize_trash_key(Path::new(r"C:\Users\Me\Downloads\a.txt"), true),
        r"c:\users\me\downloads\a.txt"
    );
    assert_eq!(
        normalize_trash_key(Path::new(r"\\?\UNC\nas\share\a.txt"), true),
        r"\\nas\share\a.txt"
    );
    assert_eq!(
        normalize_trash_key(Path::new("/home/me/Downloads/dir/"), false),
        "/home/me/Downloads/dir"
    );
}

#[test]
fn copy_move_remove_many_run_batch_and_preserve_per_item_errors() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path();
    std::fs::write(root.join("a.txt"), b"alpha").unwrap();
    std::fs::write(root.join("b.txt"), b"beta").unwrap();
    let dst = root.join("dst");
    std::fs::create_dir(&dst).unwrap();

    let copied = super::ops::copy_many(&[
        (root.join("a.txt"), dst.join("a.txt"), false),
        (root.join("missing.txt"), dst.join("missing.txt"), false),
        (root.join("b.txt"), dst.join("b.txt"), false),
    ], &AtomicBool::new(false));
    assert_eq!(copied.len(), 3);
    assert!(copied[0].entry.is_some());
    assert!(copied[1].error.is_some());
    assert_eq!(copied[1].code, Some("not_found"));
    assert!(copied[2].entry.is_some());
    assert_eq!(std::fs::read(dst.join("a.txt")).unwrap(), b"alpha");
    assert_eq!(std::fs::read(dst.join("b.txt")).unwrap(), b"beta");

    let mv = root.join("mv");
    std::fs::create_dir(&mv).unwrap();
    let moved = super::ops::move_many(&[
        (dst.join("a.txt"), mv.join("a.txt"), false),
        (dst.join("b.txt"), mv.join("b.txt"), false),
    ], &AtomicBool::new(false));
    assert!(moved.iter().all(|r| r.entry.is_some()));
    assert!(!dst.join("a.txt").exists());
    assert!(mv.join("a.txt").exists());

    let removed = super::ops::remove_many(&[mv.join("a.txt"), mv.join("none.txt"), mv.join("b.txt")]);
    assert_eq!(removed.len(), 3);
    assert!(removed[0].error.is_none());
    assert!(removed[1].error.is_some());
    assert!(removed[2].error.is_none());
    assert!(!mv.join("a.txt").exists());
    assert!(!mv.join("b.txt").exists());
}

#[test]
fn a_cancelled_batch_touches_nothing_and_reports_aborted() {
    let d = tempdir().unwrap();
    let root = d.path();
    write(&root.join("a.txt"), "a");
    write(&root.join("b.txt"), "b");
    let pairs = [(root.join("a.txt"), root.join("a2.txt"), false), (root.join("b.txt"), root.join("b2.txt"), false)];
    let cancelled = AtomicBool::new(true);
    for r in super::ops::move_many(&pairs, &cancelled).into_iter().chain(super::ops::copy_many(&pairs, &cancelled)) {
        assert_eq!(r.code, Some("aborted"));
    }
    assert_eq!((read(&root.join("a.txt")), read(&root.join("b.txt"))), ("a".into(), "b".into()));
    assert!(!root.join("a2.txt").exists() && !root.join("b2.txt").exists());
    no_leftovers(root);
}

// The way a move to another device works, tried inside one folder.
#[cfg(unix)]
#[test]
fn a_link_parent_never_authorizes_recursive_removal_or_a_copy_move() {
    let d = tempdir().unwrap();
    let real = d.path().join("real");
    let alias = d.path().join("alias");
    stdfs::create_dir_all(real.join("dir")).unwrap();
    write(&real.join("dir/data"), "keep");
    std::os::unix::fs::symlink(&real, &alias).unwrap();
    assert!(remove(&alias.join("dir")).is_err());
    assert!(super::ops::move_by_copy(&real.join("dir/data"), &alias.join("dir/data"), true, &AtomicBool::new(false)).is_err());
    assert_eq!(read(&real.join("dir/data")), "keep");
}

#[cfg(target_os = "linux")]
#[test]
fn unsupported_noreplace_falls_back_without_replacing_an_existing_item() {
    use rustix::io::Errno;
    let d = tempdir().unwrap();
    let (a, b) = (d.path().join("a"), d.path().join("b"));
    for code in [Errno::INVAL, Errno::NOSYS, Errno::OPNOTSUPP] {
        write(&a, "a");
        write(&b, "b");
        assert!(super::ops::rename_fallback(&a, &b, code).is_err());
        assert_eq!(read(&b), "b");
        stdfs::remove_file(&b).unwrap();
        assert!(super::ops::rename_fallback(&a, &b, Errno::ACCESS).is_err());
        super::ops::rename_fallback(&a, &b, code).unwrap();
        assert_eq!(read(&b), "a");
    }
}

#[cfg(windows)]
#[test]
fn rename_changes_only_the_case_without_replace() {
    let d = tempdir().unwrap();
    let (a, b) = (d.path().join("case.txt"), d.path().join("CASE.txt"));
    write(&a, "data");
    rename(&a, &b, false).unwrap();
    assert_eq!(stdfs::read_dir(d.path()).unwrap().next().unwrap().unwrap().file_name(), "CASE.txt");
    assert_eq!(read(&b), "data");
}

#[cfg(windows)]
#[test]
fn remove_empty_removes_readonly_empty_dir_and_keeps_non_empty_readonly() {
    let d = tempdir().unwrap();
    let dir = d.path().join("ro-dir");
    stdfs::create_dir(&dir).unwrap();
    let child = dir.join("child.txt");
    write(&child, "keep");
    let mut ro = stdfs::symlink_metadata(&dir).unwrap().permissions();
    ro.set_readonly(true);
    stdfs::set_permissions(&dir, ro).unwrap();
    assert_eq!(super::ops::remove_empty(&dir, true).unwrap_err().code, "not_empty");
    assert!(stdfs::symlink_metadata(&dir).unwrap().permissions().readonly());
    assert_eq!(read(&child), "keep");
    stdfs::remove_file(&child).unwrap();
    super::ops::remove_empty(&dir, true).unwrap();
    assert!(!dir.exists());
}

#[test]
fn remove_empty_never_deletes_a_non_empty_dir_or_wrong_kind() {
    let d = tempdir().unwrap();
    let dir = d.path().join("dir");
    stdfs::create_dir(&dir).unwrap();
    let file = dir.join("child.txt");
    write(&file, "keep");
    assert_eq!(super::ops::remove_empty(&dir, true).unwrap_err().code, "not_empty");
    assert_eq!(read(&file), "keep");
    assert_eq!(super::ops::remove_empty(&dir, false).unwrap_err().code, "is_dir");
    assert_eq!(super::ops::remove_empty(&file, true).unwrap_err().code, "not_dir");
    super::ops::remove_empty(&file, false).unwrap();
    assert!(!file.exists());
    super::ops::remove_empty(&dir, true).unwrap();
    assert!(!dir.exists());
}

#[test]
fn publication_refuses_a_late_collision_without_a_precheck() {
    let d = tempdir().unwrap();
    let (a, b) = (d.path().join("a"), d.path().join("b"));
    write(&a, "mine");
    write(&b, "late");
    assert!(super::ops::publish(&a, &b, false).is_err());
    assert_eq!(read(&a), "mine");
    assert_eq!(read(&b), "late");
}

#[cfg(windows)]
#[test]
fn moving_across_drives_preserves_named_streams() {
    let d = tempdir().unwrap();
    let from = d.path().join("from");
    let ads = d.path().join("from:extra");
    write(&from, "data");
    write(&ads, "extra");
    assert!(super::ops::move_streams(&from).is_err());
    super::ops::move_by_copy(&from, &d.path().join("to"), false, &AtomicBool::new(false)).unwrap();
    assert_eq!(read(&d.path().join("to:extra")), "extra");
    assert_eq!(read(&d.path().join("to")), "data");
    assert!(!from.exists());
}

#[cfg(windows)]
#[test]
fn zone_identifier_does_not_prevent_moving() {
    let d = tempdir().unwrap();
    let from = d.path().join("from");
    write(&from, "data");
    write(&d.path().join("from:Zone.Identifier"), "zone");
    assert_eq!(super::ops::move_streams(&from).unwrap().unwrap(), b"zone");
    super::ops::move_by_copy(&from, &d.path().join("to"), false, &AtomicBool::new(false)).unwrap();
    assert_eq!(read(&d.path().join("to:Zone.Identifier")), "zone");
    assert!(!from.exists());
}

#[test]
fn cross_device_overwrite_publishes_only_after_verification() {
    let d = tempdir().unwrap();
    let (from, to) = (d.path().join("from"), d.path().join("to"));
    write(&from, "new");
    write(&to, "old");
    assert!(super::ops::move_by_copy(&from, &to, true, &AtomicBool::new(true)).is_err());
    assert_eq!(read(&to), "old");
    super::ops::move_by_copy(&from, &to, true, &AtomicBool::new(false)).unwrap();
    assert_eq!(read(&to), "new");
    assert!(!from.exists());
}

#[test]
fn move_by_copy_removes_the_source_only_after_a_complete_copy() {
    let d = tempdir().unwrap();
    let (from, to) = (d.path().join("from"), d.path().join("to"));
    stdfs::create_dir_all(from.join("sub/empty")).unwrap();
    write(&from.join("sub/x.txt"), "x");
    super::ops::move_by_copy(&from, &to, false, &AtomicBool::new(false)).unwrap();
    assert!(!from.exists());
    assert_eq!(read(&to.join("sub/x.txt")), "x");
    assert!(to.join("sub/empty").is_dir());
    no_leftovers(d.path());
}

#[test]
fn a_cancelled_or_blocked_move_by_copy_keeps_the_source_and_leaves_nothing_new() {
    let d = tempdir().unwrap();
    let (from, to) = (d.path().join("from"), d.path().join("to"));
    stdfs::create_dir(&from).unwrap();
    write(&from.join("x.txt"), "x");
    assert_eq!(super::ops::move_by_copy(&from, &to, false, &AtomicBool::new(true)).unwrap_err().code, "aborted");
    assert!(!to.exists());
    // The name was taken while copying
    write(&to, "theirs");
    assert_eq!(super::ops::move_by_copy(&from, &to, false, &AtomicBool::new(false)).unwrap_err().code, "exists");
    assert_eq!(read(&to), "theirs");
    assert_eq!(read(&from.join("x.txt")), "x");
    no_leftovers(d.path());
}

#[cfg(unix)]
#[test]
fn a_copy_that_fails_halfway_leaves_nothing_at_the_destination() {
    let d = tempdir().unwrap();
    let from = d.path().join("from");
    stdfs::create_dir(&from).unwrap();
    write(&from.join("a.txt"), "a");
    // A socket cannot be copied
    let _socket = std::os::unix::net::UnixListener::bind(from.join("s")).unwrap();
    assert_eq!(copy(&from, &d.path().join("to"), false).unwrap_err().code, "unsupported");
    assert!(!d.path().join("to").exists());
    no_leftovers(d.path());
}

#[test]
fn new_files_never_replace_existing_ones() {
    let d = tempdir().unwrap();
    let f = d.path().join("a.txt");
    assert_eq!(write_new_file(&f, b"one").unwrap().size, Some(3));
    assert_eq!(write_new_file(&f, b"two").unwrap_err().code, "exists");
    let tmp = write_temp_for(&f).unwrap();
    write(&tmp, "three");
    assert_eq!(commit_new(&tmp, &f).unwrap_err().code, "exists");
    assert_eq!(read(&f), "one");
    no_leftovers(d.path());
}

#[test]
fn restore_collision_message_includes_item_name_and_reason() {
    assert_eq!(
        super::ops::restore_collision_message(Path::new("/home/me/Downloads/report.pdf")),
        "「report.pdf」は元の場所に同じ名前があるため、戻せません"
    );
    assert_eq!(
        super::ops::restore_collision_message(Path::new("/")),
        "「/」は元の場所に同じ名前があるため、戻せません"
    );
}
