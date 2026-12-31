import { describe, expect, it } from 'vitest';
import { extractAudioCoverBytes, findMp4Cover } from './audioCover';

const text = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const be32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const le32 = (n: number): number[] => be32(n).reverse();
/** Ogg の 1 ページ（最大 65025 バイト）に入らない大きさ */
const png = [0x89, 0x50, 0x4e, 0x47, ...Array.from({ length: 70_000 }, (_, i) => i % 251)];
const picture = [...be32(3), ...be32(9), ...text('image/png'), ...be32(0), ...be32(1), ...be32(1), ...be32(24), ...be32(0), ...be32(png.length), ...png];
const base64 = (b: number[]): string => btoa(b.map((c) => String.fromCharCode(c)).join(''));

/** コメントの並び（先頭は作ったものの名前） */
const comments = (...entries: string[]): number[] => [...le32(2), ...text('fx'), ...le32(entries.length), ...entries.flatMap((e) => [...le32(e.length), ...text(e)])];

/** 1 ページに最大 255 の区切りで、パケットを順に詰めた Ogg */
function ogg(...packets: number[][]): Uint8Array {
  const out: number[] = [];
  for (const packet of packets) {
    const sizes = [...Array.from({ length: Math.floor(packet.length / 255) }, () => 255), packet.length % 255];
    for (let i = 0, at = 0; i < sizes.length; i += 255) {
      const table = sizes.slice(i, i + 255);
      const length = table.reduce((s, n) => s + n, 0);
      out.push(...text('OggS'), 0, 0, ...Array(20).fill(0), table.length, ...table, ...packet.slice(at, at + length));
      at += length;
    }
  }
  return new Uint8Array(out);
}

const box = (type: string, body: number[]): number[] => [...be32(8 + body.length), ...text(type), ...body];
const covr = box('covr', box('data', [...be32(14), ...be32(0), ...png]));
const udta = box('udta', box('meta', [...be32(0), ...box('ilst', covr)]));
/** 音声の中身が先で、索引（moov）が末尾にある m4a */
const late = new Uint8Array([...box('ftyp', text('M4A ')), ...box('mdat', Array(5000).fill(7)), ...box('moov', [...box('trak', Array(3000).fill(1)), ...udta])]);

const reader = (b: Uint8Array, asked: [number, number][] = []) => ({
  size: Number.MAX_SAFE_INTEGER,
  async read(at: number, len: number): Promise<Uint8Array> {
    if (at >= b.length) throw new Error('cannot read: 416');
    asked.push([at, len]);
    return b.subarray(at, at + len);
  },
});

describe('曲の画像', () => {
  it('Ogg Vorbis の METADATA_BLOCK_PICTURE（複数のページにまたがるもの）', () => {
    const got = extractAudioCoverBytes(ogg([1, ...text('vorbis'), ...Array(23).fill(0)], [3, ...text('vorbis'), ...comments('TITLE=a', `METADATA_BLOCK_PICTURE=${base64(picture)}`), 1]));
    expect(got?.mime).toBe('image/png');
    expect(Array.from(got!.data)).toEqual(png);
  });

  it('Opus の古い形（COVERART）', () => {
    const got = extractAudioCoverBytes(ogg([...text('OpusHead'), ...Array(11).fill(0)], [...text('OpusTags'), ...comments(`coverart=${base64(png)}`)]));
    expect(got?.mime).toBe('image/png');
    expect(Array.from(got!.data)).toEqual(png);
  });

  it('画像の無い Ogg と、壊れた Ogg は null', () => {
    const head = [1, ...text('vorbis'), ...Array(23).fill(0)];
    expect(extractAudioCoverBytes(ogg(head, [3, ...text('vorbis'), ...comments('TITLE=a')]))).toBeNull();
    expect(extractAudioCoverBytes(ogg(head, [3, ...text('vorbis'), ...comments('METADATA_BLOCK_PICTURE=!!!')]))).toBeNull();
    expect(extractAudioCoverBytes(ogg(head, [3, ...text('vorbis'), ...le32(0xffffffff)]))).toBeNull();
    const whole = ogg(head, [3, ...text('vorbis'), ...comments(`METADATA_BLOCK_PICTURE=${base64(picture)}`)]);
    // 画像の途中で切れたもの
    for (let end = 0; end < whole.length - 500; end += 997) expect(extractAudioCoverBytes(whole.subarray(0, end))).toBeNull();
  });

  it('末尾に索引がある m4a は、音声と対応表を読まずに画像を取り出す', async () => {
    const asked: [number, number][] = [];
    const got = await findMp4Cover(reader(late, asked));
    expect(got?.mime).toBe('image/png');
    expect(Array.from(got!.data)).toEqual(png);
    expect(asked.reduce((sum, [, len]) => sum + len, 0)).toBeLessThan(udta.length + 200);
  });

  it('画像の無い MP4 と、大きすぎる値の MP4', async () => {
    const none = new Uint8Array([...box('ftyp', text('M4A ')), ...box('moov', box('udta', Array(8).fill(0)))]);
    expect(await findMp4Cover(reader(none))).toBeNull();
    expect(await findMp4Cover(reader(new Uint8Array(box('free', []))))).toBeNull();
    // ファイルの外を読もうとして失敗する（読み込む側は、画像無しとして扱う）
    const huge = new Uint8Array([...box('ftyp', text('M4A ')), ...be32(1), ...text('moov'), ...be32(0xffffffff), ...be32(0xffffffff)]);
    await expect(findMp4Cover(reader(huge))).rejects.toThrow();
  });
});
