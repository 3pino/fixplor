//! Windows のショートカット（.lnk）のリンク先。一覧で「フォルダへのショートカット」を開いたときに、その先のフォルダへ入るために使う。
//! Windows では、まだ OS（`IShellLinkW`）に先を尋ねる。答えられないときと他の OS では、ファイルの `LinkInfo` からリンク先のパスを読む（MS-SHLLINK）。
//! LinkInfo から読めるのは、ローカルのパス（`C:\…`）か、ネットワークの共有（`\\ホスト\共有\…`）を持つもの。
//! どちらでも読めないもの（コントロールパネルなどの特別なフォルダ・先が無いもの）は None（ふつうのファイルとして OS に開かせる）。

use std::path::{Path, PathBuf};

/// ショートカットの大きさの上限（これより大きいものは読まない）
const MAX_LEN: u64 = 1 << 20;

fn u32_at(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

/// 位置 `at` から始まる、ヌルで終わる ANSI の文字列（ASCII だけ。それ以外は読めない）
fn ansi_at(b: &[u8], at: usize) -> Option<String> {
    let rest = b.get(at..)?;
    let end = rest.iter().position(|&c| c == 0)?;
    let s = &rest[..end];
    if s.is_ascii() {
        Some(String::from_utf8_lossy(s).into_owned())
    } else {
        None
    }
}

/// 位置 `at` から始まる、ヌルで終わる UTF-16LE の文字列
fn utf16_at(b: &[u8], at: usize) -> Option<String> {
    let rest = b.get(at..)?;
    let mut units: Vec<u16> = Vec::new();
    let mut i = 0;
    while let Some(c) = rest.get(i..i + 2) {
        let u = u16::from_le_bytes([c[0], c[1]]);
        if u == 0 {
            break;
        }
        units.push(u);
        i += 2;
    }
    String::from_utf16(&units).ok()
}

/// 文字列を、他のオフセットのもの（`unicode` が 0 でなければそちらを先に）から読む
fn string_at(b: &[u8], ansi: usize, unicode: usize) -> Option<String> {
    if unicode != 0 {
        utf16_at(b, unicode)
    } else {
        ansi_at(b, ansi)
    }
}

fn join(base: String, suffix: String) -> String {
    if suffix.is_empty() {
        base
    } else {
        format!("{}\\{}", base.trim_end_matches('\\'), suffix.trim_start_matches('\\'))
    }
}

/// .lnk の中身から、リンク先のパス（Windows のパス）を読む
pub fn parse_target(bytes: &[u8]) -> Option<String> {
    // ヘッダー（長さ 0x4C・ShellLink の CLSID）
    const CLSID: [u8; 16] = [0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46];
    if bytes.len() < 0x4C || bytes[0..4] != [0x4C, 0, 0, 0] || bytes[4..20] != CLSID {
        return None;
    }
    let flags = u32_at(bytes, 0x14)?;
    let mut pos = 0x4C_usize;
    // LinkTargetIDList があれば、飛ばす
    if flags & 1 != 0 {
        let size = u16::from_le_bytes(bytes.get(pos..pos + 2)?.try_into().ok()?) as usize;
        pos = pos.checked_add(2 + size)?;
    }
    // LinkInfo
    if flags & 2 == 0 {
        return None;
    }
    let rest = bytes.get(pos..)?;
    let size = u32_at(rest, 0)? as usize;
    let li = rest.get(..size)?;
    let header = u32_at(li, 4)? as usize;
    let li_flags = u32_at(li, 8)?;
    // 末尾の Unicode のオフセットは、ヘッダーが 0x24 以上のときだけある
    let unicode = |at: usize| if header >= 0x24 { u32_at(li, at).map(|v| v as usize) } else { Some(0) };
    let suffix_ansi = u32_at(li, 24)? as usize;
    let suffix_uni = unicode(32)?;
    let suffix = string_at(li, suffix_ansi, suffix_uni)?;
    if li_flags & 1 != 0 {
        // ローカルのパス
        let base = string_at(li, u32_at(li, 16)? as usize, unicode(28)?)?;
        return Some(join(base, suffix));
    }
    if li_flags & 2 != 0 {
        // ネットワークの共有（CommonNetworkRelativeLink）
        let cnrl = li.get(u32_at(li, 20)? as usize..)?;
        let name_ansi = u32_at(cnrl, 8)? as usize;
        let name_uni = if name_ansi > 0x14 { u32_at(cnrl, 20)? as usize } else { 0 };
        let base = string_at(cnrl, name_ansi, name_uni)?;
        return Some(join(base, suffix));
    }
    None
}

/// ファイルの中身（`LinkInfo`）から読むリンク先
fn target_from_file(path: &Path) -> Option<PathBuf> {
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(path).ok()?.take(MAX_LEN).read_to_end(&mut bytes).ok()?;
    Some(PathBuf::from(parse_target(&bytes)?))
}

/// OS に、リンク先を尋ねる（Windows）。先が動いていても、探しには行かない
#[cfg(windows)]
fn target_from_shell(path: &Path) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows::core::{Interface, HSTRING};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Storage::FileSystem::WIN32_FIND_DATAW;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ};
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink, SLR_NOSEARCH, SLR_NOUPDATE, SLR_NO_UI};

    // SAFETY: COM を、このスレッドだけで使って閉じる。渡す文字列とバッファは、この呼び出しのあいだ生きている
    unsafe {
        // すでに別の形で初期化されていても（RPC_E_CHANGED_MODE）、そのまま使える
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let found = (|| -> windows::core::Result<PathBuf> {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            let file: IPersistFile = link.cast()?;
            file.Load(&HSTRING::from(path.as_os_str()), STGM_READ)?;
            // 先が無いときは失敗するが、パスは読めることがあるので、結果は無視する
            let _ = link.Resolve(HWND::default(), (SLR_NO_UI.0 | SLR_NOSEARCH.0 | SLR_NOUPDATE.0) as u32);
            let mut buf = [0u16; 1024];
            let mut data = WIN32_FIND_DATAW::default();
            link.GetPath(&mut buf, &mut data, 0)?;
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            Ok(PathBuf::from(std::ffi::OsString::from_wide(&buf[..len])))
        })();
        if initialized {
            CoUninitialize();
        }
        found.ok().filter(|p| !p.as_os_str().is_empty())
    }
}

#[cfg(windows)]
fn resolve(path: &Path) -> Option<PathBuf> {
    target_from_shell(path).or_else(|| target_from_file(path))
}

#[cfg(not(windows))]
fn resolve(path: &Path) -> Option<PathBuf> {
    target_from_file(path)
}

/// ショートカット（.lnk）の先（ファイルでもフォルダでも）。ショートカットでない・読めないときは None
pub(crate) fn target(path: &Path) -> Option<String> {
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("lnk")) || !path.is_file() {
        return None;
    }
    resolve(path).map(|t| t.to_string_lossy().into_owned())
}

/// フォルダへのショートカットなら、その先のフォルダ。ショートカットでない・先がフォルダでない・読めない・先が無いときは None
pub fn link_dir(path: &Path) -> Option<PathBuf> {
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("lnk")) {
        return None;
    }
    resolve(path).filter(|t| t.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 試験用の .lnk: IDList なし・LinkInfo ありのもの
    fn lnk(li: &[u8], flags: u32) -> Vec<u8> {
        let mut b = vec![0u8; 0x4C];
        b[0..4].copy_from_slice(&[0x4C, 0, 0, 0]);
        b[4..20].copy_from_slice(&[0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46]);
        b[0x14..0x18].copy_from_slice(&flags.to_le_bytes());
        b.extend_from_slice(li);
        b
    }

    fn le(v: u32) -> [u8; 4] {
        v.to_le_bytes()
    }

    /// ローカルのパスを持つ LinkInfo（ヘッダー 0x1C）。base と suffix は ANSI
    fn local_info(base: &str, suffix: &str) -> Vec<u8> {
        let hdr = 0x1C_u32;
        let base_off = hdr;
        let suffix_off = base_off + base.len() as u32 + 1;
        let size = suffix_off + suffix.len() as u32 + 1;
        let mut li = Vec::new();
        for v in [size, hdr, 1, 0, base_off, 0, suffix_off] {
            li.extend_from_slice(&le(v));
        }
        li.extend_from_slice(base.as_bytes());
        li.push(0);
        li.extend_from_slice(suffix.as_bytes());
        li.push(0);
        li
    }

    #[test]
    fn reads_a_local_target() {
        let b = lnk(&local_info("C:\\Users\\me\\Documents", ""), 2);
        assert_eq!(parse_target(&b).as_deref(), Some("C:\\Users\\me\\Documents"));
        // 基準のパスと、そのあとの部分は、1 つの \ でつなぐ
        let b = lnk(&local_info("C:\\", "work\\app"), 2);
        assert_eq!(parse_target(&b).as_deref(), Some("C:\\work\\app"));
    }

    #[test]
    fn skips_the_id_list() {
        let mut b = lnk(&[], 3);
        b.extend_from_slice(&[4, 0, 1, 2, 3, 4]); // IDList（大きさ 4）
        b.extend_from_slice(&local_info("D:\\data", ""));
        assert_eq!(parse_target(&b).as_deref(), Some("D:\\data"));
    }

    #[test]
    fn prefers_the_unicode_path() {
        // ヘッダー 0x24: ANSI の基準のパスは「?」、Unicode のほうに日本語
        let uni: Vec<u8> = "C:\\ユーザー\\資料".encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect();
        let hdr = 0x24_u32;
        let ansi_off = hdr;
        let suffix_off = ansi_off + 2;
        let uni_off = suffix_off + 1;
        let suffix_uni_off = uni_off + uni.len() as u32;
        let size = suffix_uni_off + 2;
        let mut li = Vec::new();
        for v in [size, hdr, 1, 0, ansi_off, 0, suffix_off, uni_off, suffix_uni_off] {
            li.extend_from_slice(&le(v));
        }
        li.extend_from_slice(b"?\0");
        li.push(0);
        li.extend_from_slice(&uni);
        li.extend_from_slice(&[0, 0]);
        let b = lnk(&li, 2);
        assert_eq!(parse_target(&b).as_deref(), Some("C:\\ユーザー\\資料"));
    }

    #[test]
    fn reads_a_network_share() {
        // CommonNetworkRelativeLink: 大きさ・フラグ・NetName のオフセット（0x14）・DeviceName（0）・種類
        let name = "\\\\nas\\pub";
        let cnrl_len = 0x14 + name.len() as u32 + 1;
        let mut cnrl = Vec::new();
        for v in [cnrl_len, 0, 0x14, 0, 0] {
            cnrl.extend_from_slice(&le(v));
        }
        cnrl.extend_from_slice(name.as_bytes());
        cnrl.push(0);
        let hdr = 0x1C_u32;
        let cnrl_off = hdr;
        let suffix_off = cnrl_off + cnrl_len;
        let size = suffix_off + 5;
        let mut li = Vec::new();
        for v in [size, hdr, 2, 0, 0, cnrl_off, suffix_off] {
            li.extend_from_slice(&le(v));
        }
        li.extend_from_slice(&cnrl);
        li.extend_from_slice(b"docs\0");
        assert_eq!(parse_target(&lnk(&li, 2)).as_deref(), Some("\\\\nas\\pub\\docs"));
    }

    #[test]
    fn refuses_what_it_cannot_read() {
        assert_eq!(parse_target(b""), None);
        assert_eq!(parse_target(&[0u8; 0x4C]), None);
        // LinkInfo が無い
        assert_eq!(parse_target(&lnk(&[], 0)), None);
        // 切れている
        let b = lnk(&local_info("C:\\x", ""), 2);
        assert_eq!(parse_target(&b[..b.len() - 6]), None);
        // ANSI で ASCII でないパスは、読まない
        let mut li = local_info("C:\\x", "");
        li[0x1C] = 0xE3;
        assert_eq!(parse_target(&lnk(&li, 2)), None);
    }

    #[test]
    fn link_dir_needs_an_existing_folder() {
        let t = tempfile::tempdir().unwrap();
        let target = t.path().join("dest");
        std::fs::create_dir(&target).unwrap();
        let path = t.path().join("to-dest.lnk");
        std::fs::write(&path, lnk(&local_info(&target.to_string_lossy(), ""), 2)).unwrap();
        assert_eq!(link_dir(&path), Some(target.clone()));
        // 先が無くなったら None
        std::fs::remove_dir(&target).unwrap();
        assert_eq!(link_dir(&path), None);
        // ショートカットでない（拡張子が違う）
        let other = t.path().join("a.txt");
        std::fs::write(&other, lnk(&local_info("C:\\", ""), 2)).unwrap();
        assert_eq!(link_dir(&other), None);
    }
}
