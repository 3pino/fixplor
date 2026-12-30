//! The OS trash, with trash folders that the tests make themselves: the trash of the person who runs them is never
//! listed or changed. (Moving into the real trash with a temporary `XDG_DATA_HOME` and coming back is in
//! `tests_names.rs`.)

use super::os_trash::{bin_record, purge, restore};
use std::fs as stdfs;
use std::path::{Path, PathBuf};
use tempfile::{tempdir, TempDir};

fn read(path: &Path) -> String {
    stdfs::read_to_string(path).unwrap()
}

/// A `$I…` record of the Recycle Bin, deleted one second after 1970
fn bin_bytes(version: u64, path: &[u16]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend(version.to_le_bytes());
    out.extend(1u64.to_le_bytes());
    out.extend(((11_644_473_600_000u64 + 1_000) * 10_000).to_le_bytes());
    let mut units = path.to_vec();
    units.push(0);
    if version == 1 {
        units.resize(260, 0);
    } else {
        out.extend((units.len() as u32).to_le_bytes());
    }
    out.extend(units.iter().flat_map(|u| u.to_le_bytes()));
    out
}

#[test]
fn the_record_of_the_recycle_bin_is_read() {
    let path: Vec<u16> = "C:\\a\\テスト.txt".encode_utf16().collect();
    for version in [1, 2] {
        assert_eq!(bin_record(&bin_bytes(version, &path)), Some((path.clone(), 1_000)), "version {version}");
    }
    assert_eq!(bin_record(&bin_bytes(3, &path)), None);
    let whole = bin_bytes(2, &path);
    assert_eq!(bin_record(&whole[..whole.len() - 3]), None);
    let mut long = whole.clone();
    long[24..28].copy_from_slice(&u32::MAX.to_le_bytes());
    assert_eq!(bin_record(&long), None);
    assert_eq!(bin_record(&[]), None);
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use crate::fs::name;
    use crate::fs::os_trash::{items, put_back, restore_many, sys, Record};
    use std::ffi::OsString;
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

    const DATE: &str = "2026-01-02T03:04:05";

    fn wire(path: &Path) -> String {
        name::from_bytes(path.as_os_str().as_bytes())
    }

    fn uid() -> u32 {
        // SAFETY: getuid has no preconditions
        unsafe { libc::getuid() }
    }

    fn mode(path: &Path, mode: u32) {
        stdfs::set_permissions(path, stdfs::Permissions::from_mode(mode)).unwrap();
    }

    /// A drive with a trash of its own (`$topdir/.Trash-$uid`)
    struct Drive {
        top: TempDir,
        trash: PathBuf,
    }

    impl Drive {
        fn new() -> Self {
            let top = tempdir().unwrap();
            let trash = top.path().join(format!(".Trash-{}", uid()));
            stdfs::create_dir_all(trash.join("info")).unwrap();
            stdfs::create_dir_all(trash.join("files")).unwrap();
            Self { top, trash }
        }

        fn at(&self, path: &str) -> PathBuf {
            self.top.path().join(path)
        }

        fn data(&self, name: &str) -> PathBuf {
            self.trash.join("files").join(name)
        }

        fn info(&self, name: &str) -> PathBuf {
            self.trash.join("info").join(format!("{name}.trashinfo"))
        }

        /// Writes a record as an app would (`path` is the text of `Path=`), and gives its id
        fn record(&self, name: &str, path: &str, date: &str) -> String {
            stdfs::write(self.info(name), format!("[Trash Info]\nPath={path}\nDeletionDate={date}\n")).unwrap();
            wire(&self.info(name))
        }

        fn file(&self, name: &str, path: &str, content: &str) -> String {
            stdfs::write(self.data(name), content).unwrap();
            self.record(name, path, DATE)
        }

        /// A folder with `inner/c.txt`
        fn folder(&self, name: &str, path: &str) -> String {
            stdfs::create_dir_all(self.data(name).join("inner")).unwrap();
            stdfs::write(self.data(name).join("inner/c.txt"), "c").unwrap();
            self.record(name, path, DATE)
        }
    }

    #[test]
    fn it_lists_the_items_that_other_apps_put_there() {
        let d = Drive::new();
        d.file("a.txt", "docs/a.txt", "a");
        stdfs::create_dir(d.data("b.2")).unwrap();
        d.record("b.2", "b", "2026-02-02T03:04:05");
        stdfs::write(d.data("odd"), "xy").unwrap();
        d.record("odd", "%83e%83X%83g.txt", "not a date");
        // Not items: climbing out, no name, no item, not a record
        d.file("climbs", "../outside", "x");
        d.file("root", "/", "x");
        d.record("lost", "lost", DATE);
        stdfs::write(d.data("other"), "x").unwrap();
        stdfs::write(d.info("other"), "[Other]\nPath=other\n").unwrap();
        stdfs::write(d.trash.join("info/notes"), "[Trash Info]\nPath=notes\n").unwrap();
        let listed = items(sys::records(&d.trash));
        let seen: Vec<(String, &str, u64)> = listed.iter().map(|i| (i.original_path.clone(), i.kind, i.size)).collect();
        let sjis = d.top.path().join(OsString::from_vec(b"\x83e\x83X\x83g.txt".to_vec()));
        assert_eq!(seen, vec![(wire(&d.at("b")), "dir", 0), (wire(&d.at("docs/a.txt")), "file", 1), (wire(&sjis), "file", 2)]);
        assert!(listed[0].deleted_at > listed[1].deleted_at);
        assert_eq!(listed[2].deleted_at, 0);
        assert_eq!(listed[1].data, wire(&d.data("a.txt")));
        // The name comes back byte for byte
        restore(&listed[2].id).unwrap();
        assert_eq!(read(&sjis), "xy");
    }

    #[test]
    fn a_file_and_a_folder_come_back_where_they_were() {
        let d = Drive::new();
        stdfs::create_dir(d.at("docs")).unwrap();
        let file = d.file("a.txt", "docs/a.txt", "a");
        let folder = d.folder("b", "b");
        assert_eq!(restore(&file).unwrap(), wire(&d.at("docs/a.txt")));
        restore(&folder).unwrap();
        assert_eq!(read(&d.at("docs/a.txt")), "a");
        assert_eq!(read(&d.at("b/inner/c.txt")), "c");
        assert_eq!(stdfs::read_dir(d.trash.join("info")).unwrap().count(), 0);
        assert_eq!(stdfs::read_dir(d.trash.join("files")).unwrap().count(), 0);
        assert_eq!(restore(&file).unwrap_err().code, "not_found");
    }

    #[test]
    fn nothing_is_replaced_by_a_restore() {
        let d = Drive::new();
        stdfs::write(d.at("a.txt"), "new").unwrap();
        stdfs::create_dir(d.at("b")).unwrap();
        let file = d.file("a.txt", "a.txt", "old");
        let folder = d.folder("b", "b");
        assert_eq!(restore(&file).unwrap_err().code, "exists");
        // Not even an empty folder
        assert_eq!(restore(&folder).unwrap_err().code, "exists");
        assert_eq!(read(&d.at("a.txt")), "new");
        assert_eq!(stdfs::read_dir(d.at("b")).unwrap().count(), 0);
        assert_eq!(read(&d.data("a.txt")), "old");
        assert_eq!(items(sys::records(&d.trash)).len(), 2);
        let free = d.file("c", "c", "c");
        let out = restore_many(&[file, free]).unwrap();
        assert_eq!(out[0].error.as_deref(), Some("「a.txt」は元の場所に同じ名前があるため、戻せません"));
        assert_eq!(out[1].path, Some(wire(&d.at("c"))));
        assert_eq!(read(&d.data("a.txt")), "old");
    }

    #[test]
    fn a_missing_folder_is_not_made_again() {
        let d = Drive::new();
        let id = d.file("a.txt", "gone/a.txt", "a");
        assert_eq!(restore(&id).unwrap_err().code, "parent_missing");
        assert!(!d.at("gone").exists());
        assert!(d.info("a.txt").exists());
        assert_eq!(restore_many(std::slice::from_ref(&id)).unwrap()[0].error.as_deref(), Some("「a.txt」は元のフォルダがないため、戻せません"));
        stdfs::create_dir(d.at("gone")).unwrap();
        restore(&id).unwrap();
        assert_eq!(read(&d.at("gone/a.txt")), "a");
    }

    #[test]
    fn the_trash_of_a_drive_does_not_write_outside_of_it() {
        let d = Drive::new();
        let elsewhere = tempdir().unwrap();
        let absolute = d.file("a", elsewhere.path().join("a").to_str().unwrap(), "x");
        symlink(elsewhere.path(), d.at("way")).unwrap();
        let linked = d.file("b", "way/b", "x");
        for id in [absolute, linked] {
            assert_eq!(restore(&id).unwrap_err().code, "unsupported");
        }
        assert_eq!(stdfs::read_dir(elsewhere.path()).unwrap().count(), 0);
        assert!(d.data("a").exists() && d.data("b").exists());
    }

    #[test]
    fn a_trash_on_another_disk_is_copied_back_and_compared() {
        let there = tempfile::tempdir_in("/dev/shm").unwrap();
        let here = tempdir().unwrap();
        if stdfs::metadata(there.path()).unwrap().dev() == stdfs::metadata(here.path()).unwrap().dev() {
            eprintln!("/dev/shm and the temporary folder are one disk: not tested");
            return;
        }
        let record = |name: &str| {
            let info = there.path().join(format!("{name}.trashinfo"));
            stdfs::write(&info, "").unwrap();
            Record { info, data: there.path().join(name), original: here.path().join(name), deleted_at: 0, within: None }
        };
        stdfs::create_dir_all(there.path().join("folder/inner")).unwrap();
        stdfs::write(there.path().join("folder/inner/c.txt"), "c").unwrap();
        let folder = record("folder");
        put_back(&folder).unwrap();
        assert_eq!(read(&here.path().join("folder/inner/c.txt")), "c");
        assert!(!folder.data.exists() && !folder.info.exists());
        // A folder with a link cannot be copied and compared: it stays in the trash as it is
        stdfs::create_dir(there.path().join("linked")).unwrap();
        stdfs::write(there.path().join("linked/file"), "f").unwrap();
        symlink("file", there.path().join("linked/link")).unwrap();
        let linked = record("linked");
        assert_eq!(put_back(&linked).unwrap_err().code, "unsupported");
        assert_eq!(read(&linked.data.join("file")), "f");
        assert!(linked.info.exists() && !linked.original.exists());
        // A taken name is refused across disks as well
        stdfs::write(here.path().join("taken"), "new").unwrap();
        stdfs::write(there.path().join("taken"), "old").unwrap();
        assert_eq!(put_back(&record("taken")).unwrap_err().code, "exists");
        assert_eq!(read(&here.path().join("taken")), "new");
        assert_eq!(read(&there.path().join("taken")), "old");
    }

    #[test]
    fn without_permission_the_item_stays_in_the_trash() {
        if uid() == 0 {
            return;
        }
        let d = Drive::new();
        stdfs::create_dir(d.at("locked")).unwrap();
        mode(&d.at("locked"), 0o500);
        let file = d.file("a.txt", "locked/a.txt", "a");
        let refused = restore(&file).map_err(|e| e.code);
        mode(&d.at("locked"), 0o700);
        assert_eq!(refused, Err("denied"));
        assert_eq!(read(&d.data("a.txt")), "a");
        assert!(d.info("a.txt").exists());
        // A delete that fails keeps the record, so it can be tried again
        let folder = d.folder("b", "b");
        mode(&d.data("b").join("inner"), 0o500);
        let refused = purge(&folder).map_err(|e| e.code);
        mode(&d.data("b").join("inner"), 0o700);
        assert_eq!(refused, Err("denied"));
        assert!(d.info("b").exists());
        purge(&folder).unwrap();
        assert!(!d.data("b").exists() && !d.info("b").exists());
    }

    #[test]
    fn a_disk_that_was_removed_is_not_found() {
        let d = Drive::new();
        let id = d.file("a", "a", "a");
        stdfs::remove_dir_all(&d.trash).unwrap();
        assert!(items(sys::records(&d.trash)).is_empty());
        assert_eq!(restore(&id).unwrap_err().code, "not_found");
        assert_eq!(purge(&id).unwrap_err().code, "not_found");
        assert!(!d.at("a").exists());
    }

    #[test]
    fn links_are_moved_and_deleted_as_links() {
        let d = Drive::new();
        let outside = tempdir().unwrap();
        stdfs::write(outside.path().join("keep"), "k").unwrap();
        symlink(outside.path(), d.data("link")).unwrap();
        let link = d.record("link", "link", DATE);
        purge(&link).unwrap();
        stdfs::create_dir(d.data("folder")).unwrap();
        symlink(outside.path(), d.data("folder").join("link")).unwrap();
        purge(&d.record("folder", "folder", DATE)).unwrap();
        assert_eq!(read(&outside.path().join("keep")), "k");
        assert_eq!(stdfs::read_dir(d.trash.join("files")).unwrap().count(), 0);
        symlink("nowhere", d.data("broken")).unwrap();
        restore(&d.record("broken", "broken", DATE)).unwrap();
        assert_eq!(stdfs::read_link(d.at("broken")).unwrap(), Path::new("nowhere"));
    }

    #[test]
    fn only_items_of_a_trash_are_touched() {
        let t = tempdir().unwrap();
        stdfs::create_dir_all(t.path().join("info")).unwrap();
        stdfs::create_dir_all(t.path().join("files")).unwrap();
        stdfs::write(t.path().join("files/x"), "x").unwrap();
        stdfs::write(t.path().join("info/x.trashinfo"), "[Trash Info]\nPath=y\n").unwrap();
        let id = wire(&t.path().join("info/x.trashinfo"));
        assert_eq!(restore(&id).unwrap_err().code, "invalid");
        assert_eq!(purge(&id).unwrap_err().code, "invalid");
        assert_eq!(read(&t.path().join("files/x")), "x");
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::fs::name;
    use crate::fs::ops::normalize_trash_key;
    use crate::fs::os_trash::records;
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    /// `$Recycle.Bin\<user>` made by the test
    struct Bin {
        root: TempDir,
        folder: PathBuf,
    }

    impl Bin {
        fn new() -> Self {
            let root = tempdir().unwrap();
            let folder = root.path().join("$Recycle.Bin").join("S-1-5-21-test");
            stdfs::create_dir_all(&folder).unwrap();
            Self { root, folder }
        }

        fn at(&self, path: &str) -> PathBuf {
            self.root.path().join(path)
        }

        fn data(&self, name: &str) -> PathBuf {
            self.folder.join(format!("$R{name}"))
        }

        fn info(&self, name: &str) -> PathBuf {
            self.folder.join(format!("$I{name}"))
        }

        fn record(&self, name: &str, original: &Path) -> String {
            let units: Vec<u16> = original.as_os_str().encode_wide().collect();
            stdfs::write(self.info(name), bin_bytes(2, &units)).unwrap();
            name::wire(self.data(name))
        }

        fn file(&self, name: &str, original: &str, content: &str) -> String {
            stdfs::write(self.data(name), content).unwrap();
            self.record(name, &self.at(original))
        }

        fn folder(&self, name: &str, original: &str) -> String {
            stdfs::create_dir(self.data(name)).unwrap();
            stdfs::write(self.data(name).join("c.txt"), "c").unwrap();
            self.record(name, &self.at(original))
        }
    }

    fn read_only(path: &Path) {
        let mut perms = stdfs::metadata(path).unwrap().permissions();
        perms.set_readonly(true);
        stdfs::set_permissions(path, perms).unwrap();
    }

    #[test]
    fn items_come_back_without_replacing_anything() {
        let bin = Bin::new();
        let file = bin.file("a.txt", "a.txt", "old");
        let folder = bin.folder("b", "b");
        let deep = bin.file("d.txt", "gone/d.txt", "d");
        stdfs::write(bin.at("a.txt"), "new").unwrap();
        stdfs::create_dir(bin.at("b")).unwrap();
        assert_eq!(restore(&file).unwrap_err().code, "exists");
        assert_eq!(restore(&folder).unwrap_err().code, "exists");
        assert_eq!(restore(&deep).unwrap_err().code, "parent_missing");
        assert_eq!(read(&bin.at("a.txt")), "new");
        assert_eq!(read(&bin.data("a.txt")), "old");
        stdfs::remove_file(bin.at("a.txt")).unwrap();
        stdfs::remove_dir(bin.at("b")).unwrap();
        restore(&file).unwrap();
        restore(&folder).unwrap();
        assert_eq!(read(&bin.at("a.txt")), "old");
        assert_eq!(read(&bin.at("b").join("c.txt")), "c");
        assert!(!bin.info("a.txt").exists() && !bin.info("b").exists() && bin.info("d.txt").exists());
    }

    #[test]
    fn a_name_that_is_not_unicode_comes_back() {
        let bin = Bin::new();
        let odd = bin.at("").join(OsString::from_wide(&[0x61, 0xD800]));
        stdfs::write(bin.data("x"), "x").unwrap();
        let id = bin.record("x", &odd);
        restore(&id).unwrap();
        assert_eq!(read(&odd), "x");
    }

    #[test]
    fn read_only_items_are_deleted_for_good() {
        let bin = Bin::new();
        let file = bin.file("a", "a", "a");
        read_only(&bin.data("a"));
        purge(&file).unwrap();
        let folder = bin.folder("b", "b");
        read_only(&bin.data("b").join("c.txt"));
        purge(&folder).unwrap();
        assert_eq!(stdfs::read_dir(&bin.folder).unwrap().count(), 0);
    }

    #[test]
    fn only_items_of_the_bin_are_touched() {
        let t = tempdir().unwrap();
        stdfs::write(t.path().join("$Rx"), "x").unwrap();
        let id = name::wire(t.path().join("$Rx"));
        assert_eq!(restore(&id).unwrap_err().code, "invalid");
        assert_eq!(purge(&id).unwrap_err().code, "invalid");
        assert!(t.path().join("$Rx").exists());
    }

    /// With the real bin of the machine, so only on CI
    #[test]
    fn what_the_shell_recycled_is_listed_and_comes_back() {
        if std::env::var_os("CI").is_none() {
            eprintln!("the real Recycle Bin is only used on CI");
            return;
        }
        let t = tempdir().unwrap();
        let names = [OsString::from("fixplor テスト.txt"), OsString::from_wide(&[0x61, 0xD800, 0x2E, 0x74]), OsString::from("folder")];
        let paths: Vec<PathBuf> = names.iter().map(|n| t.path().join(n)).collect();
        stdfs::write(&paths[0], "0").unwrap();
        stdfs::write(&paths[1], "1").unwrap();
        stdfs::create_dir(&paths[2]).unwrap();
        stdfs::write(paths[2].join("inner"), "2").unwrap();
        // The long form, as the bin records it (the temporary folder can be given in the short form)
        let holder = normalize_trash_key(&t.path().canonicalize().unwrap(), true);
        trash::delete_all(&paths).unwrap();
        let mine: Vec<_> = records().unwrap().into_iter().filter(|r| r.original.parent().is_some_and(|p| normalize_trash_key(p, true) == holder)).collect();
        assert_eq!(mine.len(), 3, "{mine:?}");
        assert!(paths.iter().all(|p| !p.exists()));
        for record in &mine {
            restore(&record.id()).unwrap();
        }
        assert_eq!(read(&paths[0]), "0");
        assert_eq!(read(&paths[1]), "1");
        assert_eq!(read(&paths[2].join("inner")), "2");
    }
}
