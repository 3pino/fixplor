import { afterEach, describe, expect, it, vi } from 'vitest';
import { detailKind, readDetails, urlReader, type Reader } from './details';

const reader = (b: Uint8Array): Reader => ({ size: b.length, read: async (at, len) => b.subarray(at, at + len) });
const read = async (name: string, b: Uint8Array): Promise<Record<string, string>> => Object.fromEntries((await readDetails(name, reader(b))).map((d) => [d.label, d.value]));

type Part = number[] | Uint8Array | string;
function cat(...parts: Part[]): Uint8Array {
  return new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : [...p])));
}
const be16 = (n: number): number[] => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const le16 = (n: number): number[] => be16(n).reverse();
const le32 = (n: number): number[] => be32(n).reverse();
const utf16 = (s: string): number[] => [...s].flatMap((c) => le16(c.charCodeAt(0)));
const zeros = (n: number): number[] => new Array<number>(n).fill(0);

/** 撮影日時・カメラ・位置情報を持つ JPEG（EXIF はビッグエンディアン） */
function photo(): Uint8Array {
  const entry = (tag: number, type: number, count: number, value: number): number[] => [...be16(tag), ...be16(type), ...be32(count), ...be32(value)];
  const make = 'Canon\0';
  const model = 'Canon EOS R5\0';
  const date = '2024:03:05 14:07:09\0';
  const ifd0 = 8;
  const ifdLen = 2 + 4 * 12 + 4;
  const makeAt = ifd0 + ifdLen;
  const modelAt = makeAt + make.length;
  const exifAt = modelAt + model.length;
  const dateAt = exifAt + 2 + 12 + 4;
  const gpsAt = dateAt + date.length;
  const tiff = cat(
    'MM', be16(42), be32(ifd0),
    be16(4), entry(0x10f, 2, make.length, makeAt), entry(0x110, 2, model.length, modelAt), entry(0x8769, 4, 1, exifAt), entry(0x8825, 4, 1, gpsAt), be32(0),
    make, model,
    be16(1), entry(0x9003, 2, date.length, dateAt), be32(0),
    date,
    be16(1), entry(2, 5, 3, 0), be32(0),
  );
  return cat([0xff, 0xd8, 0xff, 0xe1], be16(tiff.length + 8), 'Exif\0\0', tiff, [0xff, 0xc0], be16(11), [8], be16(3000), be16(4000), zeros(4), [0xff, 0xd9]);
}

const box = (type: string, ...parts: Part[]): Uint8Array => {
  const body = cat(...parts);
  return cat(be32(body.length + 8), type, body);
};

function movie(): Uint8Array {
  const track = (handler: string, codec: string, w: number, h: number) =>
    box('trak', box('mdia', box('hdlr', zeros(8), handler, zeros(12)), box('minf', box('stbl', box('stsd', zeros(4), be32(1), be32(86), codec, zeros(24), be16(w), be16(h), zeros(8))))));
  const title = box('©nam', box('data', be32(1), be32(0), 'Holiday'));
  return cat(
    box('ftyp', 'isom', zeros(4)),
    box('mdat', zeros(200)),
    box('moov', box('mvhd', zeros(12), be32(1000), be32(65_000), zeros(80)), track('vide', 'avc1', 1920, 1080), track('soun', 'mp4a', 0, 0), box('udta', box('meta', zeros(4), box('ilst', title)))),
  );
}

function program(): Uint8Array {
  const node = (key: string, value: number[], isText: boolean, ...children: number[][]): number[] => {
    const pad = (a: number[]) => [...a, ...zeros((4 - (a.length % 4)) % 4)];
    let body = pad([...zeros(6), ...utf16(`${key}\0`)]);
    body = [...body, ...value];
    for (const c of children) body = [...pad(body), ...c];
    body.splice(0, 6, ...le16(body.length), ...le16(isText ? value.length / 2 : value.length), ...le16(isText ? 1 : 0));
    return body;
  };
  const fixed = [...le32(0xfeef04bd), ...le32(0x10000), ...le32((2 << 16) | 5), ...le32((100 << 16) | 7), ...zeros(36)];
  const info = node('VS_VERSION_INFO', fixed, false, node('StringFileInfo', [], true, node('041104b0', [], true, node('CompanyName', utf16('Example Inc.\0'), true), node('ProductName', utf16('Tool\0'), true))));
  const rsrcVa = 0x1000;
  const rsrcRaw = 0x200;
  const dir = (id: number, offset: number): number[] => [...zeros(12), ...le16(0), ...le16(1), ...le32(id), ...le32(offset)];
  const rsrc = [...dir(16, 0x80000000 + 24), ...dir(1, 0x80000000 + 48), ...dir(0x411, 72), ...le32(rsrcVa + 88), ...le32(info.length), ...zeros(8), ...info];
  const head = cat('MZ', zeros(58), le32(64), 'PE\0\0', le16(0x8664), le16(1), zeros(12), le16(0), le16(0), '.rsrc\0\0\0', le32(rsrc.length), le32(rsrcVa), le32(rsrc.length), le32(rsrcRaw), zeros(16));
  return cat(head, zeros(rsrcRaw - head.length), rsrc);
}

describe('詳細の読み取り', () => {
  it('JPEG: 寸法・撮影日時・カメラ・位置情報の有無', async () => {
    const got = await read('a.JPG', photo());
    expect(got['寸法']).toBe('4000 × 3000');
    expect(got['撮影日時']).toContain('2024年3月5日');
    expect(got['カメラ']).toBe('Canon EOS R5');
    expect(got['位置情報']).toBe('あり');
  });

  it('PNG・GIF・WEBP の寸法', async () => {
    const png = cat([0x89], 'PNG\r\n\x1a\n', be32(13), 'IHDR', be32(640), be32(480), zeros(9), be32(0), 'IDAT', zeros(4));
    expect(await read('a.png', png)).toEqual({ 寸法: '640 × 480' });
    expect(await read('a.gif', cat('GIF89a', le16(10), le16(20), zeros(22)))).toEqual({ 寸法: '10 × 20' });
    const webp = cat('RIFF', le32(30), 'WEBPVP8X', le32(10), zeros(4), [99, 0, 0, 49, 0, 0], zeros(2));
    expect(await read('a.webp', webp)).toEqual({ 寸法: '100 × 50' });
  });

  it('MP4: 長さ・寸法・コーデック・曲名', async () => {
    expect(await read('a.mp4', movie())).toMatchObject({ 長さ: '1:05', 寸法: '1920 × 1080', コーデック: 'H.264', 音声コーデック: 'AAC', 曲名: 'Holiday' });
  });

  it('MP3: タグとビットレート（固定）', async () => {
    const title = cat([3], new TextEncoder().encode('夜の曲'));
    const tag = cat('TIT2', be32(title.length), [0, 0], title);
    const frames = cat([0xff, 0xfb, 0x90, 0x00], zeros(160_000 - 4));
    const got = await read('a.mp3', cat('ID3', [3, 0, 0], [0, 0, 0, tag.length], tag, frames));
    expect(got).toMatchObject({ 曲名: '夜の曲', コーデック: 'MP3', ビットレート: '128 kbps', 長さ: '0:10' });
  });

  it('WAV・FLAC・MKV', async () => {
    const wav = cat('RIFF', le32(0), 'WAVE', 'fmt ', le32(16), le16(1), le16(1), le32(8000), le32(16000), le16(2), le16(16), 'data', le32(32000), zeros(32000));
    expect(await read('a.wav', wav)).toMatchObject({ 長さ: '0:02', コーデック: 'PCM', ビットレート: '128 kbps' });
    const comment = cat(le32(0), le32(1), le32(9), 'TITLE=abc');
    const rate = [0x0a, 0xc4, 0x40];
    const flac = cat('fLaC', [0, 0, 0, 34], zeros(10), rate, [0], be32(441000), zeros(16), [0x84, 0, 0, comment.length], comment);
    expect(await read('a.flac', flac)).toMatchObject({ 長さ: '0:10', 曲名: 'abc' });
    const el = (id: number[], ...parts: Part[]) => {
      const body = cat(...parts);
      return cat(id, [0x80 | body.length], body);
    };
    const mkv = cat(
      el([0x1a, 0x45, 0xdf, 0xa3]),
      [0x18, 0x53, 0x80, 0x67, 0xff],
      el([0x15, 0x49, 0xa9, 0x66], el([0x44, 0x89], [0x47, 0x6a, 0x60, 0x00])),
      el([0x16, 0x54, 0xae, 0x6b], el([0xae], el([0x83], [1]), el([0x86], 'V_VP9'), el([0xe0], el([0xb0], be16(1280)), el([0xba], be16(720))))),
    );
    expect(await read('a.webm', mkv)).toMatchObject({ 長さ: '1:00', 寸法: '1280 × 720', コーデック: 'VP9' });
  });

  it('実行ファイル: 版・会社名・製品名', async () => {
    expect(await read('a.exe', program())).toEqual({ 版: '2.5.100.7', 会社名: 'Example Inc.', 製品名: 'Tool' });
  });

  it('壊れた・途中で切れたファイルは、分かるものまで（か例外）で終わる', async () => {
    const samples: [string, Uint8Array][] = [['a.jpg', photo()], ['a.mp4', movie()], ['a.exe', program()]];
    let seed = 1;
    const rand = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    for (const [name, data] of samples) {
      for (let cut = 0; cut < data.length; cut += 7) await readDetails(name, reader(data.subarray(0, cut))).catch(() => []);
      for (let i = 0; i < 300; i++) {
        const bad = data.slice();
        for (let k = 0; k < 4; k++) bad[rand(bad.length)] = [0, 1, 0x7f, 0xff][rand(4)];
        await readDetails(name, reader(bad)).catch(() => []);
      }
    }
    for (const name of ['a.png', 'a.gif', 'a.tif', 'a.webp', 'a.mp3', 'a.flac', 'a.ogg', 'a.wav', 'a.mkv']) {
      for (let i = 0; i < 100; i++) await readDetails(name, reader(new Uint8Array(Array.from({ length: 200 }, () => rand(256))))).catch(() => []);
    }
  });

  it('対象は拡張子で決める', () => {
    expect(detailKind('a.PDF')).toBe('pdf');
    expect(detailKind('a.txt')).toBeNull();
    expect(detailKind('constructor')).toBeNull();
  });
});

describe('URL を Range で読む', () => {
  afterEach(() => vi.unstubAllGlobals());

  const data = new Uint8Array(100).map((_, i) => i);

  it('短い答えは、続きを頼む', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { headers: { Range: string } }) => {
      asked.push(init.headers.Range);
      const [from, to] = init.headers.Range.slice(6).split('-').map(Number);
      return new Response(data.slice(from, Math.min(to + 1, from + 30)), { status: 206 });
    });
    expect([...(await urlReader('u', 100).read(10, 50))]).toEqual([...data.slice(10, 60)]);
    expect(asked).toEqual(['bytes=10-59', 'bytes=40-59']);
  });

  it('Range に答えない相手は、先頭のみ読める', async () => {
    vi.stubGlobal('fetch', async () => new Response(data.slice(), { status: 200 }));
    expect((await urlReader('u', 100).read(0, 10)).length).toBe(10);
    await expect(urlReader('u', 100).read(50, 10)).rejects.toThrow();
  });

  it('読む量に上限がある', async () => {
    await expect(urlReader('u', 2 ** 30).read(0, 2 ** 29)).rejects.toThrow('read limit');
  });
});
