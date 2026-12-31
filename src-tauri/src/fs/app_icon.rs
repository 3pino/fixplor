//! アプリのファイル（exe・lnk・apk・AppImage・.desktop）のアイコンを、一覧に出す `data:` の URL にする。
//! アイコンのある部分だけを読み、何も実行しない。読む量と確保するメモリには上限があり、壊れたファイルや、大きい値を書いたファイルは、
//! アイコン無し（一覧は今のアイコンのまま）になる。ネットワークの上のファイルは読まない。

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// 1 つのファイルで読む量の上限（APK のリソースの表は数十 MB になる）
const READ_BUDGET: u64 = 96 << 20;
/// アイコンの画像の大きさの上限
pub(super) const MAX_IMAGE: usize = 4 << 20;
/// SVG は、描くのに時間がかかるので、小さいものだけ
const MAX_SVG: usize = 1 << 20;
/// 画像の 1 辺の上限（これより大きいと、描くときに大量のメモリが要る）
const MAX_SIDE: u32 = 1024;

/// 部分ごとに読むファイル。ファイルの外と、読む量の上限を超える分は、読まない
pub(super) struct Source<R> {
    inner: R,
    len: u64,
    left: u64,
}

impl<R: Read + Seek> Source<R> {
    pub(super) fn new(mut inner: R) -> Option<Self> {
        let len = inner.seek(SeekFrom::End(0)).ok()?;
        Some(Source { inner, len, left: READ_BUDGET })
    }

    pub(super) fn len(&self) -> u64 {
        self.len
    }

    /// `at` から `len` バイト。全部は読めないときは None
    pub(super) fn bytes(&mut self, at: u64, len: usize) -> Option<Vec<u8>> {
        let want = len as u64;
        if at.checked_add(want)? > self.len || want > self.left {
            return None;
        }
        self.left -= want;
        self.inner.seek(SeekFrom::Start(at)).ok()?;
        let mut out = vec![0; len];
        self.inner.read_exact(&mut out).ok()?;
        Some(out)
    }
}

fn array<const N: usize>(b: &[u8], at: usize) -> Option<[u8; N]> {
    b.get(at..at.checked_add(N)?)?.try_into().ok()
}

pub(super) fn u16_at(b: &[u8], at: usize) -> Option<u16> {
    array(b, at).map(u16::from_le_bytes)
}

pub(super) fn u32_at(b: &[u8], at: usize) -> Option<u32> {
    array(b, at).map(u32::from_le_bytes)
}

pub(super) fn u64_at(b: &[u8], at: usize) -> Option<u64> {
    array(b, at).map(u64::from_le_bytes)
}

pub(super) fn encode_url(mime: &str, data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(mime.len() + 13 + data.len().div_ceil(3) * 4);
    out.push_str("data:");
    out.push_str(mime);
    out.push_str(";base64,");
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for (i, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            out.push(if i <= chunk.len() { TABLE[((n >> shift) & 0x3F) as usize] as char } else { '=' });
        }
    }
    out
}

/// PNG の寸法（IHDR）
fn png_size(b: &[u8]) -> Option<(u32, u32)> {
    (b.get(12..16)? == b"IHDR").then_some(())?;
    Some((u32::from_be_bytes(array(b, 16)?), u32::from_be_bytes(array(b, 20)?)))
}

/// WebP の寸法
fn webp_size(b: &[u8]) -> Option<(u32, u32)> {
    let u24 = |at: usize| array::<3>(b, at).map(|[x, y, z]| u32::from_le_bytes([x, y, z, 0]));
    match b.get(12..16)? {
        b"VP8 " => Some((u32::from(u16_at(b, 26)? & 0x3FFF), u32::from(u16_at(b, 28)? & 0x3FFF))),
        b"VP8L" => {
            let bits = u32_at(b, 21)?;
            Some(((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1))
        }
        b"VP8X" => Some((u24(24)? + 1, u24(27)? + 1)),
        _ => None,
    }
}

fn is_svg(b: &[u8]) -> bool {
    let head = &b[..b.len().min(1024)];
    let text = String::from_utf8_lossy(head);
    let text = text.trim_start_matches('\u{feff}').trim_start();
    text.starts_with('<') && text.contains("<svg")
}

/// 画面に描ける画像（PNG・WebP・SVG）の `data:` の URL。他の中身と、大きすぎるものは None
pub(super) fn data_url(bytes: &[u8]) -> Option<String> {
    if bytes.len() > MAX_IMAGE {
        return None;
    }
    let (mime, (width, height)) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        ("image/png", png_size(bytes)?)
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP".as_slice()) {
        ("image/webp", webp_size(bytes)?)
    } else {
        return (bytes.len() <= MAX_SVG && is_svg(bytes)).then(|| encode_url("image/svg+xml", bytes));
    };
    ((1..=MAX_SIDE).contains(&width) && (1..=MAX_SIDE).contains(&height)).then(|| encode_url(mime, bytes))
}

/// exe のアイコンの 1 枚（PNG か、ヘッダーの無いビットマップ）の `data:` の URL。ビットマップは、1 枚だけの .ico にする
pub(super) fn icon_image_url(width: u8, height: u8, colors: u8, bpp: u16, image: &[u8]) -> Option<String> {
    if image.starts_with(b"\x89PNG") {
        return data_url(image);
    }
    // BITMAPINFOHEADER。高さは、色とマスクを合わせた 2 倍
    let (header, w, h) = (u32_at(image, 0)?, u32_at(image, 4)? as i32, u32_at(image, 8)? as i32);
    if image.len() > MAX_IMAGE || header < 40 || !(1..=MAX_SIDE as i32).contains(&w) || h.unsigned_abs() > MAX_SIDE * 2 {
        return None;
    }
    let mut ico = Vec::with_capacity(22 + image.len());
    ico.extend_from_slice(&[0, 0, 1, 0, 1, 0, width, height, colors, 0]);
    ico.extend_from_slice(&1u16.to_le_bytes());
    ico.extend_from_slice(&(if bpp == 0 { 32 } else { bpp }).to_le_bytes());
    ico.extend_from_slice(&(image.len() as u32).to_le_bytes());
    ico.extend_from_slice(&22u32.to_le_bytes());
    ico.extend_from_slice(image);
    Some(encode_url("image/x-icon", &ico))
}

pub(super) fn open(path: &Path) -> Option<Source<File>> {
    Source::new(File::open(path).ok()?)
}

/// exe のアイコン。ファイルの中に無いものは、OS に尋ねる
pub(super) fn exe(path: &Path) -> Option<String> {
    super::pe_icon::icon(&mut open(path)?).or_else(|| system_icon(path))
}

/// Windows のシステムのファイルは、絵を .mun に持つ
#[cfg(windows)]
fn system_icon(path: &Path) -> Option<String> {
    super::app_icon_win::file_icon(path, 0)
}

#[cfg(not(windows))]
fn system_icon(_: &Path) -> Option<String> {
    None
}

/// .desktop の読む量の上限
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const MAX_DESKTOP: u64 = 256 << 10;

/// `[Desktop Entry]` の `Icon=` の値
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn desktop_icon_name(text: &str) -> Option<&str> {
    let mut entry = false;
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            entry = line == "[Desktop Entry]";
        } else if let Some((key, value)) = line.split_once('=') {
            if entry && key.trim_end() == "Icon" {
                return Some(value.trim()).filter(|v| !v.is_empty());
            }
        }
    }
    None
}

/// .desktop のアイコン（画像のパスか、テーマのアイコンの名前）
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn desktop(path: &Path, data_dirs: &[std::path::PathBuf]) -> Option<String> {
    let mut bytes = Vec::new();
    File::open(path).ok()?.take(MAX_DESKTOP).read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let name = desktop_icon_name(&text)?;
    // `/` を含む名前は、絶対パスだけ（相対パスは、基準が決まらない）
    let file = if Path::new(name).is_absolute() {
        std::path::PathBuf::from(name)
    } else if name.contains('/') {
        return None;
    } else {
        super::openwith::find_large_icon(name, data_dirs)?
    };
    if super::props::is_remote(&file) || !file.is_file() {
        return None;
    }
    let mut source = open(&file)?;
    let len = usize::try_from(source.len()).ok().filter(|&n| n <= MAX_IMAGE)?;
    data_url(&source.bytes(0, len)?)
}

/// `path` のアプリのアイコンの `data:` の URL。取れないものは None
pub fn app_icon(path: &Path) -> Option<String> {
    // ネットワークの上のものは、読む前に外す
    if super::props::is_remote(path) || !std::fs::metadata(path).ok()?.is_file() {
        return None;
    }
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "exe" => exe(path),
        "apk" => super::apk_icon::icon(&mut open(path)?),
        "appimage" => super::appimage_icon::icon(&mut open(path)?),
        #[cfg(target_os = "linux")]
        "desktop" => desktop(path, &super::openwith::data_dirs()),
        #[cfg(windows)]
        "lnk" => super::app_icon_win::shortcut(path),
        _ => None,
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::io::Cursor;

    /// 1 辺が `side` の PNG の先頭（画面には出さないので、中身は無い）
    pub(crate) fn png(side: u32) -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0DIHDR".to_vec();
        b.extend_from_slice(&side.to_be_bytes());
        b.extend_from_slice(&side.to_be_bytes());
        b.extend_from_slice(&[8, 6, 0, 0, 0]);
        b
    }

    #[test]
    fn source_stays_inside_the_file_and_the_budget() {
        let mut s = Source::new(Cursor::new(vec![7u8; 10])).unwrap();
        assert_eq!(s.bytes(8, 2), Some(vec![7, 7]));
        assert_eq!(s.bytes(9, 2), None);
        assert_eq!(s.bytes(u64::MAX, 2), None);
        assert_eq!(s.bytes(0, usize::MAX), None);
        s.left = 1;
        assert_eq!(s.bytes(0, 2), None);
    }

    #[test]
    fn encodes_base64() {
        assert_eq!(encode_url("a/b", b""), "data:a/b;base64,");
        assert_eq!(encode_url("a/b", b"f"), "data:a/b;base64,Zg==");
        assert_eq!(encode_url("a/b", b"fo"), "data:a/b;base64,Zm8=");
        assert_eq!(encode_url("a/b", b"foobar"), "data:a/b;base64,Zm9vYmFy");
    }

    #[test]
    fn takes_pictures_of_a_reasonable_size_only() {
        assert!(data_url(&png(256)).unwrap().starts_with("data:image/png;base64,"));
        assert_eq!(data_url(&png(100_000)), None);
        assert_eq!(data_url(&png(0)), None);
        assert!(data_url(b"<?xml version=\"1.0\"?>\n<svg/>").unwrap().starts_with("data:image/svg+xml;base64,"));
        assert_eq!(data_url(b"\x03\x00\x08\x00 binary xml"), None);
        assert_eq!(data_url(b"text"), None);
    }

    #[test]
    fn reads_the_icon_of_a_desktop_entry() {
        assert_eq!(desktop_icon_name("[Desktop Entry]\nName=A\nIcon = app \n"), Some("app"));
        assert_eq!(desktop_icon_name("[Desktop Action x]\nIcon=no\n[Desktop Entry]\nIcon[ja]=no\n"), None);

        let t = tempfile::tempdir().unwrap();
        let data = t.path().join("share");
        let icons = data.join("icons/hicolor/256x256/apps");
        std::fs::create_dir_all(&icons).unwrap();
        std::fs::write(icons.join("fx-test.png"), png(256)).unwrap();
        let entry = t.path().join("a.desktop");
        std::fs::write(&entry, "[Desktop Entry]\nIcon=fx-test\n").unwrap();
        assert_eq!(desktop(&entry, std::slice::from_ref(&data)), data_url(&png(256)));
        // 絶対パス
        std::fs::write(&entry, format!("[Desktop Entry]\nIcon={}\n", icons.join("fx-test.png").display())).unwrap();
        assert_eq!(desktop(&entry, &[]), data_url(&png(256)));
        // 無いもの・相対パス
        std::fs::write(&entry, "[Desktop Entry]\nIcon=no-such-icon\n").unwrap();
        assert_eq!(desktop(&entry, std::slice::from_ref(&data)), None);
        std::fs::write(&entry, "[Desktop Entry]\nIcon=../x.png\n").unwrap();
        assert_eq!(desktop(&entry, std::slice::from_ref(&data)), None);
    }

    #[test]
    fn other_files_and_folders_have_no_app_icon() {
        let t = tempfile::tempdir().unwrap();
        let file = t.path().join("a.txt");
        std::fs::write(&file, "x").unwrap();
        assert_eq!(app_icon(&file), None);
        let dir = t.path().join("a.apk");
        std::fs::create_dir(&dir).unwrap();
        assert_eq!(app_icon(&dir), None);
        assert_eq!(app_icon(&t.path().join("missing.exe")), None);
    }
}
