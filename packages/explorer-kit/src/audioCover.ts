import { readHead } from '@3pino/viewer-kit-web/viewers/textDecode';

/** 音声ファイルの先頭バイト列から埋め込みジャケット画像を取り出す（ID3v2 APIC/PIC・FLAC PICTURE・MP4 covr） */

const MAX_AUDIO_HEAD = 2 * 1024 * 1024;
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
    if (kind === 6 && len >= 32) {
      let p = pos + 4; // picture type
      const mimeLen = u32be(bytes, p);
      p += 4;
      if (p + mimeLen + 4 <= pos + len) {
        const mime = ascii(bytes, p, p + mimeLen);
        p += mimeLen;
        const descLen = u32be(bytes, p);
        p += 4 + descLen + 16; // width, height, depth, colors
        if (p + 4 <= pos + len) {
          const picLen = u32be(bytes, p);
          p += 4;
          if (p + picLen <= pos + len) {
            const data = bytes.subarray(p, p + picLen);
            return { mime: mime.includes('/') ? mime : mimeFromMagic(data), data };
          }
        }
      }
    }
    pos += len;
    if (last) break;
  }
  return null;
}

function extractMp4Covr(bytes: Uint8Array): { mime: string; data: Uint8Array } | null {
  if (bytes.length < 12 || ascii(bytes, 4, 8) !== 'ftyp') return null;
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
  return extractId3(bytes) ?? extractFlac(bytes) ?? extractMp4Covr(bytes);
}

export async function loadAudioCover(url: string, cacheKey: string, signal: AbortSignal): Promise<string | null> {
  if (coverCache.has(cacheKey)) return coverCache.get(cacheKey) ?? null;
  const { bytes } = await readHead(url, signal, MAX_AUDIO_HEAD);
  if (signal.aborted) return null;
  const found = extractAudioCoverBytes(bytes);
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
