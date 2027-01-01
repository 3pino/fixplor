use super::error::{FsError, FsResult};
use super::name;
use serde::{Deserialize, Serialize};
use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    File,
    Dir,
}

/// 一覧の 1 行。`kind` はシンボリックリンクを辿った先の種類（フォルダへのリンクは開ける）。
/// 辿れないリンク（切れている）は file として出し、size・modified はリンクそのものの値にする。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    /// 絶対パス（操作にそのまま渡せる）
    pub path: String,
    pub kind: Kind,
    /// バイト数。フォルダは null（大きさは `size` で数える）
    pub size: Option<u64>,
    /// 更新時刻（UNIX 時刻のミリ秒）
    pub modified: Option<i64>,
    /// 作成時刻（UNIX 時刻のミリ秒）。OS・ファイルシステムが持たなければ null（Linux の古いカーネルなど）
    pub created: Option<i64>,
    pub hidden: bool,
    pub readonly: bool,
    pub symlink: bool,
    /// シンボリックリンクの先が無い（切れている）。切れていなければ省く
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub broken: bool,
    /// Windows のショートカット（.lnk）の、リンク先の種類（一覧のアイコンを、その先の種類で出すため）。ショートカットでなければ省く
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_kind: Option<Kind>,
    /// A Windows cloud file whose content is not on this device (OneDrive "online-only"): reading it downloads it.
    /// Left out when false
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub online_only: bool,
}

/// 画面から来たパスを確認する。絶対パスだけを受ける（相対パスは、アプリの作業フォルダに依ってしまう）
pub fn abs(path: &str) -> FsResult<PathBuf> {
    if path.is_empty() || path.contains('\0') {
        return Err(FsError::new("invalid", "パスが空か、使えない文字を含みます"));
    }
    // UTF-8 でない名前は、印を元のバイトに戻す（`name.rs`）
    let p = PathBuf::from(name::os(path).ok_or_else(|| FsError::new("bad_name", "この名前は、このデバイスでは扱えません"))?);
    if !p.is_absolute() {
        return Err(FsError::new("invalid", format!("絶対パスではありません: {path}")));
    }
    Ok(p)
}

pub fn entry_of(path: &Path) -> FsResult<Entry> {
    let link = fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?;
    let symlink = link.file_type().is_symlink();
    let target = if symlink { fs::metadata(path).ok() } else { None };
    let broken = symlink && target.is_none();
    Ok(describe(path, &target.unwrap_or(link), symlink, broken))
}

/// `meta` is that of what a link points at, or that of a link which points at nothing
fn describe(path: &Path, meta: &Metadata, symlink: bool, broken: bool) -> Entry {
    let name = match path.file_name() {
        Some(n) => name::wire(n),
        // ルート（/ や C:\）は名前が無いので、パスをそのまま名前にする
        None => name::wire(path),
    };
    let dir = meta.is_dir();
    Entry {
        hidden: is_hidden(&name, meta),
        name,
        path: name::wire(path),
        kind: if dir { Kind::Dir } else { Kind::File },
        size: if dir { None } else { Some(meta.len()) },
        modified: modified_ms(meta),
        created: created_ms(meta),
        readonly: meta.permissions().readonly(),
        symlink,
        broken,
        link_kind: if dir { None } else { shortcut_kind(path) },
        online_only: is_online_only(meta),
    }
}

/// `entry_of` for an item met while its folder is read. On Windows the reading itself tells what is needed of a plain
/// file, while asking by path opens each one: that is most of the time of listing a large folder. A link is asked by
/// path for what it points at, and a folder because the time the reading gives for it can be long out of date
fn entry_of_item(item: &fs::DirEntry) -> FsResult<Entry> {
    #[cfg(windows)]
    {
        if let Ok(meta) = item.metadata() {
            if !meta.is_dir() && !meta.file_type().is_symlink() {
                return Ok(describe(&item.path(), &meta, false, false));
            }
        }
    }
    entry_of(&item.path())
}

/// Whether these Windows file attributes say that reading fetches the content: OFFLINE, RECALL_ON_OPEN and
/// RECALL_ON_DATA_ACCESS
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn recalls_on_read(attributes: u32) -> bool {
    attributes & (0x1000 | 0x0004_0000 | 0x0040_0000) != 0
}

/// From the metadata that the listing already has (nothing more is read)
#[cfg(windows)]
fn is_online_only(meta: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    recalls_on_read(meta.file_attributes())
}

#[cfg(not(windows))]
fn is_online_only(_meta: &Metadata) -> bool {
    false
}

/// ショートカット（.lnk）の、リンク先の種類。Windows だけで調べる（他の OS の .lnk は、ふつうのファイル）。読めなければ None
#[cfg(windows)]
fn shortcut_kind(path: &Path) -> Option<Kind> {
    use std::io::Read;
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("lnk")) {
        return None;
    }
    let mut head = [0u8; LNK_HEADER_LEN];
    fs::File::open(path).ok()?.read_exact(&mut head).ok()?;
    lnk_target_kind(&head)
}

#[cfg(not(windows))]
fn shortcut_kind(_path: &Path) -> Option<Kind> {
    None
}

/// .lnk の先頭（ShellLinkHeader）の長さ
#[cfg_attr(not(windows), allow(dead_code))]
const LNK_HEADER_LEN: usize = 0x4C;

/// .lnk の先頭から、リンク先の種類を読む。ヘッダーの `FileAttributes`（リンクを作ったときの、リンク先の属性）の
/// フォルダの印（0x10）を見る。ヘッダーの印（長さ 0x4C・ShellLink の CLSID）が合わなければ None。
/// リンク先をあとで差し替えられていると食い違うが、アイコンの見た目だけに使う
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn lnk_target_kind(head: &[u8]) -> Option<Kind> {
    const CLSID: [u8; 16] = [0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46];
    if head.len() < LNK_HEADER_LEN || head[0..4] != [0x4C, 0, 0, 0] || head[4..20] != CLSID {
        return None;
    }
    let attrs = u32::from_le_bytes([head[0x18], head[0x19], head[0x1A], head[0x1B]]);
    Some(if attrs & 0x10 != 0 { Kind::Dir } else { Kind::File })
}

fn modified_ms(meta: &Metadata) -> Option<i64> {
    time_ms(meta.modified().ok()?)
}

fn created_ms(meta: &Metadata) -> Option<i64> {
    time_ms(meta.created().ok()?)
}

fn time_ms(t: std::time::SystemTime) -> Option<i64> {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_millis()).ok(),
        // 1970 年より前
        Err(e) => i64::try_from(e.duration().as_millis()).ok().map(|ms| -ms),
    }
}

#[cfg(windows)]
fn is_hidden(name: &str, meta: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    name.starts_with('.') || meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0
}

#[cfg(not(windows))]
fn is_hidden(name: &str, _meta: &Metadata) -> bool {
    name.starts_with('.')
}

/// 詳細（種類・大きさ・更新日時）を読めなかった項目。名前とパスだけは分かるので、ファイルとして出す
fn unreadable_entry(path: &Path) -> Entry {
    let name = path.file_name().map_or_else(|| name::wire(path), name::wire);
    Entry {
        hidden: name.starts_with('.'),
        name,
        path: name::wire(path),
        kind: Kind::File,
        size: None,
        modified: None,
        created: None,
        readonly: false,
        symlink: false,
        broken: false,
        link_kind: None,
        online_only: false,
    }
}

/// フォルダの中身（並び順は決めない）。読めない項目は飛ばさず、分かる範囲で出す
pub fn list(dir: &Path) -> FsResult<Vec<Entry>> {
    let rd = fs::read_dir(dir).map_err(|e| FsError::io(&e, dir))?;
    let mut out = Vec::new();
    for item in rd {
        let item = item.map_err(|e| FsError::io(&e, dir))?;
        // 一覧を読んでいるあいだに消えた項目は出さない。
        // 詳細を読めない項目（Windows の予約名 `nul` のファイルなど）は、1 つのせいで一覧ごと失敗させず、名前だけで出す
        match entry_of_item(&item) {
            Ok(e) => out.push(e),
            Err(e) if e.code == "not_found" => {}
            Err(_) => out.push(unreadable_entry(&item.path())),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod unreadable_tests {
    use super::*;

    #[test]
    fn an_unreadable_item_is_listed_by_name_only() {
        let e = unreadable_entry(Path::new("/home/u/nul"));
        assert_eq!((e.name.as_str(), e.kind, e.size, e.modified), ("nul", Kind::File, None, None));
        assert!(!e.hidden);
        assert!(unreadable_entry(Path::new("/home/u/.x")).hidden);
    }

    /// On Windows the listing takes the details from reading the folder, and `entry_of` from the file itself
    #[test]
    fn the_listing_says_what_asking_for_each_item_says() {
        let t = tempfile::tempdir().unwrap();
        fs::write(t.path().join("a.txt"), "abc").unwrap();
        fs::create_dir(t.path().join("d")).unwrap();
        fs::write(t.path().join(".h"), "").unwrap();
        let only_read = t.path().join("r.bin");
        fs::write(&only_read, "x").unwrap();
        let mut permissions = fs::metadata(&only_read).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&only_read, permissions.clone()).unwrap();
        // a link to a folder: a junction needs no privilege on Windows
        #[cfg(unix)]
        std::os::unix::fs::symlink("d", t.path().join("l")).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(t.path().join("l")).arg(t.path().join("d")).status().unwrap().success());

        let listed = list(t.path()).unwrap();
        assert_eq!(listed.len(), 5);
        for e in &listed {
            assert_eq!(e, &entry_of(Path::new(&e.path)).unwrap());
        }
        let link = listed.iter().find(|e| e.name == "l").unwrap();
        assert_eq!((link.kind, link.symlink), (Kind::Dir, true));
        assert!(listed.iter().find(|e| e.name == "r.bin").unwrap().readonly);

        // so that the temporary folder can be removed
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        fs::set_permissions(&only_read, permissions).unwrap();
    }

    fn lnk_head(attrs: u32) -> Vec<u8> {
        let mut h = vec![0u8; LNK_HEADER_LEN];
        h[0] = 0x4C;
        h[4..20].copy_from_slice(&[0x01, 0x14, 0x02, 0, 0, 0, 0, 0, 0xC0, 0, 0, 0, 0, 0, 0, 0x46]);
        h[0x18..0x1C].copy_from_slice(&attrs.to_le_bytes());
        h
    }

    #[test]
    fn cloud_attributes_mean_that_reading_downloads() {
        // OFFLINE, RECALL_ON_OPEN, RECALL_ON_DATA_ACCESS (with ARCHIVE, as cloud files have)
        for attrs in [0x1020, 0x0004_0020, 0x0040_0020] {
            assert!(recalls_on_read(attrs), "{attrs:#x}");
        }
        // ARCHIVE, HIDDEN, REPARSE_POINT, and PINNED (kept on this device)
        for attrs in [0x20, 0x2, 0x400, 0x0008_0020] {
            assert!(!recalls_on_read(attrs), "{attrs:#x}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_file_that_is_not_on_this_device_is_marked_in_the_listing() {
        use windows::core::HSTRING;
        use windows::Win32::Storage::FileSystem::{SetFileAttributesW, FILE_ATTRIBUTE_OFFLINE};
        let t = tempfile::tempdir().unwrap();
        let file = t.path().join("a.mp4");
        fs::write(&file, "x").unwrap();
        assert!(!list(t.path()).unwrap()[0].online_only);
        // SAFETY: the string lives for the call
        unsafe { SetFileAttributesW(&HSTRING::from(file.as_os_str()), FILE_ATTRIBUTE_OFFLINE) }.unwrap();
        assert!(list(t.path()).unwrap()[0].online_only);
    }

    #[test]
    fn a_shortcut_shows_the_kind_of_its_target() {
        assert_eq!(lnk_target_kind(&lnk_head(0x10)), Some(Kind::Dir));
        assert_eq!(lnk_target_kind(&lnk_head(0x20)), Some(Kind::File));
        let mut bad = lnk_head(0x10);
        bad[4] = 0;
        assert_eq!(lnk_target_kind(&bad), None);
        assert_eq!(lnk_target_kind(&lnk_head(0x10)[..0x20]), None);
    }
}
