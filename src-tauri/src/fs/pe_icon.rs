//! Windows PE (.exe) ファイルの埋め込みアイコン（.rsrc の RT_GROUP_ICON / RT_ICON）を純 Rust で取り出す。
//! プラットフォーム非依存で、Linux / Windows / Android いずれでも安全に読める（すべて境界チェック付き）。

use super::error::{FsError, FsResult};
use std::fs::File;
use std::io::Read;
use std::path::Path;

const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;
const RT_ICON: u32 = 3;
const RT_GROUP_ICON: u32 = 14;
const PNG_MAGIC: &[u8] = b"\x89PNG\r\n\x1a\n";

fn u16_le(b: &[u8], at: usize) -> Option<u16> {
    let s = b.get(at..at + 2)?;
    Some(u16::from_le_bytes([s[0], s[1]]))
}

fn u32_le(b: &[u8], at: usize) -> Option<u32> {
    let s = b.get(at..at + 4)?;
    Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 0x3F) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 0x3F) as usize] as char } else { '=' });
    }
    out
}

#[derive(Clone, Copy)]
struct Section {
    va: u32,
    vsize: u32,
    raw_ptr: u32,
    raw_size: u32,
}

fn rva_to_offset(sections: &[Section], rva: u32) -> Option<usize> {
    for s in sections {
        let span = s.vsize.max(s.raw_size);
        if rva >= s.va && rva < s.va.saturating_add(span) {
            let delta = rva - s.va;
            if delta < s.raw_size {
                return s.raw_ptr.checked_add(delta).map(|v| v as usize);
            }
        }
    }
    None
}

struct Rsrc<'a> {
    file: &'a [u8],
    base: usize,
    sections: &'a [Section],
}

impl<'a> Rsrc<'a> {
    fn dir_entries(&self, dir_rel: usize) -> Option<Vec<(u32, bool, usize)>> {
        let off = self.base.checked_add(dir_rel)?;
        let named = u16_le(self.file, off + 12)? as usize;
        let id_cnt = u16_le(self.file, off + 14)? as usize;
        let total = named.checked_add(id_cnt)?.min(512);
        let mut out = Vec::with_capacity(total);
        for i in 0..total {
            let e = off.checked_add(16 + i * 8)?;
            let name_or_id = u32_le(self.file, e)?;
            let offset_field = u32_le(self.file, e + 4)?;
            let is_dir = (offset_field & 0x8000_0000) != 0;
            let child_rel = (offset_field & 0x7FFF_FFFF) as usize;
            out.push((name_or_id, is_dir, child_rel));
        }
        Some(out)
    }

    fn read_data(&self, data_rel: usize) -> Option<&'a [u8]> {
        let off = self.base.checked_add(data_rel)?;
        let rva = u32_le(self.file, off)?;
        let size = u32_le(self.file, off + 4)? as usize;
        let file_off = rva_to_offset(self.sections, rva)?;
        self.file.get(file_off..file_off.checked_add(size)?)
    }

    fn find_type(&self, type_id: u32) -> Option<usize> {
        self.dir_entries(0)?
            .into_iter()
            .find(|(id, is_dir, _)| *is_dir && *id == type_id)
            .map(|(_, _, rel)| rel)
    }

    fn first_leaf_in_subtree(&self, sub_rel: usize) -> Option<&'a [u8]> {
        for (_, is_dir, rel) in self.dir_entries(sub_rel)? {
            if !is_dir {
                if let Some(d) = self.read_data(rel) {
                    return Some(d);
                }
            } else if let Some(d) = self.first_leaf_in_subtree(rel) {
                return Some(d);
            }
        }
        None
    }

    fn icon_by_id(&self, icon_type_rel: usize, icon_id: u32) -> Option<&'a [u8]> {
        for (id, is_dir, rel) in self.dir_entries(icon_type_rel)? {
            if id == icon_id {
                return if is_dir {
                    self.first_leaf_in_subtree(rel)
                } else {
                    self.read_data(rel)
                };
            }
        }
        None
    }
}

/// バイト列（PE ファイル）から、いちばん解像度の高いアイコンを data URL（`data:image/...;base64,...`）として取り出す
pub fn extract_exe_icon_from_bytes(file: &[u8]) -> Option<String> {
    if file.get(0..2)? != b"MZ" {
        return None;
    }
    let pe_off = u32_le(file, 0x3C)? as usize;
    if file.get(pe_off..pe_off + 4)? != b"PE\0\0" {
        return None;
    }
    let coff = pe_off + 4;
    let num_sections = u16_le(file, coff + 2)? as usize;
    let opt_size = u16_le(file, coff + 16)? as usize;
    let opt = coff + 20;
    let magic = u16_le(file, opt)?;
    // DataDirectory の先頭は PE32 で +96、PE32+ で +112。Resource テーブルは index 2（+16）
    let (rsrc_rva, rsrc_size) = match magic {
        0x10B if opt_size >= 120 => (u32_le(file, opt + 96 + 16)?, u32_le(file, opt + 96 + 20)?),
        0x20B if opt_size >= 136 => (u32_le(file, opt + 112 + 16)?, u32_le(file, opt + 112 + 20)?),
        _ => return None,
    };
    if rsrc_rva == 0 || rsrc_size == 0 {
        return None;
    }

    let sec_table = opt.checked_add(opt_size)?;
    let mut sections = Vec::with_capacity(num_sections.min(96));
    for i in 0..num_sections.min(96) {
        let s = sec_table.checked_add(i * 40)?;
        if file.get(s..s + 40).is_none() {
            break;
        }
        sections.push(Section {
            vsize: u32_le(file, s + 8)?,
            va: u32_le(file, s + 12)?,
            raw_size: u32_le(file, s + 16)?,
            raw_ptr: u32_le(file, s + 20)?,
        });
    }

    let rsrc_base = rva_to_offset(&sections, rsrc_rva)?;
    let rsrc = Rsrc {
        file,
        base: rsrc_base,
        sections: &sections,
    };

    let group_type = rsrc.find_type(RT_GROUP_ICON)?;
    let icon_type = rsrc.find_type(RT_ICON)?;
    let group_data = rsrc.first_leaf_in_subtree(group_type)?;
    // GRPICONDIR: reserved(2), type(2), count(2), entries[count] (each 14 bytes)
    if group_data.len() < 6 || u16_le(group_data, 2)? != 1 {
        return None;
    }
    let count = (u16_le(group_data, 4)? as usize).min(64);
    struct BestIcon<'a> {
        score: u32,
        w: u8,
        h: u8,
        bpp: u16,
        colors: u16,
        bytes: &'a [u8],
    }
    let mut best: Option<BestIcon<'_>> = None;
    for i in 0..count {
        let e = 6 + i * 14;
        if group_data.get(e..e + 14).is_none() {
            break;
        }
        let w = group_data[e];
        let h = group_data[e + 1];
        let colors = group_data[e + 2];
        let bpp = u16_le(group_data, e + 6)?;
        let icon_id = u16_le(group_data, e + 12)? as u32;
        let Some(bytes) = rsrc.icon_by_id(icon_type, icon_id) else {
            continue;
        };
        let dim_w = if w == 0 { 256 } else { w as u32 };
        let dim_h = if h == 0 { 256 } else { h as u32 };
        let score = dim_w * dim_h * 100 + (bpp as u32);
        if best.as_ref().map(|b| score > b.score).unwrap_or(true) {
            best = Some(BestIcon {
                score,
                w,
                h,
                bpp,
                colors: colors as u16,
                bytes,
            });
        }
    }
    let BestIcon {
        w,
        h,
        bpp,
        colors,
        bytes,
        ..
    } = best?;
    if bytes.starts_with(PNG_MAGIC) {
        return Some(format!("data:image/png;base64,{}", base64_encode(bytes)));
    }
    // DIB を単一画像の .ico コンテナに包む（ICONDIR 6 bytes + ICONDIRENTRY 16 bytes + DIB）
    let mut ico = Vec::with_capacity(22 + bytes.len());
    ico.extend_from_slice(&[0, 0, 1, 0, 1, 0]);
    ico.push(w);
    ico.push(h);
    ico.push(colors as u8);
    ico.push(0);
    ico.extend_from_slice(&1u16.to_le_bytes()); // planes
    ico.extend_from_slice(&(if bpp == 0 { 32 } else { bpp }).to_le_bytes());
    ico.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    ico.extend_from_slice(&22u32.to_le_bytes()); // offset
    ico.extend_from_slice(bytes);
    Some(format!("data:image/x-icon;base64,{}", base64_encode(&ico)))
}

/// `.exe` ファイルからアイコンを data URL として取り出す。アイコンが無ければ `Ok(None)`
pub fn exe_icon(path: &Path) -> FsResult<Option<String>> {
    let meta = std::fs::metadata(path).map_err(|e| FsError::io(&e, path))?;
    if !meta.is_file() || meta.len() > MAX_READ_BYTES {
        return Ok(None);
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    File::open(path)
        .map_err(|e| FsError::io(&e, path))?
        .take(MAX_READ_BYTES)
        .read_to_end(&mut buf)
        .map_err(|e| FsError::io(&e, path))?;
    Ok(extract_exe_icon_from_bytes(&buf))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put_u16(buf: &mut [u8], at: usize, v: u16) {
        buf[at..at + 2].copy_from_slice(&v.to_le_bytes());
    }
    fn put_u32(buf: &mut [u8], at: usize, v: u32) {
        buf[at..at + 4].copy_from_slice(&v.to_le_bytes());
    }

    #[test]
    fn rejects_non_pe_and_empty() {
        assert_eq!(extract_exe_icon_from_bytes(b""), None);
        assert_eq!(extract_exe_icon_from_bytes(b"not an exe"), None);
    }

    #[test]
    fn extracts_png_icon_from_synthetic_pe32plus() {
        // 最小の PE32+ ヘッダ + .rsrc セクション（RT_GROUP_ICON=14 と RT_ICON=3）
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
        let rsrc_raw = 0x200usize;
        put_u32(&mut pe, opt + 112 + 16, rsrc_va);
        put_u32(&mut pe, opt + 112 + 20, 0x400);
        let sec = opt + 240;
        pe[sec..sec + 5].copy_from_slice(b".rsrc");
        put_u32(&mut pe, sec + 8, 0x400);
        put_u32(&mut pe, sec + 12, rsrc_va);
        put_u32(&mut pe, sec + 16, 0x400);
        put_u32(&mut pe, sec + 20, rsrc_raw as u32);

        // .rsrc 内部構成（base = rsrc_raw = 0x200）:
        // 0x000: root dir (2 ID entries: type 3 -> 0x030, type 14 -> 0x060)
        put_u16(&mut pe, rsrc_raw + 14, 2);
        put_u32(&mut pe, rsrc_raw + 16, 3);
        put_u32(&mut pe, rsrc_raw + 20, 0x8000_0030);
        put_u32(&mut pe, rsrc_raw + 24, 14);
        put_u32(&mut pe, rsrc_raw + 28, 0x8000_0060);

        // 0x030: RT_ICON dir (id=1 -> data entry 0x090)
        put_u16(&mut pe, rsrc_raw + 0x30 + 14, 1);
        put_u32(&mut pe, rsrc_raw + 0x30 + 16, 1);
        put_u32(&mut pe, rsrc_raw + 0x30 + 20, 0x090);

        // 0x060: RT_GROUP_ICON dir (id=1 -> data entry 0x0A0)
        put_u16(&mut pe, rsrc_raw + 0x60 + 14, 1);
        put_u32(&mut pe, rsrc_raw + 0x60 + 16, 1);
        put_u32(&mut pe, rsrc_raw + 0x60 + 20, 0x0A0);

        // 0x090: ICON data entry -> RVA 0x1100, size 12
        let png = b"\x89PNG\r\n\x1a\nABCD";
        put_u32(&mut pe, rsrc_raw + 0x90, rsrc_va + 0x100);
        put_u32(&mut pe, rsrc_raw + 0x90 + 4, png.len() as u32);
        pe[rsrc_raw + 0x100..rsrc_raw + 0x100 + png.len()].copy_from_slice(png);

        // 0x0A0: GROUP_ICON data entry -> RVA 0x1120, size 20
        put_u32(&mut pe, rsrc_raw + 0xA0, rsrc_va + 0x120);
        put_u32(&mut pe, rsrc_raw + 0xA0 + 4, 20);
        let g = rsrc_raw + 0x120;
        put_u16(&mut pe, g + 2, 1); // type = icon
        put_u16(&mut pe, g + 4, 1); // count = 1
        pe[g + 6] = 64; // width
        pe[g + 7] = 64; // height
        put_u16(&mut pe, g + 6 + 6, 32); // bpp
        put_u16(&mut pe, g + 6 + 12, 1); // icon id = 1

        let url = extract_exe_icon_from_bytes(&pe).expect("should extract png");
        assert!(url.starts_with("data:image/png;base64,"));
    }
}
