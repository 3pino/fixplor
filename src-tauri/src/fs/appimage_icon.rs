//! AppImage（type 2）のアイコン。ELF の実行部の後ろに squashfs があり、その `.DirIcon`（中の画像へのリンクが多い）がアイコン。
//! そこまでの表と、画像のブロックだけを読む。展開は、ブロックの大きさを超えたら止める。

use super::app_icon::{data_url, u16_at, u32_at, u64_at, Source, MAX_IMAGE};
use std::collections::VecDeque;
use std::io::{Read, Seek};

/// 表の 1 ブロックを展開した大きさの上限
const METADATA_BLOCK: usize = 8192;
/// フォルダの項目の表と、リンクの先の長さの上限
const MAX_LISTING: usize = 4 << 20;
const MAX_TARGET: usize = 4096;
/// たどるリンクの数と、パスの部分の数の上限
const MAX_LINKS: u8 = 8;
const MAX_PARTS: usize = 256;
/// 展開のメモリの上限（zstd の窓と、xz の辞書）。squashfs のブロックは 1 MiB まで
const ZSTD_WINDOW: u64 = 8 << 20;
const XZ_MEMORY_KB: u32 = 16 << 10;

enum Node {
    Folder { block: u32, offset: u16, size: u32 },
    File { start: u64, size: usize, fragment: u32, fragment_offset: u32, blocks: Vec<u32> },
    Link(Vec<u8>),
}

struct Squash<'a, R> {
    source: &'a mut Source<R>,
    /// squashfs が始まる位置
    base: u64,
    block_size: usize,
    compression: u16,
    inodes: u64,
    folders: u64,
    fragments: u64,
}

impl<R: Read + Seek> Squash<'_, R> {
    fn bytes(&mut self, at: u64, len: usize) -> Option<Vec<u8>> {
        self.source.bytes(self.base.checked_add(at)?, len)
    }

    /// 1 ブロックの展開。`max` を超えるものは None
    fn unpack(&self, data: &[u8], max: usize) -> Option<Vec<u8>> {
        let mut out = Vec::new();
        let limit = max as u64 + 1;
        match self.compression {
            1 => flate2::read::ZlibDecoder::new(data).take(limit).read_to_end(&mut out),
            4 => lzma_rust2::XzReader::new_mem_limit(data, false, XZ_MEMORY_KB).take(limit).read_to_end(&mut out),
            6 => ruzstd::decoding::StreamingDecoder::new_with_max_window_size(data, ZSTD_WINDOW).ok()?.take(limit).read_to_end(&mut out),
            _ => return None,
        }
        .ok()?;
        (out.len() <= max).then_some(out)
    }

    /// 表（`table` から始まるブロックの列）の、`block` のブロックの `offset` から `len` バイト
    fn metadata(&mut self, table: u64, block: u32, offset: u16, len: usize) -> Option<Vec<u8>> {
        let mut at = table.checked_add(u64::from(block))?;
        let mut skip = usize::from(offset);
        let mut out = Vec::new();
        while out.len() < len {
            let header = u16_at(&self.bytes(at, 2)?, 0)?;
            let size = usize::from(header & 0x7FFF);
            if size == 0 || size > METADATA_BLOCK {
                return None;
            }
            let raw = self.bytes(at + 2, size)?;
            let data = if header & 0x8000 != 0 { raw } else { self.unpack(&raw, METADATA_BLOCK)? };
            let from = skip.min(data.len());
            skip -= from;
            out.extend_from_slice(&data[from..]);
            at += 2 + size as u64;
        }
        out.truncate(len);
        Some(out)
    }

    /// inode の参照（ブロックの位置と、その中の位置）から、項目を読む。フォルダ・ファイル・リンク以外は None
    fn node(&mut self, reference: u64) -> Option<Node> {
        let (block, offset) = (u32::try_from(reference >> 16).ok()?, reference as u16);
        let table = self.inodes;
        let mut read = |s: &mut Self, len: usize| s.metadata(table, block, offset, len);
        let kind = u16_at(&read(self, 16)?, 0)?;
        match kind {
            1 => {
                let b = read(self, 32)?;
                Some(Node::Folder { block: u32_at(&b, 16)?, size: u32::from(u16_at(&b, 24)?), offset: u16_at(&b, 26)? })
            }
            8 => {
                let b = read(self, 40)?;
                Some(Node::Folder { size: u32_at(&b, 20)?, block: u32_at(&b, 24)?, offset: u16_at(&b, 34)? })
            }
            2 | 9 => {
                let fixed = if kind == 2 { 32 } else { 56 };
                let b = read(self, fixed)?;
                let (start, size, fragment, fragment_offset) = if kind == 2 {
                    (u64::from(u32_at(&b, 16)?), u64::from(u32_at(&b, 28)?), u32_at(&b, 20)?, u32_at(&b, 24)?)
                } else {
                    (u64_at(&b, 16)?, u64_at(&b, 24)?, u32_at(&b, 44)?, u32_at(&b, 48)?)
                };
                let size = usize::try_from(size).ok().filter(|&n| n <= MAX_IMAGE)?;
                // 端数を断片に入れたファイルは、ブロックの数が切り捨て
                let count = if fragment == u32::MAX { size.div_ceil(self.block_size) } else { size / self.block_size };
                let b = read(self, fixed + count * 4)?;
                let blocks = b.get(fixed..)?.as_chunks::<4>().0.iter().map(|&x| u32::from_le_bytes(x)).collect();
                Some(Node::File { start, size, fragment, fragment_offset, blocks })
            }
            3 | 10 => {
                let b = read(self, 24)?;
                let len = u32_at(&b, 20)? as usize;
                if len > MAX_TARGET {
                    return None;
                }
                Some(Node::Link(read(self, 24 + len)?.split_off(24)))
            }
            _ => None,
        }
    }

    /// フォルダの中の `name` の inode の参照
    fn find(&mut self, block: u32, offset: u16, size: u32, name: &[u8]) -> Option<u64> {
        // 大きさは、表の長さ + 3
        let len = (size as usize).checked_sub(3).filter(|&n| n <= MAX_LISTING)?;
        let table = self.folders;
        let list = self.metadata(table, block, offset, len)?;
        let mut at = 0;
        while at < list.len() {
            // 見出し: 項目の数 - 1・inode のブロックの位置・番号
            let count = u32_at(&list, at)?;
            let inode_block = u64::from(u32_at(&list, at + 4)?);
            at += 12;
            for _ in 0..=count {
                // 項目: inode のブロック内の位置・番号の差・種類・名前の長さ - 1・名前
                let inode_offset = u64::from(u16_at(&list, at)?);
                let name_len = usize::from(u16_at(&list, at + 6)?) + 1;
                if list.get(at + 8..at + 8 + name_len)? == name {
                    return Some((inode_block << 16) | inode_offset);
                }
                at += 8 + name_len;
            }
        }
        None
    }

    /// `path` のファイル。リンクは、この squashfs の中でたどる（`/` はいちばん上）
    fn file(&mut self, root: u64, path: &[u8]) -> Option<Node> {
        let split = |p: &[u8]| p.split(|&c| c == b'/').map(<[u8]>::to_vec).collect::<Vec<_>>();
        let mut parts: VecDeque<Vec<u8>> = split(path).into();
        let mut folders = vec![self.node(root)?];
        let mut links = 0;
        while let Some(part) = parts.pop_front() {
            match part.as_slice() {
                b"" | b"." => continue,
                b".." => {
                    if folders.len() > 1 {
                        folders.pop();
                    }
                    continue;
                }
                _ => {}
            }
            let Some(&Node::Folder { block, offset, size }) = folders.last() else { return None };
            let reference = self.find(block, offset, size, &part)?;
            match self.node(reference)? {
                Node::Link(target) => {
                    links += 1;
                    let target = split(&target);
                    if links > MAX_LINKS || parts.len() + target.len() > MAX_PARTS {
                        return None;
                    }
                    if target.first().is_some_and(Vec::is_empty) {
                        folders.truncate(1);
                    }
                    for part in target.into_iter().rev() {
                        parts.push_front(part);
                    }
                }
                folder @ Node::Folder { .. } => folders.push(folder),
                file @ Node::File { .. } => return parts.is_empty().then_some(file),
            }
        }
        None
    }

    fn content(&mut self, node: Node) -> Option<Vec<u8>> {
        let Node::File { start, size, fragment, fragment_offset, blocks } = node else { return None };
        let mut out = Vec::with_capacity(size);
        let mut at = start;
        for block in blocks {
            // 24 ビット目は、圧縮していない印
            let stored = (block & 0x00FF_FFFF) as usize;
            let want = self.block_size.min(size - out.len());
            if stored == 0 {
                out.resize(out.len() + want, 0);
                continue;
            }
            if stored > self.block_size {
                return None;
            }
            let raw = self.bytes(at, stored)?;
            let data = if block & 0x0100_0000 != 0 { raw } else { self.unpack(&raw, self.block_size)? };
            out.extend_from_slice(data.get(..want)?);
            at += stored as u64;
        }
        let tail = size.checked_sub(out.len())?;
        if tail > 0 {
            if fragment == u32::MAX {
                return None;
            }
            // 断片の表: 512 項目ずつのブロックの位置の並び。項目は、位置（8）・大きさ（4）・空き（4）
            let pointer = u64_at(&self.bytes(self.fragments.checked_add(u64::from(fragment / 512) * 8)?, 8)?, 0)?;
            let entry = self.metadata(pointer, 0, (fragment % 512) as u16 * 16, 16)?;
            let (place, block) = (u64_at(&entry, 0)?, u32_at(&entry, 8)?);
            let stored = (block & 0x00FF_FFFF) as usize;
            if stored > self.block_size {
                return None;
            }
            let raw = self.bytes(place, stored)?;
            let data = if block & 0x0100_0000 != 0 { raw } else { self.unpack(&raw, self.block_size)? };
            let from = fragment_offset as usize;
            out.extend_from_slice(data.get(from..from.checked_add(tail)?)?);
        }
        Some(out)
    }
}

/// ELF の実行部の大きさ（セクションの表の終わり）。squashfs はここから
fn runtime_size<R: Read + Seek>(source: &mut Source<R>) -> Option<u64> {
    let h = source.bytes(0, 64)?;
    // 64 ビットか 32 ビット。リトルエンディアンのみ
    if !h.starts_with(b"\x7fELF") || h[5] != 1 {
        return None;
    }
    let (offset, entry, count) = match h[4] {
        2 => (u64_at(&h, 0x28)?, u16_at(&h, 0x3A)?, u16_at(&h, 0x3C)?),
        1 => (u64::from(u32_at(&h, 0x20)?), u16_at(&h, 0x2E)?, u16_at(&h, 0x30)?),
        _ => return None,
    };
    offset.checked_add(u64::from(entry) * u64::from(count))
}

pub(super) fn icon<R: Read + Seek>(source: &mut Source<R>) -> Option<String> {
    let base = runtime_size(source)?;
    let s = source.bytes(base, 96)?;
    // "hsqs"、版 4
    if !s.starts_with(b"hsqs") || u16_at(&s, 28)? != 4 {
        return None;
    }
    let block_size = u32_at(&s, 12)? as usize;
    if !block_size.is_power_of_two() || !(4096..=1 << 20).contains(&block_size) {
        return None;
    }
    let root = u64_at(&s, 32)?;
    let mut squash = Squash { source, base, block_size, compression: u16_at(&s, 20)?, inodes: u64_at(&s, 64)?, folders: u64_at(&s, 72)?, fragments: u64_at(&s, 80)? };
    let file = squash.file(root, b".DirIcon")?;
    data_url(&squash.content(file)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// mksquashfs で作った squashfs（`fixtures/README.md`）。`.DirIcon` → `fx.png` → `usr/share/…/fx.png`
    const IMAGES: [&[u8]; 3] = [include_bytes!("fixtures/appimage-zstd.sqfs"), include_bytes!("fixtures/appimage-gzip.sqfs"), include_bytes!("fixtures/appimage-xz.sqfs")];

    /// 実行部（セクションの表の無い ELF のヘッダーだけ）+ squashfs
    fn appimage(squashfs: &[u8]) -> Vec<u8> {
        let mut b = vec![0u8; 64];
        b[..6].copy_from_slice(b"\x7fELF\x02\x01");
        b[0x28..0x30].copy_from_slice(&64u64.to_le_bytes());
        b.extend_from_slice(squashfs);
        b
    }

    fn read(bytes: &[u8]) -> Option<String> {
        icon(&mut Source::new(Cursor::new(bytes))?)
    }

    #[test]
    fn follows_dir_icon_to_the_picture() {
        let want = data_url(include_bytes!("fixtures/appimage-icon.png"));
        assert!(want.is_some());
        for squashfs in IMAGES {
            assert_eq!(read(&appimage(squashfs)), want);
        }
    }

    #[test]
    fn damaged_files_do_not_panic() {
        assert_eq!(read(b""), None);
        assert_eq!(read(&appimage(b"hsqs")), None);
        for squashfs in IMAGES {
            let whole = appimage(squashfs);
            for end in (0..whole.len()).step_by(61) {
                let _ = read(&whole[..end]);
            }
            // 表は後ろにある
            for at in (0..64 + 96).chain(whole.len().saturating_sub(700)..whole.len()) {
                for byte in [0x00, 0x7F, 0xFF] {
                    let mut b = whole.clone();
                    b[at] = byte;
                    let _ = read(&b);
                }
            }
        }
    }
}
