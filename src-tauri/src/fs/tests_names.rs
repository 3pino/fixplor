//! UTF-8 でない名前（Shift_JIS・EUC-JP・任意のバイト列）の試験。一覧で返した文字列だけを使って操作し、
//! **指した 1 件だけが変わり、ほかは 1 バイトも変わらない**ことを、ディスクのバイト列で確かめる。

use super::*;
use std::collections::{BTreeMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs as stdfs;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use tempfile::tempdir;

/// 「テスト」
const SJIS: &[u8] = b"\x83e\x83X\x83g";
const EUC: &[u8] = b"\xa5\xc6\xa5\xb9\xa5\xc8";
const BAD: &[u8] = b"\xff\xfe";

fn os(bytes: &[u8]) -> OsString {
    OsString::from_vec(bytes.to_vec())
}

/// 深いフォルダの中のファイル。見た目が同じになる組（`a\x80`・`a\x81`・本物の U+FFFD）と、
/// 運ぶときの文字列をそのまま名前にしたファイルを含む
fn file_names() -> Vec<Vec<u8>> {
    let mut out: Vec<Vec<u8>> = vec![
        [SJIS, b".txt"].concat(),
        [EUC, b".txt"].concat(),
        "テスト.txt".into(),
        b"a\x80.txt".to_vec(),
        b"a\x81.txt".to_vec(),
        "a\u{FFFD}.txt".into(),
        // Shift_JIS の「表」は、2 バイト目が `\`
        b"\x95\x5c.txt".to_vec(),
        "表.txt".into(),
    ];
    out.push(name::from_bytes(b"a\x80.txt").into_bytes());
    out
}

/// `root/テスト(SJIS)/テスト(EUC)/\xff\xfe/` に、上のファイル（中身は自分の名前）。返すのは深いフォルダ
fn fixture(root: &Path) -> PathBuf {
    let deep = root.join(os(SJIS)).join(os(EUC)).join(os(BAD));
    stdfs::create_dir_all(&deep).unwrap();
    for n in file_names() {
        stdfs::write(deep.join(os(&n)), &n).unwrap();
    }
    deep
}

type Tree = BTreeMap<Vec<u8>, Option<Vec<u8>>>;

/// `root` の下の、すべての名前（バイト列）と中身
fn tree(root: &Path) -> Tree {
    fn walk(root: &Path, dir: &Path, out: &mut Tree) {
        for item in stdfs::read_dir(dir).unwrap() {
            let path = item.unwrap().path();
            let rel = path.strip_prefix(root).unwrap().as_os_str().as_bytes().to_vec();
            let meta = stdfs::symlink_metadata(&path).unwrap();
            if meta.is_dir() {
                out.insert(rel, None);
                walk(root, &path, out);
            } else if meta.is_symlink() {
                out.insert(rel, Some(stdfs::read_link(&path).unwrap().into_os_string().into_vec()));
            } else {
                out.insert(rel, Some(stdfs::read(&path).unwrap()));
            }
        }
    }
    let mut out = Tree::new();
    walk(root, root, &mut out);
    out
}

fn key(root: &Path, path: &Path) -> Vec<u8> {
    path.strip_prefix(root).unwrap().as_os_str().as_bytes().to_vec()
}

/// 一覧の項目（深いフォルダも、一覧で返した文字列からたどる）
fn listed(root: &Path) -> Vec<Entry> {
    let mut dir = list(&abs(&name::wire(root)).unwrap()).unwrap().remove(0);
    while list(&abs(&dir.path).unwrap()).unwrap().iter().any(|e| e.kind == Kind::Dir) {
        dir = list(&abs(&dir.path).unwrap()).unwrap().remove(0);
    }
    list(&abs(&dir.path).unwrap()).unwrap()
}

fn never() -> AtomicBool {
    AtomicBool::new(false)
}

#[test]
fn every_item_is_listed_once_and_its_path_names_that_very_file() {
    let t = tempdir().unwrap();
    let deep = fixture(t.path());
    let entries = listed(t.path());
    assert_eq!(entries.len(), file_names().len());
    assert_eq!(entries.iter().map(|e| &e.path).collect::<HashSet<_>>().len(), entries.len(), "two items share a path");
    let mut seen = HashSet::new();
    for e in &entries {
        // As it travels to the screen and back
        let path: String = serde_json::from_str(&serde_json::to_string(&e.path).unwrap()).unwrap();
        let real = abs(&path).unwrap();
        assert_eq!(real.parent(), Some(deep.as_path()));
        let body = stdfs::read(&real).unwrap();
        assert_eq!(real.file_name().unwrap().as_bytes(), body, "{path}");
        assert!(seen.insert(body));
        assert_eq!(e.name, name::wire(real.file_name().unwrap()));
        let props = props(&real).unwrap();
        assert_eq!(props.path, path);
        assert_eq!(size(&real).unwrap().size, e.size.unwrap());
        sha256(&real, &never(), |_| {}).unwrap();
    }
    // UTF-8 の名前は、そのまま
    assert!(entries.iter().any(|e| e.name == "テスト.txt"));
    assert!(entries.iter().any(|e| e.name == "a\u{FFFD}.txt"));
}

#[test]
fn rename_changes_only_the_item_and_can_give_it_a_utf8_name() {
    let t = tempdir().unwrap();
    let deep = fixture(t.path());
    let before = tree(t.path());
    let dir = name::wire(&deep);
    for e in listed(t.path()) {
        let from = abs(&e.path).unwrap();
        let to = abs(&format!("{dir}/新しい名前.txt")).unwrap();
        rename(&from, &to, false).unwrap();
        let mut expected = before.clone();
        let body = expected.remove(&key(t.path(), &from)).unwrap();
        expected.insert(key(t.path(), &to), body);
        assert_eq!(tree(t.path()), expected, "{}", e.path);
        rename(&to, &from, false).unwrap();
        assert_eq!(tree(t.path()), before);
    }
}

#[test]
fn nothing_is_overwritten_by_a_name_that_reads_alike() {
    let t = tempdir().unwrap();
    fixture(t.path());
    let before = tree(t.path());
    let entries = listed(t.path());
    for from in &entries {
        for to in &entries {
            if from.path == to.path {
                continue;
            }
            let (from, to) = (abs(&from.path).unwrap(), abs(&to.path).unwrap());
            assert_eq!(rename(&from, &to, false).unwrap_err().code, "exists");
            assert_eq!(copy(&from, &to, false).unwrap_err().code, "exists");
        }
    }
    assert_eq!(tree(t.path()), before);
}

#[test]
fn copy_move_and_delete_change_only_the_item() {
    let t = tempdir().unwrap();
    fixture(t.path());
    let out = t.path().join("out");
    let moved = t.path().join("moved");
    stdfs::create_dir(&out).unwrap();
    stdfs::create_dir(&moved).unwrap();
    let deep = t.path().join(os(SJIS)).join(os(EUC)).join(os(BAD));
    let before = tree(t.path());
    for e in list(&abs(&name::wire(&deep)).unwrap()).unwrap() {
        let from = abs(&e.path).unwrap();
        let copy_to = abs(&format!("{}/{}", name::wire(&out), e.name)).unwrap();
        let move_to = abs(&format!("{}/{}", name::wire(&moved), e.name)).unwrap();
        assert_eq!(copy_to.file_name(), from.file_name(), "the copy keeps the bytes of the name");
        let body = before[&key(t.path(), &from)].clone();

        let results = copy_many(&[(from.clone(), copy_to.clone(), false)], &never());
        assert_eq!(results[0].error, None);
        let mut expected = before.clone();
        expected.insert(key(t.path(), &copy_to), body.clone());
        assert_eq!(tree(t.path()), expected, "{}", e.path);

        assert_eq!(move_many(&[(copy_to.clone(), move_to.clone(), false)], &never())[0].error, None);
        expected.remove(&key(t.path(), &copy_to));
        expected.insert(key(t.path(), &move_to), body);
        assert_eq!(tree(t.path()), expected);

        assert_eq!(remove_many(std::slice::from_ref(&move_to))[0].error, None);
        assert_eq!(tree(t.path()), before);

        remove(&from).unwrap();
        let mut expected = before.clone();
        let body = expected.remove(&key(t.path(), &from)).unwrap().unwrap();
        assert_eq!(tree(t.path()), expected);
        stdfs::write(&from, body).unwrap();
    }
}

#[test]
fn folders_that_are_not_utf8_are_copied_moved_renamed_and_deleted_whole() {
    let t = tempdir().unwrap();
    fixture(t.path());
    let before = tree(t.path());
    let top = list(&abs(&name::wire(t.path())).unwrap()).unwrap().remove(0);
    let top = abs(&top.path).unwrap();
    let root = name::wire(t.path());
    let inside = |dir: &Path| tree(dir);
    let content = inside(&top);

    let copied = abs(&format!("{root}/copied")).unwrap();
    copy(&top, &copied, false).unwrap();
    assert_eq!(inside(&copied), content);

    let renamed = abs(&format!("{root}/renamed")).unwrap();
    rename(&top, &renamed, false).unwrap();
    assert_eq!(inside(&renamed), content);
    rename(&renamed, &top, false).unwrap();

    remove(&copied).unwrap();
    assert_eq!(tree(t.path()), before);
}

#[test]
fn the_app_trash_restores_the_bytes_of_the_name() {
    let t = tempdir().unwrap();
    fixture(t.path());
    let before = tree(t.path());
    let entries = listed(t.path());
    let trashed: Vec<_> = entries.iter().enumerate().map(|(i, e)| super::trash::trash_into(&abs(&e.path).unwrap(), t.path(), 1, i as u64).unwrap()).collect();
    // The list is read back from JSON
    let saved = super::trash::trash_list(t.path()).unwrap();
    assert_eq!(saved.len(), entries.len());
    for (e, item) in entries.iter().zip(&trashed) {
        assert_eq!(item.original_path, e.path);
    }
    // Restoring one of two names that read alike brings back that one
    let a81 = entries.iter().position(|e| abs(&e.path).unwrap().file_name().unwrap().as_bytes() == b"a\x81.txt").unwrap();
    assert_eq!(super::trash::trash_restore(t.path(), &trashed[a81].id).unwrap(), entries[a81].path);
    assert!(abs(&entries[a81].path).unwrap().exists());
    for (i, item) in trashed.iter().enumerate() {
        if i != a81 {
            assert!(!abs(&entries[i].path).unwrap().exists());
            super::trash::trash_restore(t.path(), &item.id).unwrap();
        }
    }
    let mut after = tree(t.path());
    after.retain(|k, _| !k.starts_with(super::trash::TRASH_DIR.as_bytes()));
    assert_eq!(after, before);
}

/// The trash of the OS, in a child process whose home trash is a temporary folder: the tests never touch the trash of
/// the person who runs them
#[test]
fn the_os_trash_restores_the_bytes_of_the_name() {
    const CHILD: &str = "FIXPLOR_NAMES_TRASH_CHILD";
    let Some(dir) = std::env::var_os(CHILD) else {
        let t = tempdir().unwrap();
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "fs::tests_names::the_os_trash_restores_the_bytes_of_the_name", "--nocapture"])
            .env(CHILD, t.path())
            .env("XDG_DATA_HOME", t.path().join("data"))
            .output()
            .unwrap();
        let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(out.status.success() && text.contains("1 passed"), "{text}");
        return;
    };
    let files = PathBuf::from(dir).join("files");
    fixture(&files);
    let before = tree(&files);
    let entries = listed(&files);
    let paths: Vec<PathBuf> = entries.iter().map(|e| abs(&e.path).unwrap()).collect();
    let ids: Vec<String> = trash_many(&paths).unwrap().into_iter().map(|id| id.expect("the trash item is found")).collect();
    assert_eq!(ids.iter().collect::<HashSet<_>>().len(), paths.len());
    for p in &paths {
        assert!(!p.exists());
    }
    // One of two names that read alike: only that one comes back
    let a81 = paths.iter().position(|p| p.file_name().unwrap().as_bytes() == b"a\x81.txt").unwrap();
    assert_eq!(os_trash_restore(&ids[a81]).unwrap(), entries[a81].path);
    assert_eq!(paths.iter().filter(|p| p.exists()).collect::<Vec<_>>(), vec![&paths[a81]]);
    let rest: Vec<String> = ids.iter().enumerate().filter(|(i, _)| *i != a81).map(|(_, id)| id.clone()).collect();
    for result in os_trash_restore_many(&rest).unwrap() {
        assert_eq!(result.error, None);
        assert!(abs(&result.path.unwrap()).unwrap().exists());
    }
    assert_eq!(tree(&files), before);
}

#[test]
fn search_finds_names_by_their_japanese_reading() {
    let t = tempdir().unwrap();
    let deep = fixture(t.path());
    let top = t.path().join(os(SJIS));
    let expected: HashSet<PathBuf> = [top.clone(), top.join(os(EUC)), deep.join(os(&[SJIS, b".txt"].concat())), deep.join(os(&[EUC, b".txt"].concat())), deep.join("テスト.txt")].into_iter().collect();
    let ignore = dirindex::Ignore::new(&dirindex::default_ignore());
    let check = |found: Vec<Entry>, how: &str| {
        let found: HashSet<PathBuf> = found.iter().map(|e| abs(&e.path).unwrap()).collect();
        assert_eq!(found, expected, "{how}");
    };
    let mut hits = Vec::new();
    search(t.path(), "テスト", false, &ignore, Limits::default(), &never(), |batch| hits.extend(batch)).unwrap();
    check(hits, "search");
    let mut hits = Vec::new();
    super::search::search_builtin(t.path(), "テスト", false, &ignore, Limits::default(), &never(), |batch| hits.extend(batch)).unwrap();
    check(hits, "built in");
}

#[test]
fn content_search_returns_the_real_paths() {
    let t = tempdir().unwrap();
    let deep = fixture(t.path());
    let target = deep.join(os(&[SJIS, b".txt"].concat()));
    stdfs::write(&target, "needle\n").unwrap();
    let ignore = dirindex::Ignore::new(&dirindex::default_ignore());
    let options = grep::GrepOptions { show_hidden: false, case_sensitive: false, use_ignore: false };
    let mut hits = Vec::new();
    grep::grep(t.path(), "needle", options, &ignore, Limits::default(), &never(), |batch| hits.extend(batch)).unwrap();
    assert_eq!(hits.iter().map(|h| abs(&h.entry.path).unwrap()).collect::<Vec<_>>(), vec![target]);
}

#[test]
fn shortcuts_point_at_the_bytes_of_the_name() {
    let t = tempdir().unwrap();
    fixture(t.path());
    let entry = listed(t.path()).into_iter().find(|e| abs(&e.path).unwrap().file_name().unwrap().as_bytes() == b"a\x80.txt").unwrap();
    let target = abs(&entry.path).unwrap();
    let made = create_shortcut(&target).unwrap();
    assert_eq!(stdfs::read_link(&made).unwrap(), target);
    assert_eq!(stdfs::read(&made).unwrap(), b"a\x80.txt");
}

#[test]
fn an_archive_named_in_another_encoding_is_extracted_into_a_utf8_folder() {
    let t = tempdir().unwrap();
    stdfs::write(t.path().join("one.txt"), "1").unwrap();
    stdfs::write(t.path().join("two.txt"), "2").unwrap();
    let zip = t.path().join("o.zip");
    archive::compress(&[t.path().join("one.txt"), t.path().join("two.txt")], &zip, archive::ArchiveFormat::Zip, &never(), |_| {}).unwrap();
    let named = t.path().join(os(&[SJIS, b".zip"].concat()));
    stdfs::rename(&zip, &named).unwrap();
    let made = archive::extract(&abs(&name::wire(&named)).unwrap(), None, &never(), |_| {}).unwrap();
    let made = abs(&made.path).unwrap();
    assert_eq!(made, t.path().join("テスト"));
    assert_eq!(stdfs::read(made.join("two.txt")).unwrap(), b"2");

    // A byte that cannot be read either is written as U+FFFD, as on the screen
    let odd = t.path().join(os(b"a\x80"));
    stdfs::write(&odd, "x").unwrap();
    for (file, format) in [("p.zip", archive::ArchiveFormat::Zip), ("p.7z", archive::ArchiveFormat::SevenZ)] {
        let dest = t.path().join(file);
        archive::compress(std::slice::from_ref(&odd), &dest, format, &never(), |_| {}).unwrap();
        let out = t.path().join(format!("out-{file}"));
        stdfs::create_dir(&out).unwrap();
        let made = abs(&archive::extract(&dest, Some(&out), &never(), |_| {}).unwrap().path).unwrap();
        assert_eq!(stdfs::read(made.join("a\u{FFFD}")).unwrap(), b"x");
    }
}

#[test]
fn other_apps_and_the_startup_folder_get_the_bytes_of_the_name() {
    let t = tempdir().unwrap();
    let deep = fixture(t.path());
    let uri = crate::clipboard::file_uri(abs(&name::wire(deep.join(os(b"a\x80.txt")))).unwrap());
    assert!(uri.ends_with("/%83e%83X%83g/%A5%C6%A5%B9%A5%C8/%FF%FE/a%80.txt"), "{uri}");
    assert_eq!(launch_dir([deep.as_os_str()]), Some(deep.clone()));
    assert_eq!(launch_dir([OsStr::from_bytes(crate::clipboard::file_uri(&deep).as_bytes())]), Some(deep));
}
