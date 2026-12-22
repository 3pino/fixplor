import { baseName, childPath, parentOf } from './path';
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
export type CrossDest = { api: ExplorerApi; index: DirIndexLike };

export type CrossResult = {
  /** 運び終えた項目（元のパス） */
  done: string[];
  /** 同名があったので運ばなかった項目（元のパス） */
  skipped: string[];
  failed: { path: string; message: string }[];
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
};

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

/** 同時に `n` 個まで動かす。空いた枠は、待っているものへそのまま渡す（数を超えない） */
function limiter(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (fn) => {
    if (active < n) active++;
    else await new Promise<void>((r) => waiting.push(r));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const abortError = (): Error & { code: 'aborted' } => Object.assign(new Error('中止しました'), { code: 'aborted' as const });

const isAbortError = (e: unknown): boolean =>
  !!e && typeof e === 'object' && ((e as { code?: unknown }).code === 'aborted' || (e as { name?: unknown }).name === 'AbortError');

async function fetchBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`読めませんでした（${res.status}）`);
  return res.blob();
}

/**
 * 他の置き場所の項目を、この置き場所へ運ぶ（コピー。切り取りなら、運び終えたものを元から消す）。
 * ファイルは中身を読んで送る（片方がこのデバイスのパスを知り、もう片方が putNative・getNative を持つときは、画面を通さずに運ぶ）。
 * フォルダは作ってから中身（隠しファイルも）を運ぶ。同時に `concurrency` 件まで進める。
 * 宛先に同名があるものは運ばない（上書きしない）。切り取りの元は、全部運べた項目だけ消す（ゴミ箱があれば、ゴミ箱へ）。
 * 結果の並びは、渡された項目の順
 */
export async function crossTransfer(o: CrossOptions): Promise<CrossResult> {
  const read = o.read ?? fetchBlob;
  const isAborted = (): boolean => o.signal?.aborted === true;
  if (isAborted()) return { done: [], skipped: [], failed: [], aborted: true };
  const limit = limiter(Math.max(1, o.concurrency ?? CROSS_CONCURRENCY));
  const listAll = (api: ExplorerApi, p: string): Promise<Entry[]> => (api.listAll ?? api.list).call(api, p);
  const existing = new Set((await listAll(o.to.api, o.destDir)).map((e) => e.name));
  if (isAborted()) return { done: [], skipped: [], failed: [], aborted: true };
  /** 元のフォルダごとの一覧（項目の Entry を引く） */
  const parents = new Map<string, Promise<Entry[]>>();
  const entryOf = async (path: string): Promise<Entry> => {
    const dir = parentOf(path);
    if (!parents.has(dir)) parents.set(dir, listAll(o.from.api, dir));
    const found = (await parents.get(dir)!).find((e) => e.path === path);
    if (!found) throw new Error('元の項目が見つかりません');
    return found;
  };

  /** ファイル 1 件を運ぶ。このデバイスのパスで渡せるなら、中身を画面に通さない */
  async function carryFile(e: Entry, target: string): Promise<void> {
    if (isAborted()) throw abortError();
    const fromNative = o.to.api.putNative ? (o.from.api.nativePath?.(e.path) ?? null) : null;
    if (fromNative !== null) {
      await o.to.api.putNative!(target, fromNative);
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
    const handle = o.to.api.upload(target, new File([blob], e.name, { type: e.mime ?? blob.type }));
    const onAbort = (): void => handle.abort();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (isAborted()) {
        handle.abort();
        throw abortError();
      }
      await handle.promise;
    } finally {
      o.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 運ぶ。フォルダの中身は同時に進め、全部が終わってから、最初の失敗を返す（途中で止めない） */
  async function carry(e: Entry, target: string): Promise<void> {
    if (isAborted()) throw abortError();
    if (e.kind === 'dir') {
      const children = await limit(async () => {
        if (isAborted()) throw abortError();
        await o.to.api.mkdir(target);
        if (isAborted()) throw abortError();
        return listAll(o.from.api, e.path);
      });
      if (isAborted()) throw abortError();
      const results = await Promise.allSettled(children.map((child) => carry(child, childPath(target, child.name))));
      if (isAborted()) throw abortError();
      const bad = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (bad) throw bad.reason;
      return;
    }
    await limit(() => carryFile(e, target));
    o.onFile?.(e.name);
  }

  type Outcome = { kind: 'done'; applied: CrossApplied } | { kind: 'skipped' } | { kind: 'aborted' } | { kind: 'failed'; message: string };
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
      try {
        await carry(await entryOf(item.path), target);
        if (isAborted()) return { kind: 'aborted' };
        let trashId: string | undefined;
        if (o.op === 'move') {
          const api = o.from.api;
          await limit(async () => {
            if (isAborted()) throw abortError();
            if (o.from.trash && (api.trashable?.(item.path) ?? true)) {
              const trashed = await api.trash(item.path);
              if (trashed?.id) trashId = trashed.id;
            } else if (api.remove) {
              await api.remove(item.path);
            } else {
              throw new Error('元を消せませんでした（コピーは済んでいます）');
            }
          });
          o.from.index.invalidate(item.path);
        }
        return { kind: 'done', applied: { item, name, to: target, ...(trashId ? { trashId } : {}) } };
      } catch (e) {
        if (isAborted() || isAbortError(e)) return { kind: 'aborted' };
        return { kind: 'failed', message: o.errorText(e) };
      } finally {
        o.to.index.invalidate(target);
        if (!isAborted()) o.onItem?.(++processed, total, name);
      }
    }),
  );
  const result: CrossResult = { done: [], skipped: [], failed: [] };
  const applied: CrossApplied[] = [];
  let aborted = isAborted();
  outcomes.forEach((r, i) => {
    const path = o.items[i].path;
    if (r.kind === 'done') {
      result.done.push(path);
      applied.push(r.applied);
    } else if (r.kind === 'skipped') result.skipped.push(path);
    else if (r.kind === 'aborted') aborted = true;
    else result.failed.push({ path, message: r.message });
  });
  if (aborted) result.aborted = true;
  if (applied.length > 0) o.onApplied?.(applied);
  return result;
}
