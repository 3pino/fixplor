//! プロパティの画面に出す、OS が持つ情報（読むだけ）。中身は読まない（ショートカットのリンク先と、ハッシュを除く）。
//! 取れないものは省く（画面は、その項目ごと出さない）。

use super::error::{FsError, FsResult};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, Metadata};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Props {
    /// 絶対パス
    pub path: String,
    /// ネットワークの場所・クラウドにのみある項目。画面は、中身を勝手に読まない
    pub remote: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accessed: Option<i64>,
    /// ディスクを実際に使っている大きさ（ファイルのみ）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_on_disk: Option<u64>,
    pub readonly: bool,
    pub hidden: bool,
    pub system: bool,
    /// シンボリックリンク・ショートカットの先
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// 権限（`rw-r--r-- (644)`）。Unix のみ
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// 開くアプリ
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_with: Option<String>,
    /// ドライブ（マウント先）の根のときのみ
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<Volume>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Volume {
    pub total: u64,
    pub free: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fs_type: Option<String>,
}

pub fn props(path: &Path) -> FsResult<Props> {
    let link = fs::symlink_metadata(path).map_err(|e| FsError::io(&e, path))?;
    let symlink = link.file_type().is_symlink();
    // リンクは先を見る。切れていたらリンクそのもの
    let meta = if symlink { fs::metadata(path).unwrap_or(link) } else { link };
    let mut out = Props {
        path: super::name::wire(path),
        accessed: meta.accessed().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).and_then(|d| i64::try_from(d.as_millis()).ok()),
        readonly: meta.permissions().readonly() && !meta.is_dir(),
        hidden: path.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.')),
        link_target: if symlink { fs::read_link(path).ok().map(super::name::wire) } else { super::lnk::target(path) },
        ..Props::default()
    };
    platform(path, &meta, &mut out);
    Ok(out)
}

/// `rwxr-xr-x (755)` の形（setuid・setgid・sticky も）
#[cfg_attr(windows, allow(dead_code))]
pub fn mode_text(mode: u32) -> String {
    let mut s = String::with_capacity(9);
    for (shift, special, mark) in [(6u32, 0o4000u32, 's'), (3, 0o2000, 's'), (0, 0o1000, 't')] {
        let bits = mode >> shift;
        s.push(if bits & 4 != 0 { 'r' } else { '-' });
        s.push(if bits & 2 != 0 { 'w' } else { '-' });
        let x = bits & 1 != 0;
        s.push(match (mode & special != 0, x) {
            (true, true) => mark,
            (true, false) => mark.to_ascii_uppercase(),
            (false, true) => 'x',
            (false, false) => '-',
        });
    }
    format!("{s} ({:o})", mode & 0o7777)
}

/// ネットワークのファイルシステム（中身を勝手に読まない）
#[cfg_attr(windows, allow(dead_code))]
fn is_network_fs(fs_type: &str) -> bool {
    matches!(fs_type, "cifs" | "smb3" | "smbfs" | "nfs" | "nfs4" | "davfs" | "ceph" | "9p" | "fuse.sshfs" | "fuse.gvfsd-fuse" | "fuse.rclone" | "fuse.davfs2" | "fuse.curlftpfs")
}

/// `/proc/self/mounts` の文から、`path` があるマウント先とファイルシステム（いちばん深いもの）
#[cfg_attr(windows, allow(dead_code))]
pub fn mount_of(mounts: &str, path: &Path) -> Option<(String, String)> {
    let mut best: Option<(String, String)> = None;
    for line in mounts.lines() {
        let mut f = line.split_ascii_whitespace();
        let (Some(_), Some(point), Some(fs_type)) = (f.next(), f.next(), f.next()) else { continue };
        // 空白などは 8 進で入る
        let point = point.replace("\\040", " ").replace("\\011", "\t").replace("\\012", "\n").replace("\\134", "\\");
        // 同じ長さは、後の行（上に重ねてマウントしたもの）
        if path.starts_with(&point) && best.as_ref().is_none_or(|(p, _)| point.len() >= p.len()) {
            best = Some((point, fs_type.to_string()));
        }
    }
    best
}

/// `path` を読むと、ネットワークを使う（クラウドにだけあるファイルを受け取る）。リンクの先も見る。一覧のアイコンのためには、こうしたファイルを読まない
#[cfg(unix)]
pub(crate) fn is_remote(path: &Path) -> bool {
    let mounts = fs::read_to_string("/proc/self/mounts").unwrap_or_default();
    let network = |p: &Path| mount_of(&mounts, p).is_some_and(|(_, t)| is_network_fs(&t));
    // 先に文字のままのパスを見る（応答しないマウントには触れない）
    network(path) || fs::canonicalize(path).is_ok_and(|p| network(&p))
}

#[cfg(windows)]
pub(crate) fn is_remote(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    let network = |p: &Path| {
        let text = p.to_string_lossy();
        let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
        if text.starts_with(r"\\") || text.starts_with(r"UNC\") {
            return true;
        }
        let drive = text.get(..2).filter(|d| d.ends_with(':')).map(|d| format!("{d}\\"));
        // SAFETY: 0 終わりの文字列は、呼び出しのあいだ生きている
        drive.is_some_and(|r| unsafe { GetDriveTypeW(&HSTRING::from(r.as_str())) } == 4)
    };
    network(path)
        || fs::symlink_metadata(path).is_ok_and(|m| super::entry::recalls_on_read(m.file_attributes()))
        || fs::canonicalize(path).is_ok_and(|p| network(&p))
}

#[cfg(unix)]
fn platform(path: &Path, meta: &Metadata, out: &mut Props) {
    use std::os::unix::fs::MetadataExt;
    if !meta.is_dir() {
        out.size_on_disk = Some(meta.blocks().saturating_mul(512));
    }
    out.owner = Some(user_name(meta.uid()));
    out.group = Some(group_name(meta.gid()));
    out.mode = Some(mode_text(meta.mode()));
    let mounts = fs::read_to_string("/proc/self/mounts").unwrap_or_default();
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mount = mount_of(&mounts, &resolved);
    out.remote = mount.as_ref().is_some_and(|(_, t)| is_network_fs(t));
    let root = mount.as_ref().is_some_and(|(p, _)| Path::new(p) == resolved)
        // Android の内部ストレージは、マウント先（/storage/emulated）の 1 つ下
        || (cfg!(target_os = "android") && resolved == Path::new("/storage/emulated/0"));
    if meta.is_dir() && root {
        out.volume = rustix::fs::statvfs(path).ok().map(|s| Volume {
            total: s.f_blocks.saturating_mul(s.f_frsize),
            free: s.f_bavail.saturating_mul(s.f_frsize),
            fs_type: mount.map(|(_, t)| t),
        });
    }
    out.open_with = default_app(path, meta);
}

#[cfg(unix)]
fn user_name(uid: u32) -> String {
    let mut buf = vec![0 as libc::c_char; 4096];
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: バッファと構造体は、呼び出しと読み取りのあいだ生きている。名前は 0 終わり
    unsafe {
        if libc::getpwuid_r(uid, &mut pwd, buf.as_mut_ptr(), buf.len(), &mut found) == 0 && !found.is_null() {
            return std::ffi::CStr::from_ptr(pwd.pw_name).to_string_lossy().into_owned();
        }
    }
    uid.to_string()
}

#[cfg(unix)]
fn group_name(gid: u32) -> String {
    let mut buf = vec![0 as libc::c_char; 16 * 1024];
    let mut grp: libc::group = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::group = std::ptr::null_mut();
    // SAFETY: user_name と同じ
    unsafe {
        if libc::getgrgid_r(gid, &mut grp, buf.as_mut_ptr(), buf.len(), &mut found) == 0 && !found.is_null() {
            return std::ffi::CStr::from_ptr(grp.gr_name).to_string_lossy().into_owned();
        }
    }
    gid.to_string()
}

#[cfg(target_os = "linux")]
fn default_app(path: &Path, meta: &Metadata) -> Option<String> {
    use gtk::gio::{self, prelude::*};
    if meta.is_dir() {
        return None;
    }
    let (kind, _) = gio::content_type_guess(Some(path), &[][..]);
    gio::AppInfo::default_for_type(&kind, false).map(|a| a.display_name().to_string())
}

#[cfg(all(unix, not(target_os = "linux")))]
fn default_app(_path: &Path, _meta: &Metadata) -> Option<String> {
    None
}

#[cfg(windows)]
fn platform(path: &Path, meta: &Metadata, out: &mut Props) {
    use std::os::windows::fs::MetadataExt;
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, GetVolumeInformationW};
    const HIDDEN: u32 = 0x2;
    const SYSTEM: u32 = 0x4;
    let attrs = meta.file_attributes();
    out.hidden |= attrs & HIDDEN != 0;
    out.system = attrs & SYSTEM != 0;

    let text = path.to_string_lossy();
    let unc = text.starts_with(r"\\");
    let drive_root = (!unc && text.len() >= 2 && text.as_bytes()[1] == b':').then(|| format!("{}\\", &text[..2]));
    // SAFETY: 0 終わりの文字列は、呼び出しのあいだ生きている
    let network = drive_root.as_ref().is_some_and(|r| unsafe { GetDriveTypeW(&HSTRING::from(r.as_str())) } == 4);
    out.remote = unc || network || super::entry::recalls_on_read(attrs);

    if meta.is_dir() && path.parent().is_none() {
        let root = HSTRING::from(path.as_os_str());
        let (mut free, mut total) = (0u64, 0u64);
        let mut name = [0u16; 64];
        // SAFETY: 出力先は、呼び出しのあいだ生きている
        unsafe {
            if GetDiskFreeSpaceExW(&root, Some(&mut free), Some(&mut total), None).is_ok() {
                let fs_type = GetVolumeInformationW(&root, None, None, None, None, Some(&mut name))
                    .is_ok()
                    .then(|| String::from_utf16_lossy(&name[..name.iter().position(|&c| c == 0).unwrap_or(name.len())]));
                out.volume = Some(Volume { total, free, fs_type });
            }
        }
    }
    if !meta.is_dir() {
        out.size_on_disk = drive_root.as_deref().and_then(|root| size_on_disk(path, root));
        out.open_with = default_app(path);
    }
    // ネットワークの所有者の名前は、ドメインへの問い合わせで長く止まることがある
    if !unc && !network {
        out.owner = owner(path);
    }
}

#[cfg(windows)]
fn size_on_disk(path: &Path, root: &str) -> Option<u64> {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::{GetCompressedFileSizeW, GetDiskFreeSpaceW};
    let (mut sectors, mut bytes) = (0u32, 0u32);
    let mut high = 0u32;
    // SAFETY: 文字列と出力先は、呼び出しのあいだ生きている
    let low = unsafe {
        GetDiskFreeSpaceW(&HSTRING::from(root), Some(&mut sectors), Some(&mut bytes), None, None).ok()?;
        GetCompressedFileSizeW(&HSTRING::from(path.as_os_str()), Some(&mut high))
    };
    if low == u32::MAX && std::io::Error::last_os_error().raw_os_error() != Some(0) {
        return None;
    }
    let size = (u64::from(high) << 32) | u64::from(low);
    let cluster = u64::from(sectors) * u64::from(bytes);
    (cluster > 0).then(|| size.div_ceil(cluster) * cluster)
}

#[cfg(windows)]
fn default_app(path: &Path) -> Option<String> {
    use windows::core::{HSTRING, PCWSTR, PWSTR};
    use windows::Win32::UI::Shell::{AssocQueryStringW, ASSOCF_NONE, ASSOCSTR_FRIENDLYAPPNAME};
    let ext = HSTRING::from(format!(".{}", path.extension()?.to_string_lossy()));
    let mut buf = [0u16; 260];
    let mut len = buf.len() as u32;
    // SAFETY: len は buf の大きさで、書いた長さ（終わりの 0 を含む）が返る
    let hr = unsafe { AssocQueryStringW(ASSOCF_NONE, ASSOCSTR_FRIENDLYAPPNAME, &ext, PCWSTR::null(), Some(PWSTR(buf.as_mut_ptr())), &mut len) };
    if hr.is_err() {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    (end > 0).then(|| String::from_utf16_lossy(&buf[..end]))
}

#[cfg(windows)]
fn owner(path: &Path) -> Option<String> {
    use windows::core::{HSTRING, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{LocalFree, ERROR_SUCCESS, HLOCAL};
    use windows::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows::Win32::Security::{LookupAccountSidW, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SID_NAME_USE};
    let wide = HSTRING::from(path.as_os_str());
    let mut sid = PSID::default();
    let mut sd = PSECURITY_DESCRIPTOR::default();
    // SAFETY: sid は sd の中を指すので、sd を返すまでのあいだのみ使う。名前の長さは、バッファの大きさを渡す
    unsafe {
        if GetNamedSecurityInfoW(&wide, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, Some(&mut sid), None, None, None, &mut sd) != ERROR_SUCCESS {
            return None;
        }
        let mut name = [0u16; 256];
        let mut domain = [0u16; 256];
        let (mut name_len, mut domain_len) = (name.len() as u32, domain.len() as u32);
        let mut kind = SID_NAME_USE::default();
        let found = LookupAccountSidW(
            PCWSTR::null(),
            sid,
            Some(PWSTR(name.as_mut_ptr())),
            &mut name_len,
            Some(PWSTR(domain.as_mut_ptr())),
            &mut domain_len,
            &mut kind,
        );
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        found.ok()?;
        let name = String::from_utf16_lossy(&name[..(name_len as usize).min(name.len())]);
        let domain = String::from_utf16_lossy(&domain[..(domain_len as usize).min(domain.len())]);
        Some(if domain.is_empty() { name } else { format!("{domain}\\{name}") })
    }
}

/// SHA-256（16 進）。`progress` には、読んだバイト数を時々渡す。`cancel` で止める（`aborted`）
pub fn sha256(path: &Path, cancel: &AtomicBool, mut progress: impl FnMut(u64)) -> FsResult<String> {
    // 名前付きパイプなどは、開くだけで止まる
    if !fs::metadata(path).map_err(|e| FsError::io(&e, path))?.is_file() {
        return Err(FsError::new("unsupported", "ファイルではありません"));
    }
    let mut file = fs::File::open(path).map_err(|e| FsError::io(&e, path))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    let mut done = 0u64;
    let mut told = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(FsError::new("aborted", "中止しました"));
        }
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(FsError::io(&e, path)),
        };
        hasher.update(&buf[..n]);
        done += n as u64;
        if told.elapsed() >= Duration::from_millis(200) {
            told = Instant::now();
            progress(done);
        }
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 権限の形() {
        assert_eq!(mode_text(0o100644), "rw-r--r-- (644)");
        assert_eq!(mode_text(0o40755), "rwxr-xr-x (755)");
        assert_eq!(mode_text(0o41777), "rwxrwxrwt (1777)");
        assert_eq!(mode_text(0o104644), "rwSr--r-- (4644)");
    }

    #[test]
    fn いちばん深いマウント先を選ぶ() {
        let mounts = "/dev/a / ext4 rw 0 0\nsrv:/x /mnt/my\\040nas nfs4 rw 0 0\n";
        assert_eq!(mount_of(mounts, Path::new("/mnt/my nas/a")), Some(("/mnt/my nas".into(), "nfs4".into())));
        assert_eq!(mount_of(mounts, Path::new("/mnt/other")), Some(("/".into(), "ext4".into())));
        assert!(is_network_fs("nfs4") && !is_network_fs("ext4"));
    }

    #[test]
    fn ハッシュは_中止できる() {
        let t = tempfile::tempdir().unwrap();
        let p = t.path().join("a");
        std::fs::write(&p, b"abc").unwrap();
        assert_eq!(sha256(&p, &AtomicBool::new(false), |_| {}).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(sha256(&p, &AtomicBool::new(true), |_| {}).unwrap_err().code, "aborted");
        assert_eq!(sha256(t.path(), &AtomicBool::new(false), |_| {}).unwrap_err().code, "unsupported");
    }

    #[test]
    fn ファイルの情報を読む() {
        let t = tempfile::tempdir().unwrap();
        let p = t.path().join(".a");
        std::fs::write(&p, b"abc").unwrap();
        let got = props(&p).unwrap();
        assert!(got.hidden && got.accessed.is_some() && got.volume.is_none());
        assert_eq!(props(&t.path().join("none")).unwrap_err().code, "not_found");
    }
}
