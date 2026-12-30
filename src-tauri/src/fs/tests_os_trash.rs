//! The OS trash, with trash folders that the tests make themselves: the trash of the person who runs them is never
//! listed or changed. (Moving into the real trash with a temporary `XDG_DATA_HOME` and coming back is in
//! `tests_names.rs`.)

use super::os_trash::bin_record;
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
    use crate::fs::error::FsResult;
    use crate::fs::name;
    use crate::fs::ops::{claim, rename_over_reserved, BatchPathResult};
    use crate::fs::os_trash::{delete, items, put_back, restore_each, sys, Record};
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
            self.id(name)
        }

        /// The id the list gives, or a made up one for a record that is not listed
        fn id(&self, name: &str) -> String {
            let info = self.info(name);
            let listed = sys::records(&self.trash).into_iter().find(|r| r.info == info);
            listed.map_or_else(|| format!("0000000000000000:{}", wire(&info)), |r| r.id())
        }

        // The trash of a temporary folder is not on the list of mounted drives, so it is given here
        fn find(&self, id: &str) -> FsResult<Record> {
            sys::record_in(id, std::slice::from_ref(&self.trash))
        }

        fn restore(&self, id: &str) -> FsResult<String> {
            put_back(&self.find(id)?)
        }

        fn purge(&self, id: &str) -> FsResult<()> {
            delete(&self.find(id)?)
        }

        fn restore_many(&self, ids: &[String]) -> Vec<BatchPathResult> {
            restore_each(ids, |id| self.find(id))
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
        d.restore(&listed[2].id).unwrap();
        assert_eq!(read(&sjis), "xy");
    }

    #[test]
    fn a_file_and_a_folder_come_back_where_they_were() {
        let d = Drive::new();
        stdfs::create_dir(d.at("docs")).unwrap();
        let file = d.file("a.txt", "docs/a.txt", "a");
        let folder = d.folder("b", "b");
        assert_eq!(d.restore(&file).unwrap(), wire(&d.at("docs/a.txt")));
        d.restore(&folder).unwrap();
        assert_eq!(read(&d.at("docs/a.txt")), "a");
        assert_eq!(read(&d.at("b/inner/c.txt")), "c");
        assert_eq!(stdfs::read_dir(d.trash.join("info")).unwrap().count(), 0);
        assert_eq!(stdfs::read_dir(d.trash.join("files")).unwrap().count(), 0);
        assert_eq!(d.restore(&file).unwrap_err().code, "not_found");
    }

    #[test]
    fn nothing_is_replaced_by_a_restore() {
        let d = Drive::new();
        stdfs::write(d.at("a.txt"), "new").unwrap();
        stdfs::create_dir(d.at("b")).unwrap();
        let file = d.file("a.txt", "a.txt", "old");
        let folder = d.folder("b", "b");
        assert_eq!(d.restore(&file).unwrap_err().code, "exists");
        // Not even an empty folder
        assert_eq!(d.restore(&folder).unwrap_err().code, "exists");
        assert_eq!(read(&d.at("a.txt")), "new");
        assert_eq!(stdfs::read_dir(d.at("b")).unwrap().count(), 0);
        assert_eq!(read(&d.data("a.txt")), "old");
        assert_eq!(items(sys::records(&d.trash)).len(), 2);
        let free = d.file("c", "c", "c");
        let out = d.restore_many(&[file, free]);
        assert_eq!(out[0].error.as_deref(), Some("「a.txt」は元の場所に同じ名前があるため、戻せません"));
        assert_eq!(out[1].path, Some(wire(&d.at("c"))));
        assert_eq!(read(&d.data("a.txt")), "old");
    }

    #[test]
    fn a_missing_folder_is_not_made_again() {
        let d = Drive::new();
        let id = d.file("a.txt", "gone/a.txt", "a");
        assert_eq!(d.restore(&id).unwrap_err().code, "parent_missing");
        assert!(!d.at("gone").exists());
        assert!(d.info("a.txt").exists());
        assert_eq!(d.restore_many(std::slice::from_ref(&id))[0].error.as_deref(), Some("「a.txt」は元のフォルダがないため、戻せません"));
        stdfs::create_dir(d.at("gone")).unwrap();
        d.restore(&id).unwrap();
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
            assert_eq!(d.restore(&id).unwrap_err().code, "unsupported");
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
            Record { info, data: there.path().join(name), original: here.path().join(name), deleted_at: 0, within: None, stamp: String::new(), deletable: true }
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
        let refused = d.restore(&file).map_err(|e| e.code);
        mode(&d.at("locked"), 0o700);
        assert_eq!(refused, Err("denied"));
        assert_eq!(read(&d.data("a.txt")), "a");
        assert!(d.info("a.txt").exists());
        // A delete that fails keeps the record, so it can be tried again
        let folder = d.folder("b", "b");
        mode(&d.data("b").join("inner"), 0o500);
        let refused = d.purge(&folder).map_err(|e| e.code);
        mode(&d.data("b").join("inner"), 0o700);
        assert_eq!(refused, Err("denied"));
        assert!(d.info("b").exists());
        d.purge(&folder).unwrap();
        assert!(!d.data("b").exists() && !d.info("b").exists());
    }

    #[test]
    fn a_disk_that_was_removed_is_not_found() {
        let d = Drive::new();
        let id = d.file("a", "a", "a");
        stdfs::remove_dir_all(&d.trash).unwrap();
        assert!(items(sys::records(&d.trash)).is_empty());
        assert_eq!(d.restore(&id).unwrap_err().code, "not_found");
        // The drive is no longer on the list either
        assert_eq!(sys::record_in(&id, &[]).unwrap_err().code, "not_found");
        assert!(!d.at("a").exists());
    }

    #[test]
    fn links_are_moved_and_deleted_as_links() {
        let d = Drive::new();
        let outside = tempdir().unwrap();
        stdfs::write(outside.path().join("keep"), "k").unwrap();
        symlink(outside.path(), d.data("link")).unwrap();
        let link = d.record("link", "link", DATE);
        d.purge(&link).unwrap();
        stdfs::create_dir(d.data("folder")).unwrap();
        symlink(outside.path(), d.data("folder").join("link")).unwrap();
        d.purge(&d.record("folder", "folder", DATE)).unwrap();
        assert_eq!(read(&outside.path().join("keep")), "k");
        assert_eq!(stdfs::read_dir(d.trash.join("files")).unwrap().count(), 0);
        symlink("nowhere", d.data("broken")).unwrap();
        d.restore(&d.record("broken", "broken", DATE)).unwrap();
        assert_eq!(stdfs::read_link(d.at("broken")).unwrap(), Path::new("nowhere"));
    }

    #[test]
    fn only_items_of_a_trash_are_touched() {
        // A folder that only has the name of a drive's trash, and was not found on a mounted drive
        let d = Drive::new();
        let other = Drive::new();
        let id = d.file("x", "y", "x");
        assert_eq!(sys::record_in(&id, std::slice::from_ref(&other.trash)).unwrap_err().code, "invalid");
        assert_eq!(d.purge(&wire(&d.info("x"))).unwrap_err().code, "invalid");
        assert_eq!(read(&d.data("x")), "x");
    }

    #[test]
    fn a_drive_trash_that_leads_elsewhere_is_not_used() {
        let victim = tempdir().unwrap();
        stdfs::create_dir(victim.path().join("Documents")).unwrap();
        stdfs::write(victim.path().join("Documents/keep"), "k").unwrap();
        // `files`, `info` or the trash folder itself is a link
        for part in ["files", "info", ""] {
            let d = Drive::new();
            let id = d.file("Documents", "Documents", "x");
            let link = if part.is_empty() { d.trash.clone() } else { d.trash.join(part) };
            let moved = d.at("moved");
            stdfs::rename(&link, &moved).unwrap();
            if part == "files" {
                symlink(victim.path(), &link).unwrap();
            } else {
                symlink(&moved, &link).unwrap();
            }
            assert_eq!(sys::usable(&d.trash), None, "{part}");
            assert!(sys::records(&d.trash).is_empty(), "{part}");
            assert_eq!(d.purge(&id).unwrap_err().code, "invalid", "{part}");
            assert_eq!(d.restore(&id).unwrap_err().code, "invalid", "{part}");
            assert_eq!(read(&victim.path().join("Documents/keep")), "k");
            assert!(!d.at("Documents").exists());
        }
    }

    #[test]
    fn a_shared_trash_needs_the_sticky_bit() {
        let top = tempdir().unwrap();
        let shared = top.path().join(".Trash");
        let own = shared.join(uid().to_string());
        stdfs::create_dir_all(own.join("info")).unwrap();
        stdfs::create_dir_all(own.join("files")).unwrap();
        mode(&shared, 0o777);
        assert_eq!(sys::usable(&own), None);
        mode(&shared, 0o1777);
        assert_eq!(sys::usable(&own), Some(sys::Use::All));
        let real = top.path().join("real");
        stdfs::rename(&shared, &real).unwrap();
        symlink(&real, &shared).unwrap();
        assert_eq!(sys::usable(&own), None);
    }

    #[test]
    fn only_a_fuse_mount_that_this_user_alone_can_reach_counts() {
        let line = |kind: &str, options: &str| format!("67 29 0:60 / /home/me/mnt/a\\040b rw,nosuid,nodev,relatime shared:9 - {kind} me@host:\\040x {options}\n");
        let other = "36 29 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw\n";
        let check = |text: String| sys::private_fuse(format!("{other}{text}").as_bytes(), "67", 1000);
        let mine = "rw,user_id=1000,group_id=1000";
        assert!(check(line("fuse.sshfs", mine)));
        assert!(check(line("fuse", "rw,user_id=1000,group_id=1000,default_permissions")));
        // Without optional fields
        assert!(check(format!("67 29 0:60 / /m rw - fuse.sshfs h: {mine}\n")));
        for options in [
            "rw,user_id=1000,group_id=1000,allow_other",
            "rw,user_id=1000,group_id=1000,allow_root",
            "rw,user_id=0,group_id=0",
            "rw,user_id=10000,group_id=1000",
            "rw,group_id=1000",
        ] {
            assert!(!check(line("fuse.sshfs", options)), "{options}");
        }
        // A disk (`fuseblk`), and what is not FUSE
        for kind in ["fuseblk", "fusectl", "nfs4", "tmpfs", "ext4"] {
            assert!(!check(line(kind, mine)), "{kind}");
        }
        // Only the line of this mount, and only its options: not the name of the source, not the mount point
        assert!(!check(line("fuse.sshfs", mine).replacen("67 ", "670 ", 1)));
        assert!(!check(format!("67 29 0:60 / /m rw - fuse.sshfs {mine} rw\n")));
        assert!(!check(format!("67 29 0:60 / /m {mine}\n")));
        assert!(!check(String::new()));
    }

    #[test]
    fn what_cannot_be_deleted_stays() {
        let d = Drive::new();
        let id = d.file("a", "a", "a");
        let mut record = d.find(&id).unwrap();
        record.deletable = false;
        assert_eq!(delete(&record).unwrap_err().code, "unsupported");
        assert_eq!(read(&d.data("a")), "a");
        assert!(d.info("a").exists());
    }

    /// Real sshfs mounts that CI makes (`.github/workflows/ci.yml`), each of the folder `<name>-remote`: `mine` like the
    /// mount of a user (`follow_symlinks`, owners shown as root), `open` with `allow_other`, and `planted`, which shows
    /// the owners as they are and holds a trash that another user (root) put there
    #[test]
    fn the_trash_of_an_sshfs_mount() {
        use crate::fs::ops::trash_many;
        use crate::fs::os_trash::{list, purge, restore};
        let Some(base) = std::env::var_os("FIXPLOR_SSHFS_TEST").map(std::path::PathBuf::from) else { return };
        let trash_one = |path: &Path| trash_many(&[path.to_path_buf()]).unwrap().remove(0);
        let listed = |mount: &Path| list().unwrap().into_iter().filter(|item| Path::new(&item.data).starts_with(mount)).collect::<Vec<_>>();

        let mine = base.join("mine");
        assert_ne!(stdfs::metadata(&mine).unwrap().uid(), uid());
        let file = mine.join("a.txt");
        stdfs::write(&file, "a").unwrap();
        let folder = mine.join("b");
        stdfs::create_dir(&folder).unwrap();
        stdfs::write(folder.join("c"), "c").unwrap();
        // Delete and undo
        let id = trash_one(&file).expect("undo is offered");
        let folder_id = trash_one(&folder).expect("undo is offered");
        assert_eq!(listed(&mine).len(), 2);
        // Listed and restored, never deleted for good
        assert_eq!(purge(&id).unwrap_err().code, "unsupported");
        restore(&folder_id).unwrap();
        assert_eq!(read(&folder.join("c")), "c");
        // A taken name is not replaced
        stdfs::write(&file, "new").unwrap();
        assert_eq!(restore(&id).unwrap_err().code, "exists");
        assert_eq!(read(&file), "new");
        stdfs::remove_file(&file).unwrap();
        restore(&id).unwrap();
        assert_eq!(read(&file), "a");
        assert!(listed(&mine).is_empty());

        // With `follow_symlinks` a link cannot be seen: `files` that leads elsewhere looks like a folder
        let victim = base.join("victim");
        stdfs::create_dir_all(victim.join("x")).unwrap();
        stdfs::write(victim.join("x/keep"), "k").unwrap();
        let remote = base.join("mine-remote").join(format!(".Trash-{}", uid()));
        stdfs::rename(remote.join("files"), remote.join("files.old")).unwrap();
        symlink(&victim, remote.join("files")).unwrap();
        stdfs::write(mine.join(format!(".Trash-{}/info/x.trashinfo", uid())), format!("[Trash Info]\nPath=x\nDeletionDate={DATE}\n")).unwrap();
        let planted = listed(&mine);
        assert_eq!(planted.len(), 1);
        assert_eq!(purge(&planted[0].id).unwrap_err().code, "unsupported");
        assert_eq!(read(&victim.join("x/keep")), "k");

        // Others can reach the mount: as before, nothing of it is listed
        let open = base.join("open");
        stdfs::write(open.join("a.txt"), "a").unwrap();
        assert_eq!(trash_one(&open.join("a.txt")), None);
        assert!(listed(&open).is_empty());

        // A trash of another user
        let other = base.join("planted");
        assert!(other.join(format!(".Trash-{}/files/x", uid())).exists());
        assert!(listed(&other).is_empty());
    }

    #[test]
    fn an_old_id_does_not_reach_the_item_that_took_its_record() {
        let d = Drive::new();
        let shown = d.file("a.txt", "one/a.txt", "one");
        // Elsewhere, the item leaves the trash and another one gets the same record name
        let again = |path: &str, content: &str| {
            stdfs::remove_file(d.info("a.txt")).unwrap();
            stdfs::remove_file(d.data("a.txt")).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(50));
            d.file("a.txt", path, content)
        };
        let other = again("two/a.txt", "two");
        assert_ne!(shown, other);
        assert_eq!(d.purge(&shown).unwrap_err().code, "not_found");
        assert_eq!(d.restore(&shown).unwrap_err().code, "not_found");
        assert_eq!(read(&d.data("a.txt")), "two");
        // Also when the record reads the same
        let same = again("two/a.txt", "three");
        assert_ne!(other, same);
        assert_eq!(d.purge(&other).unwrap_err().code, "not_found");
        d.purge(&same).unwrap();
    }

    #[test]
    fn a_record_that_names_the_folder_itself_is_not_read() {
        let d = Drive::new();
        d.file("keep", "keep", "k");
        for name in ["..", "."] {
            let id = d.record(name, "x", DATE);
            assert!(d.purge(&id).is_err(), "{name}");
            assert!(d.restore(&id).is_err(), "{name}");
        }
        assert_eq!(items(sys::records(&d.trash)).len(), 1);
        assert_eq!(read(&d.data("keep")), "k");
        assert!(d.info("keep").exists());
    }

    /// What a restore does where the filesystem cannot rename without replacing (NFS, sshfs)
    #[test]
    fn a_name_is_taken_before_anything_goes_there() {
        let t = tempdir().unwrap();
        let (from, to) = (t.path().join("from"), t.path().join("to"));
        // With a hard link, and with an empty file where there are none
        let ways: [fn(&Path, &Path) -> std::io::Result<()>; 2] = [claim, |a, b| rename_over_reserved(a, b, false)];
        for way in ways {
            stdfs::write(&from, "old").unwrap();
            stdfs::write(&to, "new").unwrap();
            assert_eq!(way(&from, &to).unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
            assert_eq!((read(&from), read(&to)), ("old".into(), "new".into()));
            stdfs::remove_file(&to).unwrap();
            way(&from, &to).unwrap();
            assert_eq!(read(&to), "old");
            assert!(!from.exists());
            stdfs::remove_file(&to).unwrap();
        }
        // A link moves as a link
        symlink("nowhere", &from).unwrap();
        claim(&from, &to).unwrap();
        assert_eq!(stdfs::read_link(&to).unwrap(), Path::new("nowhere"));
        stdfs::remove_file(&to).unwrap();
        // Not even an empty folder is replaced
        stdfs::create_dir(&from).unwrap();
        stdfs::write(from.join("c"), "c").unwrap();
        stdfs::create_dir(&to).unwrap();
        assert_eq!(claim(&from, &to).unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(stdfs::read_dir(&to).unwrap().count(), 0);
        stdfs::remove_dir(&to).unwrap();
        claim(&from, &to).unwrap();
        assert_eq!(read(&to.join("c")), "c");
        // A move that fails leaves no empty file or folder behind
        for dir in [false, true] {
            let free = t.path().join("free");
            assert!(rename_over_reserved(&t.path().join("missing"), &free, dir).is_err());
            assert!(!free.exists());
        }
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::fs::name;
    use crate::fs::ops::normalize_trash_key;
    use crate::fs::os_trash::{purge, records, restore, sys};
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
            sys::read(self.info(name), self.data(name)).unwrap().id()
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
        let path = name::wire(t.path().join("$Rx"));
        for id in [format!("0000000000000000:{path}"), path] {
            assert_eq!(restore(&id).unwrap_err().code, "invalid");
            assert_eq!(purge(&id).unwrap_err().code, "invalid");
        }
        assert!(t.path().join("$Rx").exists());
    }

    #[test]
    fn an_old_id_does_not_reach_the_item_that_took_its_record() {
        let bin = Bin::new();
        let shown = bin.file("a", "one", "one");
        let other = bin.file("a", "two", "two");
        assert_ne!(shown, other);
        assert_eq!(purge(&shown).unwrap_err().code, "not_found");
        assert_eq!(restore(&shown).unwrap_err().code, "not_found");
        assert_eq!(read(&bin.data("a")), "two");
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
