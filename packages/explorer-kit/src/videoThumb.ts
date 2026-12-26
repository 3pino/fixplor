// Thumbnails of videos for the icon view. Only the start of the file is read through Range, and for MP4 its index
// (`moov`) wherever it is, then decoded from memory (blob:), so that no more than that is read. Every WebView plays
// blob:, while WebKitGTK (Linux) cannot play media from the fixdav: scheme. Thumbnails are made a few at a time and
// remembered as object URLs.

import { urlReader, type Reader } from './details';

/**
 * Bytes read from the start: one answer of the asset protocol (1000 KiB), then more for a first frame that needs it
 * (not over the network, where that would be 8 MiB more traffic)
 */
const HEADS = [1000 * 1024, 8 * 1024 * 1024];
/** A larger MP4 index is not read */
export const VIDEO_THUMB_MOOV_MAX = 6 * 1024 * 1024;
/**
 * How long the decoder may take for one file in all (a broken file must not hold the queue; reading does not count),
 * and how long before reading more of it
 */
const TIMEOUT_MS = 15_000;
const RETRY_MS = 5_000;
/** A read that has not ended by now is taken to hang, and dropped so that it does not keep its slot */
const STUCK_MS = 5 * 60_000;
/** Thumbnails made at the same time */
const PARALLEL = 2;
/** Thumbnails remembered (the oldest one is released first) */
const CACHE_MAX = 200;

const ascii = (b: Uint8Array, at: number): string => String.fromCharCode(...b.subarray(at, at + 4));
const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** MP4, MOV and their relatives: a chain of top-level boxes */
const FIRST_BOXES = ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'];
/** The first bytes of Matroska and WebM */
const EBML = [0x1a, 0x45, 0xdf, 0xa3];
/** The boxes that lead to the sample offsets */
const PARENTS = ['trak', 'mdia', 'minf', 'stbl'];

type Box = { size: number; header: number; type: string };

/** The box that starts with `h`, at `at` of a file (or of a box) ending at `end` */
function boxAt(h: Uint8Array, at: number, end: number): Box | null {
  if (h.length < 8) return null;
  let size = view(h).getUint32(0);
  let header = 8;
  if (size === 1) {
    if (h.length < 16) return null;
    size = Number(view(h).getBigUint64(8));
    header = 16;
  } else if (size === 0) size = end - at;
  return size < header ? null : { size, header, type: ascii(h, 4) };
}

/** Adds `by` to every sample offset (stco, co64) of the boxes in `moov` between `from` and `to` */
function shiftOffsets(moov: Uint8Array, from: number, to: number, by: number): void {
  for (let at = from; at < to; ) {
    const box = boxAt(moov.subarray(at, to), at, to);
    if (!box || at + box.size > to) return;
    const body = at + box.header;
    if (PARENTS.includes(box.type)) shiftOffsets(moov, body, at + box.size, by);
    else if (box.type === 'stco' || box.type === 'co64') {
      const v = view(moov);
      const width = box.type === 'co64' ? 8 : 4;
      const count = Math.min(v.getUint32(body + 4), Math.floor((box.size - box.header - 8) / width));
      for (let i = 0, p = body + 8; i < count; i++, p += width) {
        if (width === 8) v.setBigUint64(p, v.getBigUint64(p) + BigInt(by));
        else v.setUint32(p, v.getUint32(p) + by);
      }
    }
    at += box.size;
  }
}

/** `parts`, put together, give the start of the video. `longer` when reading more could show what these cannot */
export type VideoParts = { parts: Uint8Array[]; longer: boolean };

/**
 * The first `headSize` bytes of the video, and for MP4 the index, which cameras often write at the end.
 * null when a part of the file is of no use (an MP4 without a readable index).
 */
export async function videoParts(r: Reader, headSize: number): Promise<VideoParts | null> {
  const head = await r.read(0, headSize);
  const boxes = head.length >= 8 && FIRST_BOXES.includes(ascii(head, 4));
  const longer = head.length < r.size && (boxes || EBML.every((byte, i) => head[i] === byte));
  const whole = (...parts: Uint8Array[]): VideoParts => ({ parts, longer });
  if (head.length >= r.size || !boxes) return whole(head);
  let ftyp = 0;
  let moov: (Box & { at: number }) | null = null;
  for (let at = 0, i = 0; i < 64 && at + 8 <= r.size && !moov; i++) {
    const box = boxAt(at + 16 <= head.length ? head.subarray(at, at + 16) : await r.read(at, 16), at, r.size);
    if (!box) break;
    if (at === 0 && box.type === 'ftyp') ftyp = box.size;
    if (box.type === 'moov') moov = { ...box, at };
    at += box.size;
  }
  if (!moov) return null;
  const end = moov.at + moov.size;
  if (end <= head.length) return whole(head);
  if (moov.size > VIDEO_THUMB_MOOV_MAX) return null;
  // The index starts within the head: the samples before it are all there, so the file stays as it is
  if (moov.at < head.length) return whole(head, await r.read(head.length, end - head.length));
  // The index is at the end: it goes before the samples (as in a "faststart" file), so that what is missing is the
  // end of the file. The samples move by its size, and it says so
  const index = (await r.read(moov.at, moov.size)).slice();
  if (index.length < moov.size) return null;
  shiftOffsets(index, moov.header, index.length, moov.size);
  return whole(head.subarray(0, ftyp), index, head.subarray(ftyp));
}

/** Resolves true on the event; false on an error or after `ms` */
function until(video: HTMLVideoElement, event: string, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      video.removeEventListener(event, yes);
      video.removeEventListener('error', no);
      resolve(ok);
    };
    const yes = (): void => done(true);
    const no = (): void => done(false);
    const timer = setTimeout(no, ms);
    video.addEventListener(event, yes);
    video.addEventListener('error', no);
  });
}

/**
 * Draws the first frame of a video, its longer side at most `px`. undefined when the video did not load within
 * `ms` (the first frame may be incomplete), null when it loads but has no picture to show.
 */
async function firstFrame(source: Blob, px: number, ms: number): Promise<string | null | undefined> {
  const src = URL.createObjectURL(source);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  try {
    const loaded = until(video, 'loadeddata', ms);
    video.src = src;
    if (!(await loaded)) return undefined;
    // Sound only (also a picture in a format the decoder does not know)
    if (!video.videoWidth || !video.videoHeight) return null;
    const scale = Math.min(1, px / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    // A frame of a video is opaque. Blank or partly transparent means that the decoder could not give its picture
    // to the canvas (seen with hardware decoding on WebKitGTK): keep the icon rather than show a broken picture
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return null;
    const toBlob = (type: string) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, 0.85));
    const made = (await toBlob('image/webp')) ?? (await toBlob('image/png'));
    return made ? URL.createObjectURL(made) : null;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(src);
  }
}

const cache = new Map<string, string | null>();
/** Thumbnails being made. One that has started is finished even when nobody waits for it any more */
const making = new Map<string, Promise<string | null>>();
let running = 0;
const waiting: (() => void)[] = [];

function release(): void {
  running--;
  waiting.shift()?.();
}

/** Waits for a free slot; an aborted caller leaves the line */
function slot(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = (): void => {
      signal.removeEventListener('abort', leave);
      running++;
      resolve();
    };
    const leave = (): void => {
      waiting.splice(waiting.indexOf(start), 1);
      reject(signal.reason);
    };
    if (signal.aborted) reject(signal.reason);
    else if (running < PARALLEL) start();
    else {
      waiting.push(start);
      signal.addEventListener('abort', leave);
    }
  });
}

function remember(key: string, made: string | null): void {
  cache.set(key, made);
  if (cache.size <= CACHE_MAX) return;
  const [old, url] = cache.entries().next().value!;
  cache.delete(old);
  if (url) URL.revokeObjectURL(url);
}

async function make(url: string, size: number, px: number, heads: number[], signal: AbortSignal): Promise<string | null> {
  let left = TIMEOUT_MS;
  const draw = async (blob: Blob, ms: number): Promise<string | null | undefined> => {
    const from = Date.now();
    const made = await firstFrame(blob, px, Math.min(ms, left));
    left -= Date.now() - from;
    return made;
  };
  for (const [i, headSize] of heads.entries()) {
    const read = await videoParts(urlReader(url, size, signal), headSize);
    if (!read) return null;
    const retry = read.longer && i + 1 < heads.length;
    const blob = new Blob(read.parts as BlobPart[]);
    let made = await draw(blob, retry ? RETRY_MS : TIMEOUT_MS);
    // WebKitGTK now and then fails on a cut-off file that it can read on the next try
    if (made === undefined && !retry && read.longer) made = await draw(blob, TIMEOUT_MS);
    if (made !== undefined) return made;
    if (!retry) break;
  }
  return null;
}

/** Reads and draws one video, and remembers what came of it */
async function makeAndRemember(k: string, url: string, size: number, px: number, heads: number[]): Promise<string | null> {
  const stuck = new AbortController();
  const timer = setTimeout(() => stuck.abort(), STUCK_MS);
  try {
    const made = size > 0 ? await make(url, size, px, heads, stuck.signal) : null;
    remember(k, made);
    return made;
  } catch {
    // It could not be read this time: not remembered, so it is tried again the next time it is shown
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** `made`, or a rejection as soon as `signal` aborts (the making goes on) */
function unlessAborted<T>(made: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const leave = (): void => reject(signal.reason);
    if (signal.aborted) return leave();
    signal.addEventListener('abort', leave);
    void made.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
  });
}

/**
 * A thumbnail of the video at `url` (`size` bytes), its longer side at most `px`, as an object URL, or null when it
 * cannot be made. The same `key` is made once (put the date and the size in it). With `remote` (the file is read
 * over the network), only the shorter start is read.
 * Aborting `signal` rejects. One still waiting for its turn is then given up. One being read is finished and keeps
 * its slot until then: aborting fetch does not stop the read behind the app's own protocols, so a freed slot would
 * let the reads pile up.
 */
export async function videoThumb(url: string, key: string, size: number, px: number, signal: AbortSignal, remote = false): Promise<string | null> {
  const k = `${key}@${px}`;
  if (cache.has(k)) return cache.get(k)!;
  let job = making.get(k);
  if (!job) {
    await slot(signal);
    // Another tile may have made it, or started to, while this one waited
    job = making.get(k);
    if (job || cache.has(k) || signal.aborted) release();
    signal.throwIfAborted();
    if (cache.has(k)) return cache.get(k)!;
    if (!job) {
      job = makeAndRemember(k, url, size, px, remote ? HEADS.slice(0, 1) : HEADS).finally(() => {
        making.delete(k);
        release();
      });
      making.set(k, job);
    }
  }
  return unlessAborted(job, signal);
}
