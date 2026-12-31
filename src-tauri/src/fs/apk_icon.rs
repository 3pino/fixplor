//! APK のランチャーのアイコン。`AndroidManifest.xml`（バイナリの XML）が指すリソースを、`resources.arsc` で画面の密度ごとのファイルにして、
//! いちばん密度の高い画像を取る。XML のアイコン（アダプティブ）は描かないので、画像を持たない APK は、一覧のアイコンのまま。
//! zip の中は、要る項目だけを読む。リソースの表は、圧縮されていなければ、要る部分だけを読む。

use super::app_icon::{data_url, u16_at, u32_at, Source, MAX_IMAGE};
use std::collections::HashSet;
use std::io::{Read, Seek};

/// zip の目次・マニフェスト・リソースの表の大きさの上限
const MAX_DIRECTORY: usize = 16 << 20;
const MAX_MANIFEST: usize = 4 << 20;
const MAX_TABLE: usize = 64 << 20;
/// リソースの表でたどる塊の数の上限
const MAX_CHUNKS: u32 = 100_000;
/// 画像として読んでみるファイルの数
const MAX_TRIES: usize = 8;

/// `android:icon` と `android:roundIcon`
const ATTR_ICON: u32 = 0x0101_0002;
const ATTR_ROUND_ICON: u32 = 0x0101_052C;

const TYPE_REFERENCE: u8 = 0x01;
const TYPE_STRING: u8 = 0x03;
const TYPE_DYNAMIC_REFERENCE: u8 = 0x07;

pub(super) fn icon<R: Read + Seek>(source: &mut Source<R>) -> Option<String> {
    let directory = central_directory(source)?;
    let manifest = content(source, &find(&directory, b"AndroidManifest.xml")?, MAX_MANIFEST)?;
    let ids = manifest_icons(&manifest)?;
    let table = Table::open(source, &find(&directory, b"resources.arsc")?)?;
    let mut walk = Walk { seen: HashSet::new(), chunks: 0, files: Vec::new() };
    for id in ids {
        walk.files.clear();
        resolve(source, &table, id, 0, &mut walk);
        // 言語の指定が無いもの、密度の高いものから
        walk.files.sort_by_key(|f| std::cmp::Reverse((f.0, f.1)));
        for (_, _, name) in walk.files.iter().filter(|f| !f.2.ends_with(b".xml")).take(MAX_TRIES) {
            let url = find(&directory, name).and_then(|e| content(source, &e, MAX_IMAGE)).and_then(|b| data_url(&b));
            if url.is_some() {
                return url;
            }
        }
    }
    None
}

// ---- zip ----

struct Member {
    method: u16,
    packed: usize,
    size: usize,
    offset: u64,
}

/// zip の目次（central directory）
fn central_directory<R: Read + Seek>(source: &mut Source<R>) -> Option<Vec<u8>> {
    // 末尾の記録は 22 バイトで、後ろに 65535 バイトまでのコメントが付く
    let len = source.len().min(22 + 0xFFFF) as usize;
    let tail = source.bytes(source.len() - len as u64, len)?;
    let end = (0..=len.checked_sub(22)?).rev().find(|&i| tail[i..].starts_with(b"PK\x05\x06"))?;
    let (size, offset) = (u32_at(&tail, end + 12)? as usize, u32_at(&tail, end + 16)?);
    if size > MAX_DIRECTORY {
        return None;
    }
    source.bytes(u64::from(offset), size)
}

fn find(directory: &[u8], name: &[u8]) -> Option<Member> {
    let mut at = 0;
    loop {
        let head = directory.get(at..at + 46)?;
        if !head.starts_with(b"PK\x01\x02") {
            return None;
        }
        let name_len = usize::from(u16_at(head, 28)?);
        if directory.get(at + 46..at + 46 + name_len)? == name {
            return Some(Member { method: u16_at(head, 10)?, packed: u32_at(head, 20)? as usize, size: u32_at(head, 24)? as usize, offset: u64::from(u32_at(head, 42)?) });
        }
        at += 46 + name_len + usize::from(u16_at(head, 30)?) + usize::from(u16_at(head, 32)?);
    }
}

/// 項目の中身が始まる位置
fn data_start<R: Read + Seek>(source: &mut Source<R>, member: &Member) -> Option<u64> {
    let head = source.bytes(member.offset, 30)?;
    if !head.starts_with(b"PK\x03\x04") {
        return None;
    }
    Some(member.offset + 30 + u64::from(u16_at(&head, 26)?) + u64::from(u16_at(&head, 28)?))
}

fn content<R: Read + Seek>(source: &mut Source<R>, member: &Member, max: usize) -> Option<Vec<u8>> {
    if member.size > max || member.packed > max {
        return None;
    }
    let start = data_start(source, member)?;
    let raw = source.bytes(start, member.packed)?;
    match member.method {
        0 => Some(raw),
        8 => {
            let mut out = Vec::new();
            flate2::read::DeflateDecoder::new(raw.as_slice()).take(max as u64 + 1).read_to_end(&mut out).ok()?;
            (out.len() <= max).then_some(out)
        }
        _ => None,
    }
}

// ---- 文字列の表（マニフェストとリソースの表で同じ形） ----

/// `pool` から始まる文字列の表の、`index` 番目。`read` は、位置と長さのとおりに読む（全部は読めなければ None）
fn string(read: &mut dyn FnMut(u64, usize) -> Option<Vec<u8>>, pool: u64, index: u32) -> Option<Vec<u8>> {
    const MAX_NAME: usize = 1024;
    let head = read(pool, 28)?;
    if u16_at(&head, 0)? != 0x0001 || index >= u32_at(&head, 8)? {
        return None;
    }
    let (header, size) = (u64::from(u16_at(&head, 2)?), u64::from(u32_at(&head, 4)?));
    let utf8 = u32_at(&head, 16)? & 0x100 != 0;
    let strings = u64::from(u32_at(&head, 20)?);
    let offset = u64::from(u32_at(&read(pool + header + u64::from(index) * 4, 4)?, 0)?);
    let at = strings + offset;
    let len = usize::try_from(size.checked_sub(at)?).ok()?.min(MAX_NAME + 8);
    let b = read(pool + at, len)?;
    if utf8 {
        // 文字の数（使わない）と、バイトの数
        let mut p = if *b.first()? & 0x80 != 0 { 2 } else { 1 };
        let mut n = usize::from(*b.get(p)?);
        p += 1;
        if n & 0x80 != 0 {
            n = ((n & 0x7F) << 8) | usize::from(*b.get(p)?);
            p += 1;
        }
        b.get(p..p.checked_add(n)?).map(<[u8]>::to_vec)
    } else {
        let mut n = usize::from(u16_at(&b, 0)?);
        let mut p = 2_usize;
        if n & 0x8000 != 0 {
            n = ((n & 0x7FFF) << 16) | usize::from(u16_at(&b, 2)?);
            p = 4;
        }
        let units = b.get(p..p.checked_add(n.checked_mul(2)?)?)?;
        let text: Vec<u16> = units.as_chunks::<2>().0.iter().map(|&u| u16::from_le_bytes(u)).collect();
        Some(String::from_utf16_lossy(&text).into_bytes())
    }
}

// ---- AndroidManifest.xml ----

/// `<application>` の `android:icon` と `android:roundIcon` のリソースの番号
fn manifest_icons(xml: &[u8]) -> Option<Vec<u32>> {
    if u16_at(xml, 0)? != 0x0003 {
        return None;
    }
    let mut read = |at: u64, len: usize| -> Option<Vec<u8>> { xml.get(usize::try_from(at).ok()?..)?.get(..len).map(<[u8]>::to_vec) };
    let (mut pool, mut names) = (None, &[][..]);
    let mut at = usize::from(u16_at(xml, 2)?);
    while let (Some(kind), Some(header), Some(size)) = (u16_at(xml, at), u16_at(xml, at + 2), u32_at(xml, at + 4)) {
        let (header, size) = (usize::from(header), size as usize);
        if size < 8 || header > size {
            break;
        }
        let chunk = xml.get(at..at.checked_add(size)?)?;
        match kind {
            0x0001 => pool = Some(at as u64),
            // 属性の名前（文字列の番号の順）のリソースの番号
            0x0180 => names = &chunk[header..],
            0x0102 => {
                let element = &chunk[header..];
                if string(&mut read, pool?, u32_at(element, 4)?).as_deref() == Some(b"application".as_slice()) {
                    let (start, step) = (usize::from(u16_at(element, 8)?), usize::from(u16_at(element, 10)?));
                    let count = usize::from(u16_at(element, 12)?).min(256);
                    let (mut icon, mut round) = (None, None);
                    for i in 0..count {
                        let a = element.get(start + i * step..)?.get(..20)?;
                        let name = (u32_at(a, 4)? as usize).checked_mul(4).and_then(|p| u32_at(names, p));
                        if a[15] == TYPE_REFERENCE {
                            match name {
                                Some(ATTR_ICON) => icon = Some(u32_at(a, 16)?),
                                Some(ATTR_ROUND_ICON) => round = Some(u32_at(a, 16)?),
                                _ => {}
                            }
                        }
                    }
                    return Some(icon.into_iter().chain(round).collect());
                }
            }
            _ => {}
        }
        at += size;
    }
    None
}

// ---- resources.arsc ----

/// リソースの表。圧縮されていなければ、ファイルから部分ごとに読む
enum Table {
    Stored { start: u64, len: u64 },
    Unpacked(Vec<u8>),
}

impl Table {
    fn open<R: Read + Seek>(source: &mut Source<R>, member: &Member) -> Option<Self> {
        if member.method == 0 {
            (member.size <= MAX_TABLE).then_some(())?;
            Some(Table::Stored { start: data_start(source, member)?, len: member.size as u64 })
        } else {
            content(source, member, MAX_TABLE).map(Table::Unpacked)
        }
    }

    fn len(&self) -> u64 {
        match self {
            Table::Stored { len, .. } => *len,
            Table::Unpacked(b) => b.len() as u64,
        }
    }

    fn read<R: Read + Seek>(&self, source: &mut Source<R>, at: u64, len: usize) -> Option<Vec<u8>> {
        if at.checked_add(len as u64)? > self.len() {
            return None;
        }
        match self {
            Table::Stored { start, .. } => source.bytes(start + at, len),
            Table::Unpacked(b) => b.get(at as usize..at as usize + len).map(<[u8]>::to_vec),
        }
    }
}

struct Walk {
    /// たどったリソースの番号（参照の循環と、同じものの繰り返しを止める）
    seen: HashSet<u32>,
    chunks: u32,
    /// (言語の指定が無いか, 密度, zip の中の名前)
    files: Vec<(bool, u16, Vec<u8>)>,
}

/// 塊の先頭: (種類, ヘッダーの大きさ, 全体の大きさ)
fn chunk<R: Read + Seek>(source: &mut Source<R>, table: &Table, at: u64, walk: &mut Walk) -> Option<(u16, u64, u64)> {
    walk.chunks += 1;
    if walk.chunks > MAX_CHUNKS {
        return None;
    }
    let h = table.read(source, at, 8)?;
    let size = u64::from(u32_at(&h, 4)?);
    (size >= 8).then_some(())?;
    Some((u16_at(&h, 0)?, u64::from(u16_at(&h, 2)?), size))
}

/// リソース `id` の、設定（密度など）ごとのファイルを集める
fn resolve<R: Read + Seek>(source: &mut Source<R>, table: &Table, id: u32, depth: u8, walk: &mut Walk) -> Option<()> {
    if depth > 4 || !walk.seen.insert(id) {
        return None;
    }
    let (package, type_id, entry) = (id >> 24, (id >> 16) as u8, id & 0xFFFF);
    let mut at = u64::from(u16_at(&table.read(source, 0, 12)?, 2)?);
    let mut strings = None;
    let mut values = Vec::new();
    while let Some((kind, header, size)) = chunk(source, table, at, walk) {
        if kind == 0x0001 && strings.is_none() {
            strings = Some(at);
        } else if kind == 0x0200 && u32_at(&table.read(source, at + 8, 4)?, 0)? == package {
            let mut sub = at + header;
            while sub + 8 <= at + size {
                let Some((kind, header, size)) = chunk(source, table, sub, walk) else { break };
                if kind == 0x0201 {
                    values.extend(value(source, table, sub, header, size, type_id, entry));
                }
                sub += size;
            }
        }
        at += size;
    }
    for (kind, data, any_language, density) in values {
        match kind {
            TYPE_STRING => {
                let mut read = |at: u64, len: usize| table.read(source, at, len);
                if let Some(name) = string(&mut read, strings?, data) {
                    walk.files.push((any_language, density, name));
                }
            }
            TYPE_REFERENCE | TYPE_DYNAMIC_REFERENCE => {
                resolve(source, table, data, depth + 1, walk);
            }
            _ => {}
        }
    }
    Some(())
}

/// 型の塊（1 つの設定の値の表）の `entry` 番目: (値の種類, 値, 言語の指定が無いか, 密度)
fn value<R: Read + Seek>(source: &mut Source<R>, table: &Table, at: u64, header: u64, size: u64, type_id: u8, entry: u32) -> Option<(u8, u32, bool, u16)> {
    let h = table.read(source, at, usize::try_from(header).ok()?.min(128))?;
    if *h.get(8)? != type_id {
        return None;
    }
    let flags = *h.get(9)?;
    let count = u32_at(&h, 12)?;
    let start = u64::from(u32_at(&h, 16)?);
    // 設定（ResTable_config）: 言語は 8、密度は 14 バイト目
    let config = u32_at(&h, 20)?;
    let any_language = config < 12 || u16_at(&h, 28)? == 0;
    // anydpi と nodpi（XML など）は、後回し
    let density = if config < 16 { 0 } else { u16_at(&h, 34)? };
    let density = if density >= 0xFFFE { 0 } else { density };
    let offsets = at + header;
    let offset = if flags & 0x01 != 0 {
        // 疎な表: (番号, 位置 / 4) の並び
        let list = table.read(source, offsets, usize::try_from(count.min(0x1_0000)).ok()? * 4)?;
        let found = list.as_chunks::<4>().0.iter().find(|e| u16_at(*e, 0).map(u32::from) == Some(entry))?;
        u64::from(u16_at(found, 2)?) * 4
    } else if entry >= count {
        return None;
    } else if flags & 0x02 != 0 {
        let v = u16_at(&table.read(source, offsets + u64::from(entry) * 2, 2)?, 0)?;
        (v != 0xFFFF).then_some(u64::from(v) * 4)?
    } else {
        let v = u32_at(&table.read(source, offsets + u64::from(entry) * 4, 4)?, 0)?;
        (v != u32::MAX).then_some(u64::from(v))?
    };
    let entry_at = start.checked_add(offset)?;
    if entry_at + 8 > size {
        return None;
    }
    let e = table.read(source, at + entry_at, 8)?;
    let flags = u16_at(&e, 2)?;
    if flags & 0x0008 != 0 {
        // 詰めた形: 種類は印の上の 8 ビット、値は 4 バイト目
        Some(((flags >> 8) as u8, u32_at(&e, 4)?, any_language, density))
    } else if flags & 0x0001 != 0 {
        None
    } else {
        let v = table.read(source, at + entry_at + u64::from(u16_at(&e, 0)?), 8)?;
        Some((*v.get(3)?, u32_at(&v, 4)?, any_language, density))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// aapt2 で作った APK（`fixtures/icon.apk`。作り方は `fixtures/README.md`）
    const APK: &[u8] = include_bytes!("fixtures/icon.apk");

    fn read(bytes: &[u8]) -> Option<String> {
        icon(&mut Source::new(Cursor::new(bytes))?)
    }

    #[test]
    fn takes_the_densest_picture_of_the_manifest_icon() {
        assert_eq!(read(APK), data_url(include_bytes!("fixtures/icon-xxxhdpi.png")));
    }

    #[test]
    fn reads_compressed_entries_and_compact_tables() {
        let picture = data_url(include_bytes!("fixtures/icon-xxxhdpi.png"));
        assert_eq!(read(include_bytes!("fixtures/icon-deflated.apk")), picture);
        assert_eq!(read(include_bytes!("fixtures/icon-compact.apk")), picture);
    }

    #[test]
    fn damaged_files_do_not_panic() {
        assert_eq!(read(b""), None);
        assert_eq!(read(b"PK\x05\x06"), None);
        for end in (0..APK.len()).step_by(7) {
            let _ = read(&APK[..end]);
        }
        for at in 0..APK.len() {
            for byte in [0x00, 0x7F, 0xFF] {
                let mut b = APK.to_vec();
                b[at] = byte;
                let _ = read(&b);
            }
        }
    }
}
