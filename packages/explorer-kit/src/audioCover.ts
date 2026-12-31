import { readHead } from '@3pino/viewer-kit-web/viewers/textDecode';
import { urlReader, type Reader } from '@3pino/viewer-kit-web/viewers/urlReader';
import { oggPackets } from './details';

/** 音声ファイルから埋め込みジャケット画像を取り出す（ID3v2 APIC/PIC・FLAC PICTURE・Ogg（Vorbis・Opus）のコメント・MP4 covr） */

const MAX_AUDIO_HEAD = 2 * 1024 * 1024;
/** MP4 の索引（moov）の中の、画像が入る箇の大きさの上限 */
const MAX_MP4_META = 4 * 1024 * 1024;
const coverCache = new Map<string, string | null>();

function u32be(b: Uint8Array, i: number): number {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}

function synchsafe(b: Uint8Array, i: number): number {
  return ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f);
}

function ascii(b: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < end; i++) s += String.fromCharCode(b[i]);
  return s;
}

function mimeFromMagic(data: Uint8Array): string {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  if (data.length >= 4 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return 'image/gif';
  if (data.length >= 12 && ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 12) === 'WEBP') return 'image/webp';
  return 'image/jpeg';
}

function findTerminator(b: Uint8Array, start: number, end: number, wide: boolean): number {
  if (!wide) {
    for (let i = start; i < end; i++) if (b[i] === 0) return i + 1;
    return end;
  }
  for (let i = start; i + 1 < end; i += 2) if (b[i] === 0 && b[i + 1] === 0) return i + 2;
  return end;
}

function extractId3(bytes: Uint8Array): { mime: string; data: Uint8Array } | null {
  if (bytes.length < 10 || ascii(bytes, 0, 3) !== 'ID3') return null;
  const ver = bytes[3];
  const flags = bytes[5];
  const tagEnd = Math.min(bytes.length, 10 + synchsafe(bytes, 6));
  let pos = 10;
  // 拡張ヘッダを読み飛ばす
  if ((flags & 0x40) !== 0 && pos + 4 <= tagEnd) {
    const extSize = ver >= 4 ? synchsafe(bytes, pos) : u32be(bytes, pos);
    pos += ver >= 4 ? extSize : 4 + extSize;
  }
  while (pos + (ver === 2 ? 6 : 10) <= tagEnd) {
    if (bytes[pos] === 0) break;
    const id = ver === 2 ? ascii(bytes, pos, pos + 3) : ascii(bytes, pos, pos + 4);
    const size =
      ver === 2
        ? (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5]
        : ver === 4
          ? synchsafe(bytes, pos + 4)
          : u32be(bytes, pos + 4);
    pos += ver === 2 ? 6 : 10;
    if (size <= 0 || pos + size > tagEnd) break;
    if (id === 'APIC' || id === 'PIC') {
      const frameEnd = pos + size;
      const enc = bytes[pos];
      let p = pos + 1;
      let mime = '';
      if (id === 'PIC') {
        const fmt = ascii(bytes, p, Math.min(p + 3, frameEnd)).toLowerCase();
        p += 3;
        mime = fmt === 'png' ? 'image/png' : 'image/jpeg';
      } else {
        const next = findTerminator(bytes, p, frameEnd, false);
        mime = ascii(bytes, p, Math.max(p, next - 1));
        p = next;
      }
      if (p < frameEnd) p += 1; // picture type
      p = findTerminator(bytes, p, frameEnd, enc === 1 || enc === 2);
      if (p < frameEnd) {
        const data = bytes.subarray(p, frameEnd);
        return { mime: mime.includes('/') ? mime : mimeFromMagic(data), data };
      }
    }
    pos += size;
  }
  return null;
}

/** FLAC の画像の塗の形（Ogg のコメント METADATA_BLOCK_PICTURE も同じ形） */
function flacPicture(b: Uint8Array): { mime: string; data: Uint8Array } | null {
  if (b.length < 32) return null;
  let p = 4; // picture type
  const mimeLen = u32be(b, p);
  p += 4;
  if (p + mimeLen + 4 > b.length) return null;
  const mime = ascii(b, p, p + mimeLen);
  p += mimeLen;
  const descLen = u32be(b, p);
  p += 4 + descLen + 16; // width, height, depth, colors
  if (p + 4 > b.length) return null;
  const picLen = u32be(b, p);
  p += 4;
  if (p + picLen > b.length) return null;
  const data = b.subarray(p, p + picLen);
  return { mime: mime.includes('/') ? mime : mimeFromMagic(data), data };
}

function fromBase64(text: Uint8Array): Uint8Array | null {
  let latin1 = '';
  for (let i = 0; i < text.length; i += 0x8000) latin1 += String.fromCharCode(...text.subarray(i, i + 0x8000));
  try {
    return Uint8Array.from(atob(latin1), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Ogg（Vorbis・Opus）のコメントに入った画像 */
function extractOgg(bytes: Uint8Array): { mime: string; data: Uint8Array } | null {
  if (bytes.length < 27 || ascii(bytes, 0, 4) !== 'OggS') return null;
  const comments = oggPackets(bytes)[1];
  if (!comments) return null;
  let at = comments[0] === 3 && ascii(comments, 1, 7) === 'vorbis' ? 7 : ascii(comments, 0, 8) === 'OpusTags' ? 8 : -1;
  if (at < 0 || at + 4 > comments.length) return null;
  const u32le = (i: number): number => (comments[i] | (comments[i + 1] << 8) | (comments[i + 2] << 16) | (comments[i + 3] << 24)) >>> 0;
  at += 4 + u32le(at); // vendor
  if (at + 4 > comments.length) return null;
  const count = u32le(at);
  at += 4;
  for (let i = 0; i < count && at + 4 <= comments.length; i++) {
    const len = u32le(at);
    at += 4;
    const comment = comments.subarray(at, at + len);
    at += len;
    const key = ascii(comment, 0, Math.min(23, comment.length)).toUpperCase();
    if (key.startsWith('METADATA_BLOCK_PICTURE=')) {
      const block = fromBase64(comment.subarray(23));
      const picture = block && flacPicture(block);
      if (picture) return picture;
    } else if (key.startsWith('COVERART=')) {
      // 古い形: 画像をそのまま base64 にしたもの
      const data = fromBase64(comment.subarray(9));
      if (data?.length) return { mime: mimeFromMagic(data), data };
    }
  }
  return null;
}

function extractFlac(bytes: Uint8Array): { mime: string; data: Uint8Array } | null {
  if (bytes.length < 8 || ascii(bytes, 0, 4) !== 'fLaC') return null;
  let pos = 4;
  while (pos + 4 <= bytes.length) {
    const header = bytes[pos];
    const last = (header & 0x80) !== 0;
    const kind = header & 0x7f;
    const len = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    pos += 4;
    if (pos + len > bytes.length) break;
    if (kind === 6) {
      const picture = flacPicture(bytes.subarray(pos, pos + len));
      if (picture) return picture;
    }
    pos += len;
    if (last) break;
  }
  return null;
}

function extractMp4Covr(bytes: Uint8Array): { mime: string; data: Uint8Array } | null {
  if (bytes.length < 12 || ascii(bytes, 4, 8) !== 'ftyp') return null;
  return extractMp4Box(bytes);
}

/** 箱の並びから covr の画像を探す */
function extractMp4Box(bytes: Uint8Array): { mime: string; data: Uint8Array } | null {
  const search = (start: number, end: number): { mime: string; data: Uint8Array } | null => {
    let p = start;
    while (p + 8 <= end) {
      const size = u32be(bytes, p);
      if (size < 8 || p + size > end) break;
      const type = ascii(bytes, p + 4, p + 8);
      if (type === 'covr') {
        let q = p + 8;
        while (q + 16 <= p + size) {
          const ds = u32be(bytes, q);
          if (ds < 16 || q + ds > p + size) break;
          if (ascii(bytes, q + 4, q + 8) === 'data') {
            const flag = u32be(bytes, q + 8);
            const data = bytes.subarray(q + 16, q + ds);
            const mime = flag === 14 ? 'image/png' : flag === 13 ? 'image/jpeg' : mimeFromMagic(data);
            return { mime, data };
          }
          q += ds;
        }
      }
      if (type === 'moov' || type === 'udta' || type === 'ilst') {
        const hit = search(p + 8, p + size);
        if (hit) return hit;
      } else if (type === 'meta' && p + 12 <= p + size) {
        const hit = search(p + 12, p + size);
        if (hit) return hit;
      }
      p += size;
    }
    return null;
  };
  return search(0, bytes.length);
}

export function extractAudioCoverBytes(bytes: Uint8Array): { mime: string; data: Uint8Array } | null {
  return extractId3(bytes) ?? extractFlac(bytes) ?? extractOgg(bytes) ?? extractMp4Covr(bytes);
}

/**
 * 先頭に画像が無い MP4 の、末尾にある索引（moov）などから画像を探す。箱の見出しを順に読み、音声や対応表は読まずに、
 * 画像の入る箱（udta・meta）のみを読む
 */
export async function findMp4Cover(r: Reader): Promise<{ mime: string; data: Uint8Array } | null> {
  let left = 256;
  const walk = async (start: number, end: number, inMoov: boolean): Promise<{ mime: string; data: Uint8Array } | null> => {
    for (let at = start; at + 8 <= end && left-- > 0; ) {
      const h = await r.read(at, 16);
      if (h.length < 8) return null;
      let size = u32be(h, 0);
      let head = 8;
      if (size === 1) {
        if (h.length < 16) return null;
        size = u32be(h, 8) * 2 ** 32 + u32be(h, 12);
        head = 16;
      }
      if (size < head) return null;
      const type = ascii(h, 4, 8);
      if (!inMoov && type === 'moov') return walk(at + head, at + size, true);
      if (inMoov && (type === 'udta' || type === 'meta') && size <= MAX_MP4_META) {
        const found = extractMp4Box(await r.read(at, size));
        if (found) return found;
      }
      at += size;
    }
    return null;
  };
  const first = await r.read(0, 8);
  if (first.length < 8 || ascii(first, 4, 8) !== 'ftyp') return null;
  return walk(0, r.size, false);
}

export async function loadAudioCover(url: string, cacheKey: string, signal: AbortSignal): Promise<string | null> {
  if (coverCache.has(cacheKey)) return coverCache.get(cacheKey) ?? null;
  const { bytes, more } = await readHead(url, signal, MAX_AUDIO_HEAD);
  if (signal.aborted) return null;
  let found = extractAudioCoverBytes(bytes);
  if (!found && more && ascii(bytes, 4, 8) === 'ftyp') {
    // 大きさは分からなくてよい（ファイルの外を読もうとすると、失敗する）。失敗したものは覚えない
    const late = await findMp4Cover(urlReader(url, Number.MAX_SAFE_INTEGER, signal)).catch(() => undefined);
    if (signal.aborted || late === undefined) return null;
    found = late;
  }
  const coverUrl = found ? URL.createObjectURL(new Blob([new Uint8Array(found.data)], { type: found.mime })) : null;
  if (coverCache.size > 100) {
    const first = coverCache.keys().next().value;
    if (first !== undefined) {
      const old = coverCache.get(first);
      if (old) URL.revokeObjectURL(old);
      coverCache.delete(first);
    }
  }
  coverCache.set(cacheKey, coverUrl);
  return coverUrl;
}
