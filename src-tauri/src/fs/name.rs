//! 画面とやり取りする名前・パス。UTF-8 の名前はそのまま。UTF-8 でない部分（Linux などの任意のバイト列・Windows の対になって
//! いないサロゲート）は、1 つずつ私用領域の文字にして運ぶ。往復で元に戻り、2 つの名前が同じ文字列になることは無い。
//! **操作には、この文字列だけを使う**。読める形（Shift_JIS などの推定）は、表示・検索と、バイトを書けない相手に名前を書き直す
//! ときに使う（`shown`。画面は `explorer-kit` の `names.ts`）。
//!
//! - バイト `b` → U+10FE00 + b。UTF-8 として読めないバイトと、その名前の `\`（区切りと取り違えるため。Shift_JIS の 2 バイト目に来る）
//! - サロゲート `u`（0xD800〜0xDFFF）→ U+10E800 + (u - 0xD800)
//! - この範囲の文字を持つ本物の名前は、その文字も同じ形にして運ぶ
//!
//! U+FFFD へ置き換える変換（`to_string_lossy`）は、パスには使わない（別のファイルを指してしまう）。

use encoding_rs::{Encoding, EUC_JP, SHIFT_JIS};
use std::borrow::Cow;
use std::ffi::{OsStr, OsString};

const BYTE_BASE: u32 = 0x10FE00;
const UNIT_BASE: u32 = 0x10E800;

fn is_byte(c: char) -> bool {
    (BYTE_BASE..BYTE_BASE + 0x100).contains(&(c as u32))
}

fn is_unit(c: char) -> bool {
    (UNIT_BASE..UNIT_BASE + 0x800).contains(&(c as u32))
}

fn reserved(c: char) -> bool {
    is_byte(c) || is_unit(c)
}

fn byte_char(b: u8) -> char {
    char::from_u32(BYTE_BASE + u32::from(b)).expect("a private use character")
}

fn unit_char(u: u16) -> char {
    char::from_u32(UNIT_BASE + u32::from(u - 0xD800)).expect("a private use character")
}

/// もとの名前が UTF-8 でない（文字列に、置き換えた文字がある）か
pub fn is_escaped(s: &str) -> bool {
    // この範囲の文字は、UTF-8 では 0xF4 で始まる
    s.as_bytes().contains(&0xF4) && s.chars().any(reserved)
}

/// バイト列のパス（区切りは `/`）→ 文字列
pub fn from_bytes(path: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(path) {
        if !is_escaped(s) {
            return s.to_owned();
        }
    }
    let mut out = String::with_capacity(path.len() * 2);
    for (i, part) in path.split(|&b| b == b'/').enumerate() {
        if i > 0 {
            out.push('/');
        }
        match std::str::from_utf8(part) {
            Ok(s) if !is_escaped(s) => out.push_str(s),
            _ => {
                for chunk in part.utf8_chunks() {
                    for c in chunk.valid().chars() {
                        if c == '\\' || reserved(c) {
                            out.extend(c.encode_utf8(&mut [0; 4]).bytes().map(byte_char));
                        } else {
                            out.push(c);
                        }
                    }
                    out.extend(chunk.invalid().iter().copied().map(byte_char));
                }
            }
        }
    }
    out
}

/// 文字列 → バイト列。バイト列の名前に戻せない文字（サロゲートの印・使わないはずのバイトの印）があれば None
pub fn to_bytes(wire: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(wire.len());
    for c in wire.chars() {
        if is_byte(c) {
            let b = (c as u32 - BYTE_BASE) as u8;
            // ASCII は `\` だけ。`/`・`.`・NUL を、印から作らせない
            if b < 0x80 && b != b'\\' {
                return None;
            }
            out.push(b);
        } else if is_unit(c) {
            return None;
        } else {
            out.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
        }
    }
    Some(out)
}

/// UTF-16 のパス（Windows）→ 文字列
#[cfg_attr(not(windows), allow(dead_code))]
pub fn from_wide(path: &[u16]) -> String {
    let mut out = String::with_capacity(path.len());
    for c in char::decode_utf16(path.iter().copied()) {
        match c {
            Ok(c) if reserved(c) => out.extend(c.encode_utf16(&mut [0; 2]).iter().map(|&u| unit_char(u))),
            Ok(c) => out.push(c),
            Err(e) => out.push(unit_char(e.unpaired_surrogate())),
        }
    }
    out
}

/// 文字列 → UTF-16（Windows）。バイトの印があれば None
#[cfg_attr(not(windows), allow(dead_code))]
pub fn to_wide(wire: &str) -> Option<Vec<u16>> {
    let mut out = Vec::with_capacity(wire.len());
    for c in wire.chars() {
        if is_unit(c) {
            out.push(0xD800 + (c as u32 - UNIT_BASE) as u16);
        } else if is_byte(c) {
            return None;
        } else {
            out.extend_from_slice(c.encode_utf16(&mut [0; 2]));
        }
    }
    Some(out)
}

/// OS の名前・パス → 画面へ渡す文字列
#[cfg(unix)]
pub fn wire(os: impl AsRef<OsStr>) -> String {
    use std::os::unix::ffi::OsStrExt;
    from_bytes(os.as_ref().as_bytes())
}

/// OS の名前・パス → 画面へ渡す文字列
#[cfg(windows)]
pub fn wire(os: impl AsRef<OsStr>) -> String {
    use std::os::windows::ffi::OsStrExt;
    match os.as_ref().to_str() {
        Some(s) if !is_escaped(s) => s.to_owned(),
        _ => from_wide(&os.as_ref().encode_wide().collect::<Vec<_>>()),
    }
}

/// 画面から来た文字列 → OS の名前・パス。この OS の名前にできなければ None
#[cfg(unix)]
pub fn os(wire: &str) -> Option<OsString> {
    use std::os::unix::ffi::OsStringExt;
    to_bytes(wire).map(OsString::from_vec)
}

/// 画面から来た文字列 → OS の名前・パス。この OS の名前にできなければ None
#[cfg(windows)]
pub fn os(wire: &str) -> Option<OsString> {
    use std::os::windows::ffi::OsStringExt;
    to_wide(wire).map(|w| OsString::from_wide(&w))
}

/// 段ごとに、その文字コードで読めれば読む（読めない段はそのまま）
fn read_as(wire: &str, encoding: &'static Encoding) -> String {
    wire.split('/')
        .map(|part| {
            if !is_escaped(part) {
                return Cow::Borrowed(part);
            }
            let read = to_bytes(part).and_then(|bytes| encoding.decode_without_bom_handling_and_without_replacement(&bytes).map(Cow::into_owned));
            read.map_or(Cow::Borrowed(part), Cow::Owned)
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// 段ごとに、合いそうな方で読む（半角カナが少ない方。親と子で文字コードが違うパスのため）
fn read_each(wire: &str) -> String {
    let half_kana = |s: &str| s.chars().filter(|&c| is_half_kana(c)).count();
    wire.split('/')
        .map(|part| [EUC_JP, SHIFT_JIS].into_iter().map(|e| read_as(part, e)).filter(|read| read != part).min_by_key(|read| half_kana(read)).unwrap_or_else(|| part.to_owned()))
        .collect::<Vec<_>>()
        .join("/")
}

/// 検索の語と比べる、日本語としての読み（UTF-8 でない名前だけ。Shift_JIS と EUC-JP）
pub fn readings(wire: &str) -> Vec<String> {
    if !is_escaped(wire) {
        return Vec::new();
    }
    let mut out: Vec<String> = [read_as(wire, SHIFT_JIS), read_as(wire, EUC_JP), read_each(wire)].into_iter().filter(|read| read != wire).collect();
    out.dedup();
    out
}

/// `needle`（小文字）を含むか。UTF-8 でない名前は、日本語としての読みでも比べる
pub fn matches(wire: &str, needle: &str) -> bool {
    wire.to_lowercase().contains(needle) || readings(wire).iter().any(|read| read.to_lowercase().contains(needle))
}

fn is_half_kana(c: char) -> bool {
    ('\u{FF61}'..='\u{FF9F}').contains(&c)
}

/// 制御文字と私用領域を含むものは、読めたことにしない
fn not_text(c: char) -> bool {
    c <= '\u{1F}' || ('\u{7F}'..='\u{9F}').contains(&c) || ('\u{E000}'..='\u{F8FF}').contains(&c)
}

/// 英数字の他が、語として書かれた半角カタカナか（濁点・小書きの仮名が、立ちうる所にだけある）
fn is_kana_name(text: &str) -> bool {
    let kana_letter = |c: char| ('\u{FF66}'..='\u{FF9F}').contains(&c);
    let mut prev = ' ';
    let mut kana = false;
    for c in text.chars() {
        if c > '\u{7F}' {
            if !kana_letter(c)
                || (c == 'ﾞ' && !"ｳｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾊﾋﾌﾍﾎﾜｦ".contains(prev))
                || (c == 'ﾟ' && !"ﾊﾋﾌﾍﾎ".contains(prev))
                || ("ｧｨｩｪｫｬｭｮｯｰ".contains(c) && !kana_letter(prev))
                // No word lengthens a long vowel, a small tsu or an n
                || (c == 'ｰ' && "ｰｯﾝ".contains(prev))
                || ("ｬｭｮ".contains(c) && !"ｷｼﾁﾆﾋﾐﾘﾞﾟﾌﾃ".contains(prev))
            {
                return false;
            }
            kana = true;
        }
        prev = c;
    }
    kana
}

/// カタカナ語の形: 濁点・半濁点・長音が 2 つ以上、または拗音
fn looks_kana(text: &str) -> bool {
    text.chars().filter(|&c| matches!(c, 'ﾞ' | 'ﾟ' | 'ｰ')).count() >= 2
        || text.chars().zip(text.chars().skip(1)).any(|(a, b)| ("ｷｼﾁﾆﾋﾐﾘ".contains(a) && "ｬｭｮ".contains(b)) || ("ﾌﾃ".contains(a) && "ｧｨｪｫ".contains(b)))
}

/// EUC-JP として読むと、第 2 水準の漢字（名前にはめったに使わない）がある
fn has_rare_kanji(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            0..=0x7F => i += 1,
            0x8F => i += 3,
            0xD0.. => return true,
            _ => i += 2,
        }
    }
    false
}

/// 日本語（EUC-JP か Shift_JIS）として読む。どちらでも読めなければ None。半角カナが少ない方。ただし、Shift_JIS で読むと
/// カタカナ語の形になるもの（または EUC-JP では第 2 水準の漢字になるカナの名前）は Shift_JIS
pub fn japanese(bytes: &[u8]) -> Option<(String, &'static Encoding)> {
    let mut reads: Vec<(String, &'static Encoding)> = [EUC_JP, SHIFT_JIS]
        .into_iter()
        .filter_map(|e| e.decode_without_bom_handling_and_without_replacement(bytes).map(|text| (text.into_owned(), e)))
        .filter(|(text, _)| !text.chars().any(not_text))
        .collect();
    let kana = reads.iter().position(|(text, e)| *e == SHIFT_JIS && is_kana_name(text) && (looks_kana(text) || has_rare_kanji(bytes)));
    let best = kana.or_else(|| (0..reads.len()).min_by_key(|&i| reads[i].0.chars().filter(|&c| is_half_kana(c)).count()))?;
    Some(reads.swap_remove(best))
}

/// 画面が出すのと同じ読み（`explorer-kit` の `names.ts` の `shownName` と同じ仕様。同じ例で試験する）。バイトを書けない相手に
/// 名前を書き直すときに使う。読めないバイトは U+FFFD
pub fn shown(wire: &str) -> String {
    if !is_escaped(wire) {
        return wire.to_owned();
    }
    wire.split('/')
        .map(|part| {
            if !is_escaped(part) {
                return part.to_owned();
            }
            to_bytes(part)
                .and_then(|bytes| japanese(&bytes))
                .map_or_else(|| part.chars().map(|c| if reserved(c) { '\u{FFFD}' } else { c }).collect(), |(text, _)| text)
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// `name`。使われていれば、同じフォルダへのコピーと同じ形（`名前 copy.ext`・`名前 copy 2.ext`）
pub fn free_name(name: &str, is_dir: bool, taken: impl Fn(&str) -> bool) -> String {
    if !taken(name) {
        return name.to_owned();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if !is_dir && dot > 0 => name.split_at(dot),
        _ => (name, ""),
    };
    (1u32..).map(|n| if n == 1 { format!("{stem} copy{ext}") } else { format!("{stem} copy {n}{ext}") }).find(|c| !taken(c)).expect("a free name")
}

/// 日本語の語を、UTF-8 と、Shift_JIS・EUC-JP のバイト列のどれにも当てる正規表現（`fd` 用）。ASCII だけの語は None
/// （ASCII の文字は、どの文字コードでも同じバイトなので、そのまま当たる）
pub fn search_pattern(text: &str) -> Option<String> {
    if text.is_ascii() {
        return None;
    }
    let mut literal = String::new();
    for c in text.chars() {
        if r"\.+*?()|[]{}^$#&-~".contains(c) {
            literal.push('\\');
        }
        literal.push(c);
    }
    let mut any = vec![literal];
    for encoding in [SHIFT_JIS, EUC_JP] {
        let (bytes, _, unmappable) = encoding.encode(text);
        if !unmappable {
            // バイトは大文字・小文字をそろえない（2 バイト目の ASCII の範囲は、別の文字になる）
            let bytes: String = bytes.iter().map(|b| format!("\\x{b:02X}")).collect();
            any.push(format!("(?-ui:{bytes})"));
        }
    }
    Some(format!("(?:{})", any.join("|")))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 「テスト.txt」
    pub const SJIS: &[u8] = b"\x83e\x83X\x83g.txt";
    pub const EUC: &[u8] = b"\xa5\xc6\xa5\xb9\xa5\xc8.txt";

    fn round(bytes: &[u8]) -> String {
        let wire = from_bytes(bytes);
        assert_eq!(to_bytes(&wire).as_deref(), Some(bytes), "{bytes:?}");
        wire
    }

    #[test]
    fn utf8_names_are_unchanged() {
        for name in ["a.txt", "テスト.txt", "a\\b", "\u{FFFD}", "%83e", "\u{F8FF}", "/home/me/日本 語", ""] {
            assert_eq!(round(name.as_bytes()), name);
            assert!(!is_escaped(name));
        }
    }

    #[test]
    fn other_names_come_back_byte_for_byte() {
        for name in [SJIS, EUC, b"caf\xe9", b"\xff\xfe", b"a\x80b", b"\x95\x5c.txt", b"\xed\xa0\x80", b"\xe3\x81", b"/a/\x83e/b\\c/\xff"] {
            assert!(is_escaped(&round(name)), "{name:?}");
        }
        // すべてのバイト（`/` と NUL 以外）
        let all: Vec<u8> = (1..=255).filter(|&b| b != b'/').collect();
        round(&all);
    }

    #[test]
    fn different_names_give_different_strings() {
        let literal = from_bytes(SJIS);
        // 置き換えた形と同じ文字を名前に持つファイルも、別の文字列になる
        let pretender = round(literal.as_bytes());
        assert_ne!(pretender, literal);
        let names: Vec<String> = [&b"\x83e.txt"[..], b"\x84e.txt", "\u{FFFD}e.txt".as_bytes()].iter().map(|n| round(n)).collect();
        assert_eq!(names.iter().collect::<std::collections::HashSet<_>>().len(), 3);
    }

    #[test]
    fn a_backslash_is_escaped_only_in_a_name_that_is_not_utf8() {
        // 「表」は Shift_JIS で 95 5C
        let wire = round(b"/dir\\x/\x95\x5c");
        assert!(wire.starts_with("/dir\\x/"));
        assert!(!wire["/dir\\x/".len()..].contains('\\'));
    }

    #[test]
    fn marks_cannot_make_separators_or_dots() {
        for b in [0u8, b'/', b'.', b'a'] {
            assert_eq!(to_bytes(&byte_char(b).to_string()), None);
        }
        assert_eq!(to_bytes(&unit_char(0xD800).to_string()), None);
        assert_eq!(to_wide(&byte_char(0x83).to_string()), None);
    }

    #[test]
    fn unpaired_surrogates_come_back() {
        let pretender: Vec<u16> = byte_char(0x83).encode_utf16(&mut [0; 2]).to_vec();
        let own: Vec<u16> = unit_char(0xD800).encode_utf16(&mut [0; 2]).to_vec();
        let normal: Vec<u16> = "C:\\a\\😀".encode_utf16().collect();
        for name in [vec![0x61, 0xD800], vec![0xDC00, 0x61], vec![0xD800, 0x61, 0xDC00], pretender.clone(), own.clone(), normal.clone()] {
            let wire = from_wide(&name);
            assert_eq!(to_wide(&wire), Some(name));
        }
        assert_eq!(from_wide(&normal), "C:\\a\\😀");
        assert_ne!(from_wide(&own), from_wide(&[0xD800]));
        assert_ne!(from_wide(&[0x61, 0xD800]), from_wide(&[0x61, 0xD801]));
    }

    #[test]
    fn japanese_words_find_shift_jis_and_euc_jp_names() {
        for name in [SJIS, EUC] {
            let wire = from_bytes(name);
            assert!(matches(&wire, "テスト"), "{name:?}");
            assert!(matches(&wire, ".txt"));
            assert!(!matches(&wire, "別"));
        }
        // 親のフォルダが UTF-8 でも、段ごとに読む
        assert!(matches(&from_bytes(b"/\xe6\x97\xa5/\x83e\x83X\x83g"), "日/テスト"));
        // Shift_JIS のフォルダの中の EUC-JP
        assert!(matches(&from_bytes(&[b"/\x83e\x83X\x83g/", EUC].concat()), "テスト/テスト"));
        assert!(matches("テスト", "テス"));
    }

    #[test]
    fn shown_reads_names_as_the_screen_does() {
        // The same examples as `names.test.ts`
        let cases: Vec<(String, String)> = serde_json::from_str(include_str!("../../../packages/explorer-kit/src/test-support/name-readings.json")).unwrap();
        for (hex, text) in cases {
            let bytes: Vec<u8> = (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect();
            assert_eq!(shown(&from_bytes(&bytes)), text, "{hex}");
        }
        assert_eq!(shown("/a/日本/b\\c"), "/a/日本/b\\c");
        assert_eq!(shown(&format!("/x/{}", from_bytes(SJIS))), "/x/テスト.txt");
        assert_eq!(shown(&from_wide(&[0x61, 0xD800])), "a\u{FFFD}");
    }

    #[test]
    fn a_taken_name_gets_the_name_of_a_copy() {
        let taken = ["a.txt", "a copy.txt", "d.x", ".env"];
        let free = |name, dir| free_name(name, dir, |c| taken.contains(&c));
        assert_eq!([free("b.txt", false), free("a.txt", false), free("d.x", true), free(".env", false)], ["b.txt", "a copy 2.txt", "d.x copy", ".env copy"]);
    }

    #[test]
    fn the_pattern_for_fd_has_the_bytes_of_each_encoding() {
        assert_eq!(search_pattern("a.txt"), None);
        assert_eq!(search_pattern("テ.").unwrap(), r"(?:テ\.|(?-ui:\x83\x65\x2E)|(?-ui:\xA5\xC6\x2E))");
    }
}
