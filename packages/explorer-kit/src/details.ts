// プロパティの「詳細」: ファイルの中身の、要る部分のみを読んで、項目名と値にする。
// 対象は画像（寸法・撮影の情報）・音声と動画（長さ・コーデック・曲名など）・実行ファイル（版・会社名）。PDF は本体の機能（host.pdfInfo）。
// 読めない・壊れているときは、分かったものまでを返すか、例外にする（呼ぶ側は、項目を出さない）。
// どの繰り返しも必ず先へ進み、回数と読む量に上限を持つ（細工されたファイルで止まらないように）。

import { formatFull } from './format';

export type Detail = { label: string; value: string };

export type Reader = {
  size: number;
  /** offset から length バイト（終わりを超える分は短く返す） */
  read(offset: number, length: number): Promise<Uint8Array>;
};

/** 1 つのファイルで読む量の上限 */
const BUDGET = 16 * 1024 * 1024;

/** URL を Range で読む。Range に答えない相手は、先頭のみ読める */
export function urlReader(url: string, size: number, signal?: AbortSignal): Reader {
  let spent = 0;
  return {
    size,
    async read(offset, length) {
      const want = Math.max(0, Math.min(length, size - offset));
      if (want === 0 || offset < 0) return new Uint8Array(0);
      spent += want;
      if (spent > BUDGET) throw new Error('read limit');
      const out = new Uint8Array(want);
      let got = 0;
      // 1 回の答えが短い相手（Tauri の asset は 1 MB ずつ）は、続きを頼む
      while (got < want) {
        const res = await fetch(url, { headers: { Range: `bytes=${offset + got}-${offset + want - 1}` }, signal });
        if (res.status === 206) {
          const part = new Uint8Array(await res.arrayBuffer()).subarray(0, want - got);
          if (part.length === 0) break;
          out.set(part, got);
          got += part.length;
          continue;
        }
        if (!res.ok || !res.body || offset + got > 0) {
          void res.body?.cancel();
          throw new Error(`cannot read: ${res.status}`);
        }
        const stream = res.body.getReader();
        while (got < want) {
          const { value, done } = await stream.read();
          if (done) break;
          const part = value.subarray(0, want - got);
          out.set(part, got);
          got += part.length;
        }
        void stream.cancel();
        break;
      }
      return out.subarray(0, got);
    },
  };
}

type Kind = 'image' | 'mp3' | 'flac' | 'wav' | 'ogg' | 'mp4' | 'mkv' | 'pe' | 'pdf';

const KINDS: Record<string, Kind> = {
  jpg: 'image', jpeg: 'image', png: 'image', gif: 'image', bmp: 'image', webp: 'image', tif: 'image', tiff: 'image',
  mp3: 'mp3', flac: 'flac', wav: 'wav', ogg: 'ogg', oga: 'ogg', opus: 'ogg',
  mp4: 'mp4', m4a: 'mp4', m4v: 'mp4', mov: 'mp4', mkv: 'mkv', webm: 'mkv',
  exe: 'pe', dll: 'pe', pdf: 'pdf',
};

/** 詳細を読める種類（拡張子で決める）。読めないものは null */
export function detailKind(name: string): Kind | null {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return Object.hasOwn(KINDS, ext) ? KINDS[ext] : null;
}

export async function readDetails(name: string, r: Reader): Promise<Detail[]> {
  const out: Detail[] = [];
  const add = (label: string, value: string | number | null | undefined): void => {
    const text = String(value ?? '').replace(/\0+/g, ' ').trim().slice(0, 500);
    if (text && !out.some((d) => d.label === label)) out.push({ label, value: text });
  };
  const parsers: Record<Exclude<Kind, 'pdf'>, (r: Reader, add: Add) => Promise<void>> = { image, mp3, flac, wav, ogg, mp4, mkv, pe };
  const kind = detailKind(name);
  if (!kind || kind === 'pdf') return out;
  try {
    await parsers[kind](r, add);
  } catch (e) {
    // 途中で壊れていたら、そこまでに分かったものを出す
    if (out.length === 0) throw e;
  }
  return out;
}

type Add = (label: string, value: string | number | null | undefined) => void;

// ---- 共通 ----

const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
const ascii = (b: Uint8Array, at: number, len: number): string => String.fromCharCode(...b.subarray(at, at + len));
const u16 = (b: Uint8Array, at: number, le = false): number => view(b).getUint16(at, le);
const u32 = (b: Uint8Array, at: number, le = false): number => view(b).getUint32(at, le);
const u64 = (b: Uint8Array, at: number, le = false): number => Number(view(b).getBigUint64(at, le));

function decode(b: Uint8Array, encoding: string): string {
  return new TextDecoder(encoding).decode(b);
}

/** 文字コードの分からない 1 バイトの文字列（古い日本語のタグは Shift_JIS） */
function guess(b: Uint8Array): string {
  for (const encoding of ['utf-8', 'shift_jis']) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(b);
    } catch {
      // 次を試す
    }
  }
  return decode(b, 'latin1');
}

export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  const two = (n: number): string => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h > 0 ? `${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

function formatBitrate(bits: number): string {
  return bits >= 1_000_000 ? `${(bits / 1_000_000).toFixed(1)} Mbps` : `${Math.round(bits / 1000)} kbps`;
}

function length(add: Add, seconds: number, size: number): void {
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  add('長さ', formatDuration(seconds));
  add('ビットレート', formatBitrate((size * 8) / seconds));
}

const dims = (add: Add, w: number, h: number): void => {
  if (w > 0 && h > 0) add('寸法', `${w} × ${h}`);
};

// ---- 画像 ----

type Exif = { date?: string; make?: string; model?: string; gps: boolean; rotated: boolean; width?: number; height?: number };

/** TIFF の形（EXIF の中身）。必要な欄のみ読む */
async function exif(read: (at: number, len: number) => Promise<Uint8Array>): Promise<Exif | null> {
  const head = await read(0, 8);
  const order = ascii(head, 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const le = order === 'II';
  if (u16(head, 2, le) !== 42) return null;
  const out: Exif = { gps: false, rotated: false };
  const ifd = async (at: number): Promise<Map<number, Uint8Array>> => {
    const count = Math.min(u16(await read(at, 2), 0, le), 256);
    const table = await read(at + 2, count * 12);
    const tags = new Map<number, Uint8Array>();
    for (let i = 0; i + 12 <= table.length; i += 12) tags.set(u16(table, i, le), table.subarray(i, i + 12));
    return tags;
  };
  const number = (e: Uint8Array): number => (u16(e, 2, le) === 3 ? u16(e, 8, le) : u32(e, 8, le));
  const text = async (e: Uint8Array | undefined): Promise<string | undefined> => {
    if (!e) return undefined;
    const n = Math.min(u32(e, 4, le), 256);
    const bytes = n <= 4 ? e.subarray(8, 8 + n) : await read(u32(e, 8, le), n);
    return guess(bytes).split('\0')[0].trim() || undefined;
  };
  const main = await ifd(u32(head, 4, le));
  const at = (tag: number): number | undefined => (main.has(tag) ? number(main.get(tag)!) : undefined);
  out.width = at(0x100);
  out.height = at(0x101);
  out.rotated = (at(0x112) ?? 1) >= 5;
  out.make = await text(main.get(0x10f));
  out.model = await text(main.get(0x110));
  const gps = at(0x8825);
  // 緯度の欄がある IFD のみを、位置情報ありとする
  if (gps !== undefined) out.gps = (await ifd(gps)).has(2);
  const sub = at(0x8769);
  if (sub !== undefined) out.date = await text((await ifd(sub)).get(0x9003));
  return out;
}

const inside = (b: Uint8Array) => async (at: number, len: number): Promise<Uint8Array> => b.subarray(at, at + len);

function addExif(add: Add, x: Exif): void {
  const m = x.date && /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(x.date);
  if (m && +m[1] > 0) add('撮影日時', formatFull(new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime()));
  // 機種の名前がメーカーの名前で始まるものは、重ねない
  const maker = x.make && x.model?.toLowerCase().startsWith(x.make.split(' ')[0].toLowerCase()) ? '' : x.make;
  add('カメラ', [maker, x.model].filter(Boolean).join(' '));
  add('位置情報', x.gps ? 'あり' : 'なし');
}

async function image(r: Reader, add: Add): Promise<void> {
  const head = await r.read(0, 32);
  if (ascii(head, 1, 3) === 'PNG') {
    dims(add, u32(head, 16), u32(head, 20));
    // eXIf は、画像の中身（IDAT）より前にあるもののみ
    for (let at = 8, i = 0; i < 64 && at + 8 <= r.size; i++) {
      const c = await r.read(at, 8);
      const len = u32(c, 0);
      const type = ascii(c, 4, 4);
      if (type === 'IDAT') break;
      if (type === 'eXIf') {
        const x = await exif(inside(await r.read(at + 8, Math.min(len, 65536))));
        if (x) addExif(add, x);
      }
      at += 12 + len;
    }
  } else if (ascii(head, 0, 3) === 'GIF') {
    dims(add, u16(head, 6, true), u16(head, 8, true));
  } else if (ascii(head, 0, 2) === 'BM') {
    dims(add, Math.abs(view(head).getInt32(18, true)), Math.abs(view(head).getInt32(22, true)));
  } else if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP') {
    await webp(r, add, head);
  } else if (head[0] === 0xff && head[1] === 0xd8) {
    await jpeg(r, add);
  } else {
    const x = await exif((at, len) => r.read(at, len));
    if (!x) return;
    dims(add, x.width ?? 0, x.height ?? 0);
    addExif(add, x);
  }
}

async function webp(r: Reader, add: Add, head: Uint8Array): Promise<void> {
  const chunk = ascii(head, 12, 4);
  const u24 = (at: number): number => head[at] | (head[at + 1] << 8) | (head[at + 2] << 16);
  if (chunk === 'VP8 ') dims(add, u16(head, 26, true) & 0x3fff, u16(head, 28, true) & 0x3fff);
  else if (chunk === 'VP8L') {
    const bits = u32(head, 21, true);
    dims(add, (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  } else if (chunk === 'VP8X') {
    dims(add, u24(24) + 1, u24(27) + 1);
    // EXIF の印があるものは、後ろの塊を探す
    if ((head[20] & 0x08) === 0) return;
    for (let at = 12, i = 0; i < 64 && at + 8 <= r.size; i++) {
      const c = await r.read(at, 8);
      const len = u32(c, 4, true);
      if (ascii(c, 0, 4) === 'EXIF') {
        let data = await r.read(at + 8, Math.min(len, 65536));
        if (ascii(data, 0, 4) === 'Exif') data = data.subarray(6);
        const x = await exif(inside(data));
        if (x) addExif(add, x);
        break;
      }
      at += 8 + len + (len & 1);
    }
  }
}

async function jpeg(r: Reader, add: Add): Promise<void> {
  let x: Exif | null = null;
  for (let at = 2, i = 0; i < 128 && at + 4 <= r.size; i++) {
    const m = await r.read(at, 10);
    if (m[0] !== 0xff) break;
    const marker = m[1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    const len = u16(m, 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const [w, h] = [u16(m, 7), u16(m, 5)];
      dims(add, x?.rotated ? h : w, x?.rotated ? w : h);
      break;
    }
    if (marker === 0xda || len < 2) break;
    if (marker === 0xe1 && !x && ascii(m, 4, 4) === 'Exif') x = await exif(inside(await r.read(at + 10, len - 8)));
    at += 2 + len;
  }
  if (x) addExif(add, x);
  else add('位置情報', 'なし');
}

// ---- 音声 ----

const synchsafe = (b: Uint8Array, at: number): number => ((b[at] & 0x7f) << 21) | ((b[at + 1] & 0x7f) << 14) | ((b[at + 2] & 0x7f) << 7) | (b[at + 3] & 0x7f);

function id3Text(b: Uint8Array): string {
  const body = b.subarray(1);
  const text = b[0] === 1 ? decode(body, body[0] === 0xfe ? 'utf-16be' : 'utf-16le') : b[0] === 2 ? decode(body, 'utf-16be') : b[0] === 3 ? decode(body, 'utf-8') : guess(body);
  return text.split('\0').filter(Boolean).join(' / ');
}

const ID3_FRAMES: Record<string, string> = {
  TIT2: '曲名', TPE1: 'アーティスト', TALB: 'アルバム', TDRC: '年', TYER: '年',
  TT2: '曲名', TP1: 'アーティスト', TAL: 'アルバム', TYE: '年',
};

/** ID3v2 の文字の欄を読み、タグの終わりを返す（画像などの大きい欄は読み飛ばす） */
async function id3(r: Reader, add: Add): Promise<number> {
  const h = await r.read(0, 10);
  if (ascii(h, 0, 3) !== 'ID3') return 0;
  const ver = h[3];
  const end = 10 + synchsafe(h, 6);
  const headerLen = ver === 2 ? 6 : 10;
  let at = 10;
  if (ver > 2 && h[5] & 0x40) {
    const ext = await r.read(at, 4);
    at += ver >= 4 ? synchsafe(ext, 0) : 4 + u32(ext, 0);
  }
  for (let i = 0; i < 128 && at + headerLen <= end && at + headerLen <= r.size; i++) {
    const f = await r.read(at, headerLen);
    if (f[0] === 0) break;
    const id = ascii(f, 0, ver === 2 ? 3 : 4);
    const size = ver === 2 ? (f[3] << 16) | (f[4] << 8) | f[5] : ver >= 4 ? synchsafe(f, 4) : u32(f, 4);
    at += headerLen;
    if (size <= 0 || at + size > end) break;
    if (Object.hasOwn(ID3_FRAMES, id)) add(ID3_FRAMES[id], id3Text(await r.read(at, Math.min(size, 2048))));
    at += size;
  }
  return end;
}

async function mp3(r: Reader, add: Add): Promise<void> {
  const start = await id3(r, add);
  const b = await r.read(start, 8192);
  for (let i = 0; i + 4 <= b.length; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const version = (b[i + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = 2.5
    const layer = (b[i + 1] >> 1) & 3; // 1 = Layer III
    const bi = b[i + 2] >> 4;
    const si = (b[i + 2] >> 2) & 3;
    if (version === 1 || layer !== 1 || bi === 0 || bi === 15 || si === 3) continue;
    const mpeg1 = version === 3;
    const bitrate = (mpeg1 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[bi] * 1000;
    const rate = [44100, 48000, 32000][si] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
    const mono = b[i + 3] >> 6 === 3;
    // 可変ビットレートは、最初のフレームの Xing／Info に、全体のフレーム数がある
    const xing = i + 4 + (mpeg1 ? (mono ? 17 : 32) : mono ? 9 : 17);
    const tag = ascii(b, xing, 4);
    add('コーデック', 'MP3');
    if ((tag === 'Xing' || tag === 'Info') && xing + 12 <= b.length && u32(b, xing + 4) & 1) {
      length(add, (u32(b, xing + 8) * (mpeg1 ? 1152 : 576)) / rate, r.size - start);
    } else {
      add('長さ', formatDuration(((r.size - start) * 8) / bitrate));
      add('ビットレート', formatBitrate(bitrate));
    }
    return;
  }
}

const VORBIS_KEYS: Record<string, string> = { TITLE: '曲名', ARTIST: 'アーティスト', ALBUM: 'アルバム', DATE: '年' };

function vorbisComments(b: Uint8Array, add: Add): void {
  let at = 4 + u32(b, 0, true);
  const count = Math.min(u32(b, at, true), 256);
  at += 4;
  for (let i = 0; i < count && at + 4 <= b.length; i++) {
    const len = u32(b, at, true);
    at += 4;
    const text = decode(b.subarray(at, at + Math.min(len, 2048)), 'utf-8');
    const eq = text.indexOf('=');
    const key = text.slice(0, eq).toUpperCase();
    if (eq > 0 && Object.hasOwn(VORBIS_KEYS, key)) add(VORBIS_KEYS[key], text.slice(eq + 1));
    at += len;
  }
}

async function flac(r: Reader, add: Add): Promise<void> {
  const start = await id3(r, add);
  if (ascii(await r.read(start, 4), 0, 4) !== 'fLaC') return;
  add('コーデック', 'FLAC');
  for (let at = start + 4, i = 0; i < 64 && at + 4 <= r.size; i++) {
    const h = await r.read(at, 4);
    const type = h[0] & 0x7f;
    const len = (h[1] << 16) | (h[2] << 8) | h[3];
    at += 4;
    if (type === 0) {
      const s = await r.read(at, 18);
      const rate = (s[10] << 12) | (s[11] << 4) | (s[12] >> 4);
      const samples = (s[13] & 0x0f) * 2 ** 32 + u32(s, 14);
      if (rate > 0) length(add, samples / rate, r.size);
    } else if (type === 4) vorbisComments(await r.read(at, Math.min(len, 65536)), add);
    if (h[0] & 0x80) break;
    at += len;
  }
}

async function wav(r: Reader, add: Add): Promise<void> {
  const h = await r.read(0, 12);
  if (ascii(h, 0, 4) !== 'RIFF' || ascii(h, 8, 4) !== 'WAVE') return;
  let rate = 0;
  for (let at = 12, i = 0; i < 64 && at + 8 <= r.size; i++) {
    const c = await r.read(at, 8);
    const id = ascii(c, 0, 4);
    const len = u32(c, 4, true);
    if (id === 'fmt ') {
      const f = await r.read(at + 8, 16);
      rate = u32(f, 8, true);
      add('コーデック', u16(f, 0, true) === 1 ? 'PCM' : 'WAV');
    } else if (id === 'data') {
      if (rate > 0) length(add, Math.min(len, r.size - at - 8) / rate, Math.min(len, r.size - at - 8));
      return;
    }
    at += 8 + len + (len & 1);
  }
}

/** Ogg のページの列から、最初の 2 つのパケット（コーデックの名乗りとコメント）を組み立てる */
function oggPackets(b: Uint8Array): Uint8Array[] {
  const packets: Uint8Array[] = [];
  let parts: Uint8Array[] = [];
  for (let at = 0; at + 27 <= b.length && ascii(b, at, 4) === 'OggS' && packets.length < 2; ) {
    const n = b[at + 26];
    const table = b.subarray(at + 27, at + 27 + n);
    let data = at + 27 + n;
    for (const len of table) {
      parts.push(b.subarray(data, data + len));
      data += len;
      if (len < 255) {
        const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
        parts.reduce((off, p) => (all.set(p, off), off + p.length), 0);
        packets.push(all);
        parts = [];
        if (packets.length === 2) break;
      }
    }
    at = data;
  }
  return packets;
}

async function ogg(r: Reader, add: Add): Promise<void> {
  const [ident, comments] = oggPackets(await r.read(0, 65536));
  if (!ident) return;
  let rate = 0;
  if (ascii(ident, 1, 6) === 'vorbis') {
    add('コーデック', 'Vorbis');
    rate = u32(ident, 12, true);
    if (comments) vorbisComments(comments.subarray(7), add);
  } else if (ascii(ident, 0, 8) === 'OpusHead') {
    add('コーデック', 'Opus');
    rate = 48000;
    if (comments) vorbisComments(comments.subarray(8), add);
  } else return;
  // 長さは、最後のページの位置（サンプル数）
  const tail = await r.read(Math.max(0, r.size - 65536), 65536);
  for (let at = tail.length - 14; at >= 0; at--) {
    if (tail[at] === 0x4f && ascii(tail, at, 4) === 'OggS') {
      if (rate > 0) length(add, u64(tail, at + 6, true) / rate, r.size);
      return;
    }
  }
}

// ---- MP4・MOV ----

type Box = { type: string; data: Uint8Array };

function boxes(b: Uint8Array): Box[] {
  const out: Box[] = [];
  for (let at = 0; at + 8 <= b.length && out.length < 1024; ) {
    let size = u32(b, at);
    let head = 8;
    if (size === 1) {
      size = u64(b, at + 8);
      head = 16;
    } else if (size === 0) size = b.length - at;
    if (size < head) break;
    out.push({ type: ascii(b, at + 4, 4), data: b.subarray(at + head, at + size) });
    at += size;
  }
  return out;
}

const child = (b: Uint8Array | undefined, type: string): Uint8Array | undefined => (b ? boxes(b).find((x) => x.type === type)?.data : undefined);

const CODECS: Record<string, string> = {
  avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', av01: 'AV1', vp09: 'VP9', vp08: 'VP8', mp4v: 'MPEG-4', jpeg: 'Motion JPEG',
  mp4a: 'AAC', alac: 'ALAC', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', Opus: 'Opus', '.mp3': 'MP3', fLaC: 'FLAC', sowt: 'PCM', twos: 'PCM',
  apch: 'ProRes', apcn: 'ProRes', apcs: 'ProRes', apco: 'ProRes', ap4h: 'ProRes',
};

const MP4_TAGS: Record<string, string> = { '©nam': '曲名', '©ART': 'アーティスト', '©alb': 'アルバム', '©day': '年' };

async function mp4(r: Reader, add: Add): Promise<void> {
  let moov: Uint8Array | undefined;
  for (let at = 0, i = 0; i < 64 && at + 8 <= r.size; i++) {
    const h = await r.read(at, 16);
    let size = u32(h, 0);
    let head = 8;
    if (size === 1) {
      size = u64(h, 8);
      head = 16;
    } else if (size === 0) size = r.size - at;
    if (size < head) break;
    if (ascii(h, 4, 4) === 'moov') {
      moov = await r.read(at + head, Math.min(size - head, 8 * 1024 * 1024));
      break;
    }
    at += size;
  }
  if (!moov) return;
  const mvhd = child(moov, 'mvhd');
  if (mvhd) {
    const long = mvhd[0] === 1;
    const scale = u32(mvhd, long ? 20 : 12);
    if (scale > 0) length(add, (long ? u64(mvhd, 24) : u32(mvhd, 16)) / scale, r.size);
  }
  for (const trak of boxes(moov).filter((x) => x.type === 'trak')) {
    const mdia = child(trak.data, 'mdia');
    const hdlr = child(mdia, 'hdlr');
    const stsd = child(child(child(mdia, 'minf'), 'stbl'), 'stsd');
    if (!hdlr || !stsd || stsd.length < 16) continue;
    const fourcc = ascii(stsd, 12, 4);
    const codec = Object.hasOwn(CODECS, fourcc) ? CODECS[fourcc] : fourcc.replace(/[^\x20-\x7e]/g, '');
    const type = ascii(hdlr, 8, 4);
    if (type === 'vide') {
      add('コーデック', codec);
      if (stsd.length >= 44) dims(add, u16(stsd, 40), u16(stsd, 42));
    } else if (type === 'soun') add('音声コーデック', codec);
  }
  const meta = child(child(moov, 'udta'), 'meta');
  // meta の先頭 4 バイトは版と印
  const ilst = child(meta?.subarray(4), 'ilst');
  if (!ilst) return;
  for (const tag of boxes(ilst)) {
    const data = child(tag.data, 'data');
    if (data && Object.hasOwn(MP4_TAGS, tag.type)) add(MP4_TAGS[tag.type], decode(data.subarray(8, 2056), 'utf-8'));
  }
}

// ---- MKV・WebM（EBML） ----

/** 可変長の整数。keep は、ID のように先頭の印を残すもの。長さ不明は -1 */
function vint(b: Uint8Array, at: number, keep: boolean): { value: number; len: number } | null {
  const first = b[at];
  if (!first) return null;
  const len = Math.clz32(first) - 23;
  if (at + len > b.length) return null;
  let value = keep ? first : first & (0xff >> len);
  let unknown = value === 0xff >> len;
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[at + i];
    unknown &&= b[at + i] === 0xff;
  }
  return { value: !keep && unknown ? -1 : value, len };
}

const MKV_CODECS: Record<string, string> = {
  'V_MPEG4/ISO/AVC': 'H.264', 'V_MPEGH/ISO/HEVC': 'HEVC', V_AV1: 'AV1', V_VP9: 'VP9', V_VP8: 'VP8',
  A_AAC: 'AAC', A_OPUS: 'Opus', A_VORBIS: 'Vorbis', A_FLAC: 'FLAC', A_AC3: 'AC-3', A_EAC3: 'E-AC-3', 'A_MPEG/L3': 'MP3', A_DTS: 'DTS',
};

async function mkv(r: Reader, add: Add): Promise<void> {
  const b = await r.read(0, 1024 * 1024);
  if (b.length < 4 || u32(b, 0) !== 0x1a45dfa3) return;
  let scale = 1_000_000;
  let duration = 0;
  let track: { type?: number; codec?: string; width?: number; height?: number } = {};
  const tracks: (typeof track)[] = [];
  const number = (d: Uint8Array): number => d.reduce((s, x) => s * 256 + x, 0);
  // 中に入る要素（Segment・Info・Tracks・TrackEntry・Video）は、その中身を続けて読む
  const open = new Set([0x18538067, 0x1549a966, 0x1654ae6b, 0xae, 0xe0]);
  for (let at = 0, i = 0; i < 4096 && at < b.length; i++) {
    const id = vint(b, at, true);
    const size = id && vint(b, at + id.len, false);
    if (!id || !size) break;
    at += id.len + size.len;
    // Cluster（映像と音声の中身）まで来たら終わり
    if (id.value === 0x1f43b675) break;
    if (id.value === 0xae) tracks.push((track = {}));
    if (open.has(id.value)) continue;
    if (size.value < 0) break;
    const data = b.subarray(at, at + size.value);
    at += size.value;
    if (data.length < size.value) break;
    if (id.value === 0x2ad7b1) scale = number(data);
    else if (id.value === 0x4489) duration = data.length === 4 ? view(data).getFloat32(0) : data.length === 8 ? view(data).getFloat64(0) : 0;
    else if (id.value === 0x7ba9) add('題名', decode(data, 'utf-8'));
    else if (id.value === 0x83) track.type = number(data);
    else if (id.value === 0x86) track.codec = decode(data.subarray(0, 64), 'latin1');
    else if (id.value === 0xb0) track.width = number(data);
    else if (id.value === 0xba) track.height = number(data);
  }
  length(add, (duration * scale) / 1e9, r.size);
  for (const t of tracks) {
    const codec = t.codec && (Object.hasOwn(MKV_CODECS, t.codec) ? MKV_CODECS[t.codec] : t.codec);
    if (t.type === 1) {
      add('コーデック', codec);
      dims(add, t.width ?? 0, t.height ?? 0);
    } else if (t.type === 2) add('音声コーデック', codec);
  }
}

// ---- Windows の実行ファイル（版の情報） ----

async function pe(r: Reader, add: Add): Promise<void> {
  const mz = await r.read(0, 64);
  if (ascii(mz, 0, 2) !== 'MZ') return;
  const at = u32(mz, 60, true);
  const h = await r.read(at, 24);
  if (ascii(h, 0, 4) !== 'PE\0\0') return;
  const count = Math.min(u16(h, 6, true), 96);
  const table = await r.read(at + 24 + u16(h, 20, true), count * 40);
  const sections: { va: number; size: number; raw: number }[] = [];
  let rsrc: { va: number; raw: number } | undefined;
  for (let i = 0; i + 40 <= table.length; i += 40) {
    const s = { va: u32(table, i + 12, true), size: u32(table, i + 16, true), raw: u32(table, i + 20, true) };
    sections.push(s);
    if (ascii(table, i, 5) === '.rsrc') rsrc = s;
  }
  if (!rsrc) return;
  const base = rsrc.raw;
  /** リソースの表の 1 段。[番号, 先の位置] */
  const entries = async (rel: number): Promise<[number, number][]> => {
    const d = await r.read(base + rel, 16);
    const n = Math.min(u16(d, 12, true) + u16(d, 14, true), 256);
    const list = await r.read(base + rel + 16, n * 8);
    const out: [number, number][] = [];
    for (let i = 0; i + 8 <= list.length; i += 8) out.push([u32(list, i, true), u32(list, i + 4, true)]);
    return out;
  };
  // 版の情報（種類 16）→ 名前 → 言語 → 中身
  let next = (await entries(0)).find(([id]) => id === 16)?.[1];
  for (let level = 0; level < 2 && next !== undefined && next >= 0x80000000; level++) next = (await entries(next - 0x80000000))[0]?.[1];
  if (next === undefined || next >= 0x80000000) return;
  const leaf = await r.read(base + next, 8);
  const rva = u32(leaf, 0, true);
  const sec = sections.find((s) => rva >= s.va && rva < s.va + s.size);
  if (!sec) return;
  versionInfo(await r.read(sec.raw + rva - sec.va, Math.min(u32(leaf, 4, true), 65536)), add);
}

const PE_STRINGS: Record<string, string> = { FileDescription: '説明', ProductName: '製品名', CompanyName: '会社名' };

function versionInfo(b: Uint8Array, add: Add): void {
  const align = (n: number): number => (n + 3) & ~3;
  let nodes = 0;
  const walk = (at: number, limit: number, depth: number): void => {
    while (at + 6 <= limit && nodes++ < 512) {
      const len = u16(b, at, true);
      if (len < 6) return;
      const end = Math.min(at + len, limit);
      const valueLen = u16(b, at + 2, true);
      const isText = u16(b, at + 4, true) === 1;
      let p = at + 6;
      while (p + 2 <= end && u16(b, p, true) !== 0) p += 2;
      const key = decode(b.subarray(at + 6, p), 'utf-16le');
      const value = align(p + 2);
      // 文字の値の長さは、文字の数
      const valueBytes = isText ? valueLen * 2 : valueLen;
      if (key === 'VS_VERSION_INFO' && valueLen >= 16 && u32(b, value, true) === 0xfeef04bd) {
        const [ms, ls] = [u32(b, value + 8, true), u32(b, value + 12, true)];
        add('版', `${ms >>> 16}.${ms & 0xffff}.${ls >>> 16}.${ls & 0xffff}`);
      }
      if (depth === 3 && Object.hasOwn(PE_STRINGS, key) && valueLen > 0) add(PE_STRINGS[key], decode(b.subarray(value, Math.min(end, value + valueBytes)), 'utf-16le'));
      if (depth < 3) walk(align(value + valueBytes), end, depth + 1);
      at = align(at + len);
    }
  };
  walk(0, b.length, 0);
}
