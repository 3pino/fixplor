//! Windows PE (.exe) ファイルの埋め込みアイコン（.rsrc の RT_GROUP_ICON / RT_ICON）を純 Rust で取り出す。
//! プラットフォーム非依存で、Linux / Windows / Android いずれでも使える。ヘッダー・リソースの表・使う 1 枚だけを読む。

use super::app_icon::{icon_image_url, u16_at, u32_at, Source, MAX_IMAGE};
use std::io::{Read, Seek};

const RT_ICON: u32 = 3;
const RT_GROUP_ICON: u32 = 14;
/// リソースの表の 1 つで読む項目の数の上限
const MAX_ENTRIES: usize = 1024;
/// 下の表をたどるとき、1 つの表で試す項目の数
const MAX_TRIES: usize = 8;

#[derive(Clone, Copy)]
struct Section {
    va: u32,
    vsize: u32,
    raw_ptr: u32,
    raw_size: u32,
}

fn rva_to_offset(sections: &[Section], rva: u32) -> Option<u64> {
    for s in sections {
        let span = s.vsize.max(s.raw_size);
        if rva >= s.va && rva < s.va.saturating_add(span) {
            let delta = rva - s.va;
            if delta < s.raw_size {
                return Some(u64::from(s.raw_ptr) + u64::from(delta));
            }
        }
    }
    None
}

struct Rsrc<'a, R> {
    source: &'a mut Source<R>,
    base: u64,
    sections: Vec<Section>,
}

impl<R: Read + Seek> Rsrc<'_, R> {
    /// 表の項目（番号・下の表かどうか・位置）
    fn entries(&mut self, rel: u64) -> Option<Vec<(u32, bool, u64)>> {
        let at = self.base.checked_add(rel)?;
        let head = self.source.bytes(at, 16)?;
        let total = (usize::from(u16_at(&head, 12)?) + usize::from(u16_at(&head, 14)?)).min(MAX_ENTRIES);
        let list = self.source.bytes(at + 16, total * 8)?;
        list.as_chunks::<8>()
            .0
            .iter()
            .map(|e| {
                let offset = u32_at(e, 4)?;
                Some((u32_at(e, 0)?, offset & 0x8000_0000 != 0, u64::from(offset & 0x7FFF_FFFF)))
            })
            .collect()
    }

    fn data(&mut self, rel: u64) -> Option<Vec<u8>> {
        let head = self.source.bytes(self.base.checked_add(rel)?, 8)?;
        let (rva, size) = (u32_at(&head, 0)?, u32_at(&head, 4)? as usize);
        if size > MAX_IMAGE {
            return None;
        }
        let at = rva_to_offset(&self.sections, rva)?;
        self.source.bytes(at, size)
    }

    /// 表の下で、最初に読める中身。`levels` は、さらに下りる段数（循環する表でも、ここで止まる）
    fn first_leaf(&mut self, rel: u64, levels: u8) -> Option<Vec<u8>> {
        for (_, is_dir, child) in self.entries(rel)?.into_iter().take(MAX_TRIES) {
            let found = if !is_dir {
                self.data(child)
            } else if levels > 0 {
                self.first_leaf(child, levels - 1)
            } else {
                None
            };
            if found.is_some() {
                return found;
            }
        }
        None
    }
}

/// PE ファイルから、いちばん解像度の高いアイコンを `data:` の URL として取り出す
pub(super) fn icon<R: Read + Seek>(source: &mut Source<R>) -> Option<String> {
    let dos = source.bytes(0, 64)?;
    if !dos.starts_with(b"MZ") {
        return None;
    }
    let pe = u64::from(u32_at(&dos, 0x3C)?);
    let head = source.bytes(pe, 24)?;
    if !head.starts_with(b"PE\0\0") {
        return None;
    }
    let count = usize::from(u16_at(&head, 6)?).min(96);
    let opt_size = usize::from(u16_at(&head, 20)?);
    let opt = source.bytes(pe + 24, opt_size)?;
    // DataDirectory の先頭は PE32 で +96、PE32+ で +112。Resource テーブルは index 2（+16）
    let rsrc_at = match u16_at(&opt, 0)? {
        0x10B => 96 + 16,
        0x20B => 112 + 16,
        _ => return None,
    };
    let (rsrc_rva, rsrc_size) = (u32_at(&opt, rsrc_at)?, u32_at(&opt, rsrc_at + 4)?);
    if rsrc_rva == 0 || rsrc_size == 0 {
        return None;
    }
    let table = source.bytes(pe + 24 + opt_size as u64, count * 40)?;
    let sections = table
        .as_chunks::<40>()
        .0
        .iter()
        .map(|s| Some(Section { vsize: u32_at(s, 8)?, va: u32_at(s, 12)?, raw_size: u32_at(s, 16)?, raw_ptr: u32_at(s, 20)? }))
        .collect::<Option<Vec<_>>>()?;

    let base = rva_to_offset(&sections, rsrc_rva)?;
    let mut rsrc = Rsrc { source, base, sections };
    let types = rsrc.entries(0)?;
    let of_type = |id: u32| types.iter().find(|&&(t, is_dir, _)| is_dir && t == id).map(|&(_, _, rel)| rel);
    let (group_type, icon_type) = (of_type(RT_GROUP_ICON)?, of_type(RT_ICON)?);
    // 名前 → 言語 → 中身
    let group = rsrc.first_leaf(group_type, 1)?;
    // GRPICONDIR: reserved(2), type(2), count(2), entries[count] (each 14 bytes)
    if u16_at(&group, 2)? != 1 {
        return None;
    }
    let count = usize::from(u16_at(&group, 4)?).min(64);
    let mut images: Vec<&[u8; 14]> = group.get(6..)?.as_chunks::<14>().0.iter().take(count).collect();
    // 大きいもの、色の多いものから
    let score = |e: &[u8; 14]| {
        let side = |b: u8| if b == 0 { 256 } else { u32::from(b) };
        (side(e[0]) * side(e[1]), u16_at(e, 6).unwrap_or(0))
    };
    images.sort_by_key(|e| std::cmp::Reverse(score(e)));
    let icons = rsrc.entries(icon_type)?;
    for e in images.into_iter().take(MAX_TRIES) {
        let id = u32::from(u16_at(e, 12)?);
        let Some(&(_, is_dir, rel)) = icons.iter().find(|&&(t, _, _)| t == id) else { continue };
        let image = if is_dir { rsrc.first_leaf(rel, 0) } else { rsrc.data(rel) };
        if let Some(url) = image.and_then(|b| icon_image_url(e[0], e[1], e[2], u16_at(e, 6)?, &b)) {
            return Some(url);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn put_u16(buf: &mut [u8], at: usize, v: u16) {
        buf[at..at + 2].copy_from_slice(&v.to_le_bytes());
    }
    fn put_u32(buf: &mut [u8], at: usize, v: u32) {
        buf[at..at + 4].copy_from_slice(&v.to_le_bytes());
    }
    fn read(bytes: &[u8]) -> Option<String> {
        icon(&mut Source::new(Cursor::new(bytes))?)
    }

    const RSRC: usize = 0x200;

    /// 最小の PE32+ ヘッダ + .rsrc セクション（RT_GROUP_ICON=14 と RT_ICON=3）
    fn pe() -> Vec<u8> {
        let mut pe = vec![0u8; 0x600];
        pe[0..2].copy_from_slice(b"MZ");
        put_u32(&mut pe, 0x3C, 0x80);
        let p = 0x80;
        pe[p..p + 4].copy_from_slice(b"PE\0\0");
        let coff = p + 4;
        put_u16(&mut pe, coff + 2, 1); // NumberOfSections
        put_u16(&mut pe, coff + 16, 240); // SizeOfOptionalHeader
        let opt = coff + 20;
        put_u16(&mut pe, opt, 0x20B); // PE32+
        let rsrc_va = 0x1000u32;
        put_u32(&mut pe, opt + 112 + 16, rsrc_va);
        put_u32(&mut pe, opt + 112 + 20, 0x400);
        let sec = opt + 240;
        pe[sec..sec + 5].copy_from_slice(b".rsrc");
        put_u32(&mut pe, sec + 8, 0x400);
        put_u32(&mut pe, sec + 12, rsrc_va);
        put_u32(&mut pe, sec + 16, 0x400);
        put_u32(&mut pe, sec + 20, RSRC as u32);

        // .rsrc 内部構成（base = RSRC = 0x200）:
        // 0x000: root dir (2 ID entries: type 3 -> 0x030, type 14 -> 0x060)
        put_u16(&mut pe, RSRC + 14, 2);
        put_u32(&mut pe, RSRC + 16, 3);
        put_u32(&mut pe, RSRC + 20, 0x8000_0030);
        put_u32(&mut pe, RSRC + 24, 14);
        put_u32(&mut pe, RSRC + 28, 0x8000_0060);

        // 0x030: RT_ICON dir (id=1 -> data entry 0x090)
        put_u16(&mut pe, RSRC + 0x30 + 14, 1);
        put_u32(&mut pe, RSRC + 0x30 + 16, 1);
        put_u32(&mut pe, RSRC + 0x30 + 20, 0x090);

        // 0x060: RT_GROUP_ICON dir (id=1 -> data entry 0x0A0)
        put_u16(&mut pe, RSRC + 0x60 + 14, 1);
        put_u32(&mut pe, RSRC + 0x60 + 16, 1);
        put_u32(&mut pe, RSRC + 0x60 + 20, 0x0A0);

        // 0x090: ICON data entry -> RVA 0x1100
        let png = super::super::app_icon::tests::png(64);
        put_u32(&mut pe, RSRC + 0x90, rsrc_va + 0x100);
        put_u32(&mut pe, RSRC + 0x90 + 4, png.len() as u32);
        pe[RSRC + 0x100..RSRC + 0x100 + png.len()].copy_from_slice(&png);

        // 0x0A0: GROUP_ICON data entry -> RVA 0x1140, size 20
        put_u32(&mut pe, RSRC + 0xA0, rsrc_va + 0x140);
        put_u32(&mut pe, RSRC + 0xA0 + 4, 20);
        let g = RSRC + 0x140;
        put_u16(&mut pe, g + 2, 1); // type = icon
        put_u16(&mut pe, g + 4, 1); // count = 1
        pe[g + 6] = 64; // width
        pe[g + 7] = 64; // height
        put_u16(&mut pe, g + 6 + 6, 32); // bpp
        put_u16(&mut pe, g + 6 + 12, 1); // icon id = 1
        pe
    }

    #[test]
    fn rejects_non_pe_and_empty() {
        assert_eq!(read(b""), None);
        assert_eq!(read(b"not an exe"), None);
    }

    #[test]
    fn extracts_png_icon_from_synthetic_pe32plus() {
        assert!(read(&pe()).expect("should extract png").starts_with("data:image/png;base64,"));
    }

    #[test]
    fn a_directory_that_points_to_itself_ends() {
        let mut b = pe();
        // RT_GROUP_ICON の下の表が、自分を指す
        put_u32(&mut b, RSRC + 0x60 + 20, 0x8000_0060);
        assert_eq!(read(&b), None);
    }

    #[test]
    fn huge_values_give_nothing() {
        for (at, value) in [(RSRC + 0x90 + 4, u32::MAX), (RSRC + 0x90, u32::MAX), (0x3C, u32::MAX)] {
            let mut b = pe();
            put_u32(&mut b, at, value);
            assert_eq!(read(&b), None);
        }
        let mut b = pe();
        put_u16(&mut b, RSRC + 12, u16::MAX);
        assert_eq!(read(&b), None);
    }

    #[test]
    fn damaged_files_do_not_panic() {
        let whole = pe();
        for end in 0..whole.len() {
            let _ = read(&whole[..end]);
        }
        for at in 0..whole.len() {
            let mut b = whole.clone();
            b[at] = 0xFF;
            let _ = read(&b);
        }
    }
}
