import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Reader } from './details';
import { VIDEO_THUMB_MOOV_MAX, videoParts, videoThumb } from './videoThumb';

type Part = number[] | Uint8Array | string;
function cat(...parts: Part[]): Uint8Array {
  return new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : [...p])));
}
const be32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const be64 = (n: number): number[] => [...be32(Math.floor(n / 2 ** 32)), ...be32(n % 2 ** 32)];
const box = (type: string, ...body: Part[]): Uint8Array => {
  const b = cat(...body);
  return cat(be32(8 + b.length), type, b);
};
const ftyp = box('ftyp', 'isom', be32(0));
const mdat = (bytes: number): Uint8Array => box('mdat', new Uint8Array(bytes).fill(7));
/** An index with a 32 bit and a 64 bit table of sample offsets */
const moov = (stco: number[], co64: number[]): Uint8Array => {
  const tables = [box('stco', be32(0), be32(stco.length), ...stco.map(be32)), box('co64', be32(0), be32(co64.length), ...co64.map(be64))];
  return box('moov', box('mvhd', new Uint8Array(20)), box('trak', box('mdia', box('minf', box('stbl', ...tables)))));
};

function recording(b: Uint8Array): { reads: [number, number][]; reader: Reader } {
  const reads: [number, number][] = [];
  return { reads, reader: { size: b.length, read: async (at, len) => (reads.push([at, len]), b.slice(at, at + len)) } };
}
const joined = (parts: Uint8Array[]): Uint8Array => cat(...parts);

describe('videoParts', () => {
  it('reads only the start and the index at the end of an MP4, and puts the index before the samples', async () => {
    const index = moov([24, 500], [600]);
    const file = cat(ftyp, mdat(1000), index);
    const { reads, reader } = recording(file);
    const video = (await videoParts(reader, 100))!;
    expect(video.longer).toBe(true);
    expect(reads).toEqual([[0, 100], [ftyp.length + 1008, 16], [ftyp.length + 1008, index.length]]);
    // ftyp, the index, then the rest of the start: every sample offset moved by the size of the index
    const moved = moov([24 + index.length, 500 + index.length], [600 + index.length]);
    expect(joined(video.parts)).toEqual(cat(ftyp, moved, file.subarray(ftyp.length, 100)));
  });

  it('leaves the file as it is when the index is within the start', async () => {
    const file = cat(ftyp, moov([200], []), mdat(1000));
    const { reads, reader } = recording(file);
    const video = (await videoParts(reader, 200))!;
    expect(joined(video.parts)).toEqual(file.subarray(0, 200));
    expect(reads).toEqual([[0, 200]]);
  });

  it('reads the rest of an index that starts within the start, without moving the samples', async () => {
    const index = moov([24], []);
    const file = cat(ftyp, mdat(40), index, box('free', new Uint8Array(300)));
    const video = (await videoParts(recording(file).reader, ftyp.length + 48 + 10))!;
    expect(joined(video.parts)).toEqual(file.subarray(0, ftyp.length + 48 + index.length));
  });

  it('gives up on an MP4 without an index, or with one too large to read', async () => {
    expect(await videoParts(recording(cat(ftyp, mdat(1000))).reader, 100)).toBeNull();
    const huge = cat(ftyp, mdat(100), be32(VIDEO_THUMB_MOOV_MAX + 9), 'moov', new Uint8Array(100));
    expect(await videoParts(recording(huge).reader, 64)).toBeNull();
  });

  it('takes the start of other containers, and says whether reading more could help', async () => {
    const mkv = cat([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(500));
    expect(await videoParts(recording(mkv).reader, 100)).toEqual({ parts: [mkv.subarray(0, 100)], longer: true });
    const avi = cat('RIFF', be32(0), 'AVI ', new Uint8Array(500));
    expect(await videoParts(recording(avi).reader, 100)).toEqual({ parts: [avi.subarray(0, 100)], longer: false });
    // The whole file is in the start
    expect(await videoParts(recording(mkv).reader, 1000)).toEqual({ parts: [mkv], longer: false });
  });
});

describe('videoThumb', () => {
  /** A video element: what it does once it gets a source is up to the test */
  class FakeVideo extends EventTarget {
    videoWidth = 0;
    videoHeight = 0;
    muted = false;
    set src(_url: string) {
      queueMicrotask(() => behave(this, videos.indexOf(this)));
    }
    removeAttribute(): void {}
    load(): void {}
  }
  const loads = (v: FakeVideo): void => {
    v.videoWidth = 1920;
    v.videoHeight = 1080;
    v.dispatchEvent(new Event('loadeddata'));
  };
  const fails = (v: FakeVideo): void => void v.dispatchEvent(new Event('error'));

  let behave: (v: FakeVideo, nth: number) => void;
  let videos: FakeVideo[];
  let canvases: { width: number; height: number }[];
  let alpha: number;
  let file: Uint8Array;
  let ranges: string[];
  const serve = async (_url: string, init: { headers: { Range: string } }): Promise<Response> => {
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range)!;
    ranges.push(init.headers.Range);
    return new Response(file.slice(Number(from), Number(to) + 1), { status: 206 });
  };
  const make = (key: string, signal = new AbortController().signal, remote = false) => videoThumb(`asset://${key}`, key, file.length, 480, signal, remote);
  const settle = () => new Promise((r) => setTimeout(r));

  beforeEach(() => {
    behave = loads;
    videos = [];
    canvases = [];
    alpha = 255;
    file = cat('RIFF', new Uint8Array(100));
    ranges = [];
    vi.stubGlobal('fetch', serve);
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag === 'video') {
          videos.push(new FakeVideo());
          return videos.at(-1);
        }
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: () => {}, getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8Array(w * h * 4).fill(alpha) }) }),
          toBlob: (done: (b: Blob) => void) => done(new Blob(['frame'])),
        };
        canvases.push(canvas);
        return canvas;
      },
    });
    let n = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${n++}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('draws the first frame at the asked size and makes it only once', async () => {
    const made = await make('once');
    expect(made).toMatch(/^blob:/);
    expect(canvases[0]).toMatchObject({ width: 480, height: 270 });
    expect(await make('once')).toBe(made);
    expect(videos).toHaveLength(1);
    expect(ranges).toHaveLength(1);
  });

  it('keeps the icon, without reading again, when the frame does not come out opaque', async () => {
    alpha = 0;
    expect(await make('blank')).toBeNull();
    expect(await make('blank')).toBeNull();
    expect(videos).toHaveLength(1);
  });

  it('reads more of a file that does not load, and tries the longest read twice', async () => {
    file = cat([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(9 * 1024 * 1024));
    behave = fails;
    expect(await make('long')).toBeNull();
    expect(ranges).toEqual(['bytes=0-1023999', 'bytes=0-8388607']);
    expect(videos).toHaveLength(3);
  });

  it('reads only the start of a file over the network', async () => {
    file = cat([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(9 * 1024 * 1024));
    behave = fails;
    expect(await make('far', undefined, true)).toBeNull();
    expect(ranges).toEqual(['bytes=0-1023999']);
    // Still tried twice, on what was read
    expect(videos).toHaveLength(2);
  });

  it('does not wait the whole time limit before reading more', async () => {
    vi.useFakeTimers();
    file = cat([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(2 * 1024 * 1024));
    // The first one stalls; the longer read loads
    behave = (v, nth) => (nth ? loads(v) : undefined);
    const made = make('stalls');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await made).toMatch(/^blob:/);
    expect(videos).toHaveLength(2);
  });

  it('gives up on a video that never loads', async () => {
    vi.useFakeTimers();
    behave = () => {};
    const made = make('hangs');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await made).toBeNull();
    expect(await make('hangs')).toBeNull();
    expect(videos).toHaveLength(1);
  });

  it('does not count the time of reading in the time limit', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async (url: string, init: { headers: { Range: string } }) => {
      await new Promise((r) => setTimeout(r, 60_000));
      return serve(url, init);
    });
    const made = make('slow');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await made).toMatch(/^blob:/);
  });

  it('makes two at a time. One waiting can be given up; one being read keeps its slot until the read ends', async () => {
    const reads: (() => void)[] = [];
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', (url: string, init: { headers: { Range: string }; signal: AbortSignal }) => {
      signals.push(init.signal);
      return new Promise((resolve) => reads.push(() => resolve(serve(url, init))));
    });
    const stops = [new AbortController(), new AbortController(), new AbortController(), new AbortController()];
    const made = stops.map((c, i) => make(`line ${i}`, c.signal));
    await settle();
    expect(reads).toHaveLength(2);
    // Waiting: leaves the line
    stops[2].abort();
    await expect(made[2]).rejects.toThrow();
    // Being read: the caller is done with it, the read goes on and no other one starts
    stops[0].abort();
    await expect(made[0]).rejects.toThrow();
    await settle();
    expect(reads).toHaveLength(2);
    expect(signals[0].aborted).toBe(false);
    // Shown again: waits for the same read
    const again = make('line 0');
    await settle();
    expect(reads).toHaveLength(2);
    reads[0]();
    expect(await again).toMatch(/^blob:/);
    await settle();
    expect(reads).toHaveLength(3);
    reads[1]();
    reads[2]();
    expect(await made[1]).toMatch(/^blob:/);
    expect(await made[3]).toMatch(/^blob:/);
    // line 2 was never read
    expect(ranges).toHaveLength(3);
  });

  it('drops a read that hangs, without remembering it', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', (_url: string, init: { signal: AbortSignal }) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))));
    const made = make('stuck');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await made).toBeNull();
    vi.stubGlobal('fetch', serve);
    expect(await make('stuck')).toMatch(/^blob:/);
  });
});
