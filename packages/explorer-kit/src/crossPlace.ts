import { ByteTally, countSizes, type BytesTold } from './bytes';
import { baseName, childPath, parentOf, stagingName } from './path';
import { explorerTasks } from './stores/tasks.svelte';
import { nameFor, shownName } from './names';
import {
  abortError,
  canTrash,
  compareTree,
  errorCodeOf,
  findEntry,
  holdsTree,
  isAbortError,
  limiter,
  listAll,
  nodeOf,
  pickTree,
  readTree,
  takeAwayTree,
  type TreeNode,
  type TreeSnapshot,
} from './placeOps';
import { copyName, type TransferItem, type TransferOp } from './transfer';
import type { ByteProgress, DirIndexLike, Entry, EntryUrls, ExplorerApi } from './types';

/** 他の置き場所でコピー・切り取りしたもの。貼り付ける側は、自分のバッファより新しい（at）ときだけ貼る */
export type ForeignPaste = {
  op: TransferOp;
  items: readonly TransferItem[];
  /** コピー・切り取りした時刻（ms） */
  at: number;
  /** 元の置き場所の名前 */
  label: string;
  source: CrossSource;
  /** 切り取りを移し終えた項目を、元のバッファから外す */
  done(paths: readonly string[]): void;
};

export type CrossSource = { api: ExplorerApi; urls: EntryUrls; index: DirIndexLike; trash: boolean };
export type CrossDest = { api: ExplorerApi; index: DirIndexLike; trash?: boolean; urls?: EntryUrls };

export type CrossResult = {
  /** 運び終えた項目（元のパス） */
  done: string[];
  /** 同名があったので運ばなかった項目（元のパス） */
  skipped: string[];
  failed: { path: string; message: string }[];
  /**
   * Cut items that are complete at the destination but whose source was not (fully) removed. They are listed in `failed` too.
   * `sourceIntact` is false when part of the source is already gone: then the destination holds the only complete copy.
   */
  copied?: CrossCopied[];
  /** Destination paths of unfinished copies that could not be cleaned up (for example, the connection was lost). */
  leftovers?: string[];
  aborted?: boolean;
};

export type CrossApplied = {
  item: TransferItem;
  name: string;
  to: string;
  /** Source trash ID when `op === 'move'` moved the source item into restorable trash. */
  trashId?: string;
  /** What the pasted item looked like at the destination (a cut, or a copy into a place without a trash). */
  snapshot?: TreeSnapshot;
  sourceSnapshot?: TreeSnapshot;
  /** Per-file SHA-256 chunk digests keyed by the source's relative path (`''` for a single file). */
  digests?: ReadonlyMap<string, Uint8Array[]>;
  /** Source relative path → destination relative path, only where they differ (a name the destination cannot hold) */
  renamed?: Renamed;
};

/** Relative paths inside one item that are written differently on the other side */
export type Renamed = ReadonlyMap<string, string>;

/** `map`, keyed by the relative paths of one side, keyed by those of the other */
export function rekey<T>(map: ReadonlyMap<string, T>, renamed: Renamed | undefined): ReadonlyMap<string, T> {
  return renamed?.size ? new Map([...map].map(([rel, value]) => [renamed.get(rel) ?? rel, value])) : map;
}

/**
 * The names that the items of one folder get at the destination: `wanted`, or the name the destination can hold. Two
 * that would get the same name are told apart like a copy in the same folder
 */
function namesThere(children: readonly Entry[], wanted: (child: Entry) => string): string[] {
  const names = children.map(wanted);
  const taken = new Set(names.filter((name, i) => name === children[i].name));
  children.forEach((child, i) => {
    if (names[i] === child.name) return;
    if (taken.has(names[i])) names[i] = copyName(names[i], child.kind === 'dir' ? 'dir' : 'file', (n) => taken.has(n));
    taken.add(names[i]);
  });
  return names;
}

export type CrossCopied = CrossApplied & { sourceIntact: boolean };

export type CrossOptions = {
  op: TransferOp;
  items: readonly TransferItem[];
  destDir: string;
  from: CrossSource;
  to: CrossDest;
  errorText: (e: unknown) => string;
  /** 既定は fetch */
  read?: (url: string, signal?: AbortSignal) => Promise<Blob>;
  onFile?: (name: string) => void;
  /** ルートの 1 件が進んだとき */
  onItem?: (done: number, total: number, name: string) => void;
  /** The bytes carried, when the places carry files without passing the screen and tell how far they are */
  onBytes?: BytesTold;
  /** Names for what is below the items (source relative path → destination relative path), to put them back as they were */
  renamed?: Renamed;
  /** Called once with completed items in input order (excludes skipped, failed, and aborted items). */
  onApplied?: (applied: CrossApplied[]) => void;
  /** 同時に進める操作（ファイル 1 件を運ぶ・フォルダを作って中を読む・元を消す）の数（既定 4） */
  concurrency?: number;
  signal?: AbortSignal;
};

const CROSS_CONCURRENCY = 4;

const tellsAcross = (api: ExplorerApi): boolean => !!api.carriesBytes || !!api.carriesBytesAcross;

/** Whether every file of a transfer between the two is carried by a call that tells its bytes */
const tellsBytes = (from: ExplorerApi, to: ExplorerApi): boolean =>
  (tellsAcross(to) && ((!!to.putNative && !!from.nativePath) || (!!to.putFrom && !!from.serverRef))) ||
  (tellsAcross(from) && !!from.getNative && !!to.nativePath);

async function fetchBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(url, { signal, cache: 'no-store' });
  if (!res.ok) throw new Error(`読み込みに失敗しました。エラー ${res.status}`);
  return res.blob();
}

/** The copy is complete and was read back, but the source could not be (fully) removed. */
class SourceKeptError extends Error {
  constructor(
    message: string,
    readonly sourceIntact: boolean,
    readonly snapshot: TreeSnapshot,
  ) {
    super(message);
  }
}

type Trace = { read: Map<string, TreeNode>; original?: TreeSnapshot; attempted: boolean; made: boolean; plannedTrash: boolean; digests: Map<string, Uint8Array[]>; renamed: Map<string, string> };

const CHUNK = 4 * 1024 * 1024;
const RANGE_AFTER = 64 * 1024 * 1024;
const PROXY_MAX = 256 * 1024 * 1024;
const CR_RE = /^bytes (\d+)-(\d+)\/(\d+)$/;

class RangeUnsupportedError extends Error {}

async function hashes(blob: Blob): Promise<Uint8Array[]> {
  const result: Uint8Array[] = [];
  for (let pos = 0; pos < blob.size; pos += CHUNK) {
    const bytes = await blob.slice(pos, pos + CHUNK).arrayBuffer();
    result.push(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  }
  return result;
}

/**
 * Native transfers or large remote files can exceed the proxy's whole-response limit.
 * Tauri's asset protocol caps each 206 response at 1000 KiB, so stitch consecutive 206 slices until `end`.
 */
async function readPart(url: string, start: number, end: number, total?: number): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(end - start);
  let pos = start;
  let seenTotal = total;
  while (pos < end) {
    const res = await fetch(url, { cache: 'no-store', headers: { Range: `bytes=${pos}-${end - 1}` } });
    const cr = res.headers.get('Content-Range');
    // Answers of a place that cannot read a part: the whole file (200), 501 for a part after the start, and an unknown
    // length (`/*`) for the start
    if ((res.status === 200 && pos === start) || res.status === 501 || (res.status === 206 && cr?.endsWith('/*'))) {
      res.body?.cancel?.().catch(() => {});
      throw new RangeUnsupportedError('範囲を確認できないため元を残しました');
    }
    const m = cr ? CR_RE.exec(cr) : null;
    if (res.status !== 206 || !m) throw new Error('範囲を確認できないため元を残しました');
    const rs = Number(m[1]);
    const re = Number(m[2]);
    const rt = Number(m[3]);
    if (!Number.isSafeInteger(rs) || !Number.isSafeInteger(re) || !Number.isSafeInteger(rt)) {
      throw new Error('範囲を確認できないため元を残しました');
    }
    if (rs !== pos || re < rs || re >= end) throw new Error('範囲を確認できないため元を残しました');
    if (seenTotal !== undefined && rt !== seenTotal) throw new Error('内容の長さが合わないため元を残しました');
    if (re >= rt) throw new Error('内容の長さが合わないため元を残しました');
    seenTotal = rt;
    const data = new Uint8Array(await res.arrayBuffer());
    const got = re - rs + 1;
    if (got === 0 || data.length !== got) throw new Error('内容の長さが合わないため元を残しました');
    out.set(data, pos - start);
    pos += got;
  }
  return out;
}

/** Computes SHA-256 chunk digests by reading bounded Range slices so files over PROXY_MAX (256 MiB) never hit 413. */
async function hashesByRange(url: string, size: number): Promise<Uint8Array[]> {
  const result: Uint8Array[] = [];
  for (let pos = 0; pos < size; pos += CHUNK) {
    const end = Math.min(size, pos + CHUNK);
    const bytes = await readPart(url, pos, end, size);
    result.push(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  }
  return result;
}

function sameDigests(a: readonly Uint8Array[], b: readonly Uint8Array[]): boolean {
  return a.length === b.length && a.every((h, i) => h.length === b[i].length && h.every((v, j) => v === b[i][j]));
}

export async function verifyDigests(url: string, size: number, sent: readonly Uint8Array[], read = fetchBlob): Promise<boolean> {
  if (!globalThis.crypto?.subtle) throw new Error('内容を照合できません');
  if (read === fetchBlob && size > RANGE_AFTER) {
    try {
      return sameDigests(sent, await hashesByRange(url, size));
    } catch (e) {
      if (!(e instanceof RangeUnsupportedError) || size > PROXY_MAX) throw e;
    }
  }
  const received = await read(url);
  if (received.size !== size) return false;
  return sameDigests(sent, await hashes(received));
}

/** Re-read both versions, including after trash restoration or a failed removal. `expected` and `digests` are keyed as `a` is */
export async function verifyPair(
  a: CrossSource, left: string, b: CrossDest, right: string, expected: TreeSnapshot, read = fetchBlob, digests?: ReadonlyMap<string, Uint8Array[]>,
  renamed?: Renamed,
): Promise<void> {
  const mismatch = () => new Error('両方の内容が一致することを確認できないため、削除しませんでした');
  if (!b.urls) throw mismatch();
  for (const [rel, n] of expected) {
    if (n.link) throw mismatch();
    if (n.kind === 'dir') continue;
    const x = await findEntry(a.api, rel ? childPath(left, rel) : left);
    const y = await findEntry(b.api, rel ? childPath(right, renamed?.get(rel) ?? rel) : right);
    if (!x || !y || x.symlink || y.symlink) throw mismatch();
    const sent = digests?.get(rel);
    if (sent) {
      if (!(await verifyDigests(b.urls.readUrl(y), n.size, sent, read))) throw mismatch();
      continue;
    }
    let useWhole = !(read === fetchBlob && n.size > RANGE_AFTER);
    if (!useWhole) {
      try {
        for (let pos = 0; pos < n.size; pos += CHUNK) {
          const end = Math.min(n.size, pos + CHUNK);
          const [l, r] = await Promise.all([readPart(a.urls.readUrl(x), pos, end, n.size), readPart(b.urls.readUrl(y), pos, end, n.size)]);
          if (l.some((v, i) => v !== r[i])) throw mismatch();
        }
      } catch (e) {
        if (e instanceof RangeUnsupportedError && n.size <= PROXY_MAX) useWhole = true;
        else throw e;
      }
    }
    if (useWhole) {
      const first = await read(a.urls.readUrl(x));
      const second = await read(b.urls.readUrl(y));
      if (first.size !== second.size || first.size !== n.size) throw mismatch();
      const chunk = 1024 * 1024;
      for (let pos = 0; pos < first.size; pos += chunk) {
        const l = new Uint8Array(await first.slice(pos, pos + chunk).arrayBuffer());
        const r = new Uint8Array(await second.slice(pos, pos + chunk).arrayBuffer());
        if (l.some((v, i) => v !== r[i])) throw mismatch();
      }
    }
  }
  // Recheck the side being removed, including on retries and after trash restoration.
  if (a.api.moveStreams) for (const rel of expected.keys()) await a.api.moveStreams(rel ? childPath(left, rel) : left);
}

/** Windows では、ウイルス対策などが開いているあいだは付け替えが失敗するので、試し直す */
const RENAME_RETRY_MS = 500;
const RENAME_RETRY_FOR_MS = 5000;

/** `stop` が true なら、やり直さない */
export async function renameStaged(api: Pick<ExplorerApi, 'move'>, from: string, to: string, stop: () => boolean): Promise<void> {
  const deadline = Date.now() + RENAME_RETRY_FOR_MS;
  for (;;) {
    try {
      await api.move(from, to, false);
      return;
    } catch (e) {
      const code = errorCodeOf(e);
      // `partial` は、付け替えは済み、結果を読めなかっただけ
      if (code === 'partial') return;
      if (code === 'exists' || code === 'not_found' || code === 'aborted' || Date.now() >= deadline) throw e;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS));
      if (stop()) throw e;
    }
  }
}

/**
 * 宛先に同名があるものは運ばない（上書きしない）。切り取りの元は、全部運べた項目だけ消す。
 * A final name is not an ownership token. Report incomplete items instead of deleting by path.
 * 結果の並びは、渡された項目の順
 */
export async function crossTransfer(o: CrossOptions): Promise<CrossResult> {
  const read = o.read ?? fetchBlob;
  const isAborted = (): boolean => o.signal?.aborted === true;
  if (isAborted()) return { done: [], skipped: [], failed: [], aborted: true };
  /** What the destination can write of a name. A place that does not tell is taken to hold only UTF-8 */
  const form = o.to.api.nameForm ?? 'text';
  const join = (rel: string, name: string): string => (rel === '' ? name : `${rel}/${name}`);
  const limit = limiter(Math.max(1, o.concurrency ?? CROSS_CONCURRENCY));
  const existing = new Set((await listAll(o.to.api, o.destDir)).map((e) => e.name));
  // What the names there read as (those that are not UTF-8 are the names they read as to the user)
  const readings = new Set([...existing].map(shownName).filter((n) => !n.includes('\uFFFD')));
  if (isAborted()) return { done: [], skipped: [], failed: [], aborted: true };
  const parents = new Map<string, Promise<Entry[]>>();
  const entryOf = async (path: string): Promise<Entry> => {
    let found: Entry | null | undefined;
    if (o.from.api.stat) found = await limit(() => findEntry(o.from.api, path));
    else {
      const dir = parentOf(path);
      if (!parents.has(dir)) parents.set(dir, listAll(o.from.api, dir));
      found = (await parents.get(dir)!).find((e) => e.path === path);
    }
    if (!found) throw new Error('元の項目が見つかりません');
    return found;
  };

  const tally = o.onBytes && tellsBytes(o.from.api, o.to.api) ? new ByteTally(o.onBytes) : null;

  /** ファイル 1 件を運ぶ。このデバイスのパスやサーバーの場所で渡せるなら、中身を画面に通さない */
  async function carryFile(e: Entry, target: string, rel: string, trace: Trace): Promise<void> {
    /** The arguments after the paths, only those there are */
    const rest = (): [AbortSignal?, ByteProgress?] => (tally ? [o.signal, tally.call()] : o.signal !== undefined ? [o.signal] : []);
    const fromNative = o.to.api.putNative ? (o.from.api.nativePath?.(e.path) ?? null) : null;
    if (fromNative !== null) {
      trace.attempted = true;
      await o.to.api.putNative!(target, fromNative, ...rest());
      return;
    }
    const toNative = o.from.api.getNative ? (o.to.api.nativePath?.(target) ?? null) : null;
    if (toNative !== null) {
      trace.attempted = true;
      await o.from.api.getNative!(e.path, toNative, ...rest());
      return;
    }
    const onServer = o.to.api.putFrom ? (o.from.api.serverRef?.(e.path) ?? null) : null;
    if (onServer !== null) {
      trace.attempted = true;
      await o.to.api.putFrom!(target, onServer, ...rest());
      return;
    }
    const blob = await read(o.from.urls.readUrl(e), o.signal);
    if (blob.size === e.size && globalThis.crypto?.subtle) trace.digests.set(rel, await hashes(blob));
    if (isAborted()) throw abortError();
    trace.attempted = true;
    const handle = o.to.api.upload(target, new File([blob], e.name, { type: e.mime ?? blob.type }), undefined, { createOnly: true });
    const onAbort = (): void => handle.abort();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await handle.promise;
    } finally {
      o.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 運ぶ。フォルダの中身は同時に進め、全部が終わってから、最初の失敗を返す（途中で止めない） */
  async function carry(e: Entry, target: string, rel: string, destRel: string, trace: Trace): Promise<void> {
    if (isAborted()) throw abortError();
    if (e.symlink) throw new Error('リンクを含むため、別の場所へ送れません');
    const refused = o.from.api.refusal?.(e.path);
    if (refused) throw new Error(refused);
    const zone = o.op === 'move' && o.from.api.moveStreams ? await limit(() => o.from.api.moveStreams!(e.path)) : null;
    if (trace.original && trace.original.get(rel)?.kind !== e.kind) throw new Error('元が変わったため、移動を中止しました');
    trace.read.set(rel, nodeOf(e));
    if (e.kind === 'dir') {
      const children = await limit(async () => {
        if (isAborted()) throw abortError();
        trace.attempted = true;
        const list = await listAll(o.from.api, e.path);
        await o.to.api.mkdir(target);
        trace.made = true;
        if (zone) await o.to.api.putZone?.(target, zone).catch(() => {});
        if (isAborted()) throw abortError();
        return list;
      });
      const names = namesThere(children, (child) => o.renamed?.get(join(rel, child.name))?.split('/').pop() ?? nameFor(form, child.name));
      const results = await Promise.allSettled(
        children.map((child, i) => {
          const [childRel, childDest] = [join(rel, child.name), join(destRel, names[i])];
          if (childDest !== childRel) trace.renamed.set(childRel, childDest);
          return carry(child, childPath(target, names[i]), childRel, childDest, trace);
        }),
      );
      if (isAborted()) throw abortError();
      const bad = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (bad) throw bad.reason;
      return;
    }
    await limit(async () => {
      if (isAborted()) throw abortError();
      await carryFile(e, target, rel, trace);
      if (zone) await o.to.api.putZone?.(target, zone).catch(() => {});
    });
    o.onFile?.(e.name);
  }

  async function removeSource(item: TransferItem, target: string, trace: Trace): Promise<{ trashId: string; snapshot: TreeSnapshot }> {
    // Any doubt leaves both sides in place.
    const expected = rekey(trace.read, trace.renamed);
    const made = await readTree(o.to.api, target, expected);
    if (!made || made.size !== expected.size || !holdsTree(made, expected)) throw new Error('内容が一致せず、移動を中止しました');
    const snapshot = pickTree(made, expected);
    const now0 = await readTree(o.from.api, item.path, trace.read);
    if (!now0 || compareTree(trace.read, now0) === 'changed') throw new Error('元が変わったため、移動を中止しました');
    await verifyPair(o.from, item.path, o.to, target, trace.read, read, trace.digests, trace.renamed);
    const final = await readTree(o.to.api, target, snapshot);
    const finalState = final ? compareTree(snapshot, final) : 'changed';
    if (!final || finalState === 'changed') throw new Error('貼り付け先を確認できないため、元を残しました');
    const now = await readTree(o.from.api, item.path, trace.read);
    const nowState = now ? compareTree(trace.read, now) : 'changed';
    if (!now || nowState === 'changed') throw new Error('元が変わったため、移動を中止しました');
    // Untrusted (missing or coarse) timestamps cannot prove a side stayed unchanged: re-read both sides' bytes right before deleting.
    if (nowState === 'unknown' || finalState === 'unknown') {
      await verifyPair(o.from, item.path, o.to, target, trace.read, read, undefined, trace.renamed);
      const finalAgain = await readTree(o.to.api, target, snapshot);
      if (!finalAgain || compareTree(snapshot, finalAgain) === 'changed') throw new Error('貼り付け先を確認できないため、元を残しました');
      const nowAgain = await readTree(o.from.api, item.path, trace.read);
      if (!nowAgain || compareTree(trace.read, nowAgain) === 'changed') throw new Error('元が変わったため、移動を中止しました');
    }
    if (isAborted()) throw abortError();
    try {
      return { trashId: await takeAwayTree(o.from, item.path, trace.read, trace.plannedTrash), snapshot };
    } catch (e) {
      const left = await readTree(o.from.api, item.path, trace.read).catch(() => undefined);
      if (left === null) return { trashId: '', snapshot };
      const intact = left !== undefined && compareTree(trace.read, left) === 'same';
      throw new SourceKeptError(
        intact
          ? `コピー済み。元は削除できませんでした: ${o.errorText(e)}`
          : `コピー済み。元の一部が残っている可能性があります: ${o.errorText(e)}`,
        intact,
        snapshot,
      );
    }
  }

  type Outcome =
    | { kind: 'done'; applied: CrossApplied }
    | { kind: 'skipped' }
    | { kind: 'aborted'; left?: string }
    | { kind: 'failed'; message: string; left?: string; copied?: CrossCopied };
  let processed = 0;
  const total = o.items.length;
  const carried: TransferItem[] = [];
  const counting = new AbortController();
  const stopCounting = (): void => counting.abort();
  o.signal?.addEventListener('abort', stopCounting, { once: true });
  let counted = Promise.resolve();
  const running = o.items.map(
    async (item): Promise<Outcome> => {
      if (isAborted()) return { kind: 'aborted' };
      const name = nameFor(form, item.name ?? baseName(item.path));
      // An item given a name of its own is put back under exactly that name: only that name is in the way
      if (existing.has(name) || (item.name === undefined && readings.has(shownName(name)))) {
        o.onItem?.(++processed, total, name);
        return { kind: 'skipped' };
      }
      // 同じ名前を、他の項目が使わないように押さえる
      existing.add(name);
      carried.push(item);
      tally?.item(item.path);
      const target = childPath(o.destDir, name);
      const trace: Trace = { read: new Map(), attempted: false, made: false, plannedTrash: canTrash(o.from, item.path), digests: new Map(), renamed: new Map() };
      /** いま書いている場所。一時の名前に書くフォルダは、最後の名前にするまで違う */
      let writing = target;
      const publish = async (): Promise<void> => {
        if (writing === target) return;
        await renameStaged(o.to.api, writing, target, () => explorerTasks.closing);
        writing = target;
      };
      try {
        const root = await entryOf(item.path);
        if (o.op === 'move' && root.kind === 'dir' && !root.symlink && (o.from.api.moveStreams || o.to.api.moveStreams)) {
          // Bound traversal even if the destination is mounted again below the source.
          const original = await limit(() => readTree(o.from.api, root.path));
          if (!original) throw new Error('元を確認できません');
          trace.original = original;
        }
        if (o.to.api.stageFolders && root.kind === 'dir' && !root.symlink) writing = childPath(o.destDir, stagingName());
        try {
          await carry(root, writing, '', '', trace);
        } catch (e) {
          // 失敗・中止で途中までのものは、名前の付いた場所に残す。更新のための中断は、一時の名前のままにする
          if (trace.attempted && !explorerTasks.closing) await publish().catch(() => {});
          throw e;
        }
        await publish();
        if (isAborted()) throw abortError();
        const applied: CrossApplied = { item, name, to: target, sourceSnapshot: trace.read, ...(trace.digests.size > 0 ? { digests: trace.digests } : {}), ...(trace.renamed.size > 0 ? { renamed: trace.renamed } : {}) };
        if (o.op === 'move') {
          // A folder that is still being counted would be held open on the server while it is removed. The wait comes
          // before the source is checked, so that nothing can change it between the last check and the removal
          await counted;
          // The check reads both sides again, which takes long for large files
          if (isAborted()) throw abortError();
          const { trashId, snapshot } = await limit(() => removeSource(item, target, trace));
          o.from.index.invalidate(item.path);
          return { kind: 'done', applied: { ...applied, snapshot, ...(trashId ? { trashId } : {}) } };
        }
        const expected = rekey(trace.read, trace.renamed);
        const made = await limit(() => readTree(o.to.api, target, expected)).catch(() => null);
        if (made && holdsTree(made, expected)) applied.snapshot = pickTree(made, expected);
        return { kind: 'done', applied };
      } catch (e) {
        if (e instanceof SourceKeptError) {
          o.from.index.invalidate(item.path);
          const copied: CrossCopied = { item, name, to: target, sourceSnapshot: trace.read, snapshot: e.snapshot, sourceIntact: e.sourceIntact, ...(trace.renamed.size > 0 ? { renamed: trace.renamed } : {}) };
          return { kind: 'failed', message: e.message, copied };
        }
        // A name that was taken before anything was made holds what was already there, not a part of this copy
        const taken = errorCodeOf(e) === 'exists' && !trace.made;
        const left = trace.attempted && !taken && (await findEntry(o.to.api, writing).catch(() => true)) ? { left: writing } : {};
        // `partial`: a cancelled copy left something behind that has to be told
        if ((isAborted() || isAbortError(e)) && errorCodeOf(e) !== 'partial') return { kind: 'aborted', ...left };
        return { kind: 'failed', message: o.errorText(e), ...left };
      } finally {
        if (writing !== target) o.to.index.invalidate(writing);
        o.to.index.invalidate(target);
        if (!isAborted()) o.onItem?.(++processed, total, name);
      }
    },
  );
  // Every item that will be carried has been named by now: each runs up to its first wait before `map` returns
  if (tally) counted = countSizes(o.from.api, carried, tally, counting.signal);
  const outcomes = await Promise.all(running);
  o.signal?.removeEventListener('abort', stopCounting);
  counting.abort();
  const result: CrossResult = { done: [], skipped: [], failed: [] };
  const applied: CrossApplied[] = [];
  const copied: CrossCopied[] = [];
  const leftovers: string[] = [];
  let aborted = isAborted();
  outcomes.forEach((r, i) => {
    const path = o.items[i].path;
    if (r.kind === 'done') {
      result.done.push(path);
      applied.push(r.applied);
    } else if (r.kind === 'skipped') result.skipped.push(path);
    else if (r.kind === 'aborted') aborted = true;
    else {
      result.failed.push({ path, message: r.message });
      if (r.copied) copied.push(r.copied);
    }
    if ((r.kind === 'aborted' || r.kind === 'failed') && r.left) leftovers.push(r.left);
  });
  if (copied.length > 0) result.copied = copied;
  if (leftovers.length > 0) result.leftovers = leftovers;
  if (aborted) result.aborted = true;
  if (applied.length > 0) o.onApplied?.(applied);
  return result;
}
