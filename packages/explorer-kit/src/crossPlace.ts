import { baseName, childPath, parentOf } from './path';
import {
  abortError,
  canTrash,
  compareTree,
  discardCreated,
  errorCodeOf,
  findEntry,
  holdsTree,
  isAbortError,
  limiter,
  listAll,
  nodeOf,
  pickTree,
  readTree,
  takeAway,
  type TreeNode,
  type TreeSnapshot,
} from './placeOps';
import type { TransferItem, TransferOp } from './transfer';
import type { DirIndexLike, Entry, EntryUrls, ExplorerApi } from './types';

/**
 * 他の置き場所でコピー・切り取りしたもの（貼り付けの元）。本体が、置き場所ごとのバッファから作って、貼り付ける側のエクスプローラーへ渡す。
 * 貼り付ける側は、自分のバッファより新しい（at）ときだけ、これを貼る
 */
export type ForeignPaste = {
  op: TransferOp;
  items: readonly TransferItem[];
  /** コピー・切り取りした時刻（ms） */
  at: number;
  /** 元の置き場所の名前（知らせに使う） */
  label: string;
  /** 元の置き場所 */
  source: CrossSource;
  /** 切り取りを移し終えた項目を、元のバッファから外す */
  done(paths: readonly string[]): void;
};

/** 元の置き場所（中身は readUrl で読む） */
export type CrossSource = { api: ExplorerApi; urls: EntryUrls; index: DirIndexLike; trash: boolean };
/** 貼り付ける先の置き場所 */
export type CrossDest = { api: ExplorerApi; index: DirIndexLike; trash?: boolean };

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
  /** Set to true when cancelled via `signal`. */
  aborted?: boolean;
};

/** Record of one item completely transferred by `crossTransfer`. */
export type CrossApplied = {
  item: TransferItem;
  /** Destination entry name used under `destDir`. */
  name: string;
  /** Destination path created under the destination place. */
  to: string;
  /** Source trash ID when `op === 'move'` moved the source item into restorable trash. */
  trashId?: string;
  /** What the pasted item looked like at the destination (a cut, or a copy into a place without a trash). */
  snapshot?: TreeSnapshot;
  /** What the source looked like when it was read. */
  sourceSnapshot?: TreeSnapshot;
};

export type CrossCopied = CrossApplied & { sourceIntact: boolean };

export type CrossOptions = {
  op: TransferOp;
  items: readonly TransferItem[];
  destDir: string;
  from: CrossSource;
  to: CrossDest;
  errorText: (e: unknown) => string;
  /** 中身を読む（既定は fetch） */
  read?: (url: string, signal?: AbortSignal) => Promise<Blob>;
  /** 運んだファイルの数（進み具合） */
  onFile?: (name: string) => void;
  /** ルートの 1 件が進んだとき */
  onItem?: (done: number, total: number, name: string) => void;
  /** Called once with completed items in input order (excludes skipped, failed, and aborted items). */
  onApplied?: (applied: CrossApplied[]) => void;
  /** 同時に進める操作（ファイル 1 件を運ぶ・フォルダを作って中を読む・元を消す）の数（既定 4） */
  concurrency?: number;
  /** Cancels in-flight and queued transfers when aborted. */
  signal?: AbortSignal;
};

const CROSS_CONCURRENCY = 4;

/** How long to wait before looking again for a file whose upload was cancelled (a server may still be writing it). */
const RECHECK_MS = 200;

async function fetchBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`読めませんでした（${res.status}）`);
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

/** What one item read from the source and wrote to the destination. */
type Trace = { read: Map<string, TreeNode>; created: Set<string>; uploading: boolean };

/**
 * 他の置き場所の項目を、この置き場所へ運ぶ（コピー。切り取りなら、運び終えたものを元から消す）。
 * ファイルは中身を読んで送る（片方がこのデバイスのパスを知り、もう片方が putNative・getNative を持つときは、画面を通さずに運ぶ）。
 * フォルダは作ってから中身（隠しファイルも）を運ぶ。同時に `concurrency` 件まで進める。
 * 宛先に同名があるものは運ばない（上書きしない）。切り取りの元は、全部運べた項目だけ消す（ゴミ箱があれば、ゴミ箱へ）。
 * Before the source is removed, the destination is read back (names and sizes) and the source is checked for changes made meanwhile.
 * An item that is cancelled or fails leaves nothing at the destination: what this transfer created is removed again.
 * 結果の並びは、渡された項目の順
 */
export async function crossTransfer(o: CrossOptions): Promise<CrossResult> {
  const read = o.read ?? fetchBlob;
  const isAborted = (): boolean => o.signal?.aborted === true;
  if (isAborted()) return { done: [], skipped: [], failed: [], aborted: true };
  const limit = limiter(Math.max(1, o.concurrency ?? CROSS_CONCURRENCY));
  const dest = { api: o.to.api, trash: o.to.trash ?? false };
  const existing = new Set((await listAll(o.to.api, o.destDir)).map((e) => e.name));
  if (isAborted()) return { done: [], skipped: [], failed: [], aborted: true };
  /** 元のフォルダごとの一覧（項目の Entry を引く） */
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

  /** ファイル 1 件を運ぶ。このデバイスのパスで渡せるなら、中身を画面に通さない */
  async function carryFile(e: Entry, target: string, trace: Trace): Promise<void> {
    const fromNative = o.to.api.putNative ? (o.from.api.nativePath?.(e.path) ?? null) : null;
    if (fromNative !== null) {
      if (o.signal !== undefined) await o.to.api.putNative!(target, fromNative, o.signal);
      else await o.to.api.putNative!(target, fromNative);
      return;
    }
    const toNative = o.from.api.getNative ? (o.to.api.nativePath?.(target) ?? null) : null;
    if (toNative !== null) {
      if (o.signal !== undefined) await o.from.api.getNative!(e.path, toNative, o.signal);
      else await o.from.api.getNative!(e.path, toNative);
      return;
    }
    const blob = await read(o.from.urls.readUrl(e), o.signal);
    if (isAborted()) throw abortError();
    trace.uploading = true;
    const handle = o.to.api.upload(target, new File([blob], e.name, { type: e.mime ?? blob.type }), undefined, { createOnly: true });
    const onAbort = (): void => handle.abort();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await handle.promise;
    } finally {
      o.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Runs a step that creates `target`. A name that was already taken is not ours, so it is never cleaned up. */
  async function create(target: string, trace: Trace, run: () => Promise<unknown>): Promise<void> {
    trace.created.add(target);
    try {
      await run();
    } catch (err) {
      if (errorCodeOf(err) === 'exists') trace.created.delete(target);
      throw err;
    }
  }

  /** 運ぶ。フォルダの中身は同時に進め、全部が終わってから、最初の失敗を返す（途中で止めない） */
  async function carry(e: Entry, target: string, rel: string, trace: Trace): Promise<void> {
    if (isAborted()) throw abortError();
    trace.read.set(rel, nodeOf(e));
    if (e.kind === 'dir') {
      const children = await limit(async () => {
        if (isAborted()) throw abortError();
        await create(target, trace, () => o.to.api.mkdir(target));
        if (isAborted()) throw abortError();
        return listAll(o.from.api, e.path);
      });
      const results = await Promise.allSettled(children.map((child) => carry(child, childPath(target, child.name), rel === '' ? child.name : `${rel}/${child.name}`, trace)));
      if (isAborted()) throw abortError();
      const bad = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (bad) throw bad.reason;
      return;
    }
    await limit(async () => {
      if (isAborted()) throw abortError();
      await create(target, trace, () => carryFile(e, target, trace));
    });
    o.onFile?.(e.name);
  }

  /** Removes the source of a cut item, once the destination is known to hold everything. */
  async function removeSource(item: TransferItem, target: string, trace: Trace): Promise<{ trashId: string; snapshot: TreeSnapshot }> {
    // Any doubt up to here is an ordinary failure: the source is whole, and the copy is taken back.
    const made = await readTree(o.to.api, target, trace.read);
    if (!made || !holdsTree(made, trace.read)) throw new Error('貼り付け先の内容が元と合わないので、移動をやめました（元は残っています）');
    const snapshot = pickTree(made, trace.read);
    const now = await readTree(o.from.api, item.path, trace.read);
    // Somebody else already removed the source: nothing is left to remove.
    if (!now) return { trashId: '', snapshot };
    if (compareTree(trace.read, now) === 'changed') throw new Error('貼り付けている間に元が変わったので、移動をやめました（元は残っています）');
    if (isAborted()) throw abortError();
    try {
      return { trashId: await takeAway(o.from, item.path), snapshot };
    } catch (e) {
      const left = await readTree(o.from.api, item.path, trace.read).catch(() => undefined);
      if (left === null) return { trashId: '', snapshot };
      const intact = left !== undefined && holdsTree(left, trace.read);
      throw new SourceKeptError(
        intact
          ? `コピーは済みましたが、元を消せなかったので、元にも残っています: ${o.errorText(e)}`
          : `コピーは済みましたが、元を消している途中で失敗しました。元の一部が残っている場合があります: ${o.errorText(e)}`,
        intact,
        snapshot,
      );
    }
  }

  /** Cleans up an unfinished item. Returns false when something of ours may still be there. */
  async function cleanUp(target: string, trace: Trace): Promise<boolean> {
    if (!trace.created.has(target)) return true;
    try {
      if (trace.uploading && isAborted() && !(await findEntry(o.to.api, target))) await new Promise((r) => setTimeout(r, RECHECK_MS));
      return await discardCreated(dest, target, trace.created);
    } catch {
      return false;
    }
  }

  type Outcome =
    | { kind: 'done'; applied: CrossApplied }
    | { kind: 'skipped' }
    | { kind: 'aborted'; left?: string }
    | { kind: 'failed'; message: string; left?: string; copied?: CrossCopied };
  let processed = 0;
  const total = o.items.length;
  const outcomes = await Promise.all(
    o.items.map(async (item): Promise<Outcome> => {
      if (isAborted()) return { kind: 'aborted' };
      const name = item.name ?? baseName(item.path);
      if (existing.has(name)) {
        o.onItem?.(++processed, total, name);
        return { kind: 'skipped' };
      }
      // 同じ名前を、他の項目が使わないように押さえる
      existing.add(name);
      const target = childPath(o.destDir, name);
      const trace: Trace = { read: new Map(), created: new Set(), uploading: false };
      try {
        await carry(await entryOf(item.path), target, '', trace);
        if (isAborted()) throw abortError();
        const applied: CrossApplied = { item, name, to: target, sourceSnapshot: trace.read };
        if (o.op === 'move') {
          const { trashId, snapshot } = await limit(() => removeSource(item, target, trace));
          o.from.index.invalidate(item.path);
          return { kind: 'done', applied: { ...applied, snapshot, ...(trashId ? { trashId } : {}) } };
        }
        // Undoing this copy deletes it for good, so remember what it looked like.
        if (!canTrash(dest, target)) {
          const made = await limit(() => readTree(o.to.api, target, trace.read)).catch(() => null);
          if (made) applied.snapshot = pickTree(made, trace.read);
        }
        return { kind: 'done', applied };
      } catch (e) {
        if (e instanceof SourceKeptError) {
          o.from.index.invalidate(item.path);
          const copied: CrossCopied = { item, name, to: target, sourceSnapshot: trace.read, snapshot: e.snapshot, sourceIntact: e.sourceIntact };
          return { kind: 'failed', message: e.message, copied };
        }
        const left = (await cleanUp(target, trace)) ? {} : { left: target };
        if (isAborted() || isAbortError(e)) return { kind: 'aborted', ...left };
        return { kind: 'failed', message: o.errorText(e), ...left };
      } finally {
        o.to.index.invalidate(target);
        if (!isAborted()) o.onItem?.(++processed, total, name);
      }
    }),
  );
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
