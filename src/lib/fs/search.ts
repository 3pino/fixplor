import { matchesName, SEARCH_MAX_HITS, type Entry, type SearchOutcome, type SearchQuery } from '@3pino/explorer-kit';
import { FsError } from './types';

// サーバー側の検索が一般には無い置き場所（WebDAV）のための、手元（クライアント側）の検索。
// フォルダを 1 つずつ読んで（浅いほうから）名前を見る。読む回数が多いほど遅く、サーバーに負担なので、上限をはっきり決める。
// 上限で止めたときは、黙って打ち切らず、理由（partial）を返す。

export type BoundedLimits = {
  /** 読むフォルダの数（1 つ読むごとに、サーバーへ 1 回聞く） */
  maxDirs: number;
  maxDepth: number;
  maxHits: number;
  maxMs: number;
};

export const BOUNDED_LIMITS: BoundedLimits = { maxDirs: 80, maxDepth: 8, maxHits: SEARCH_MAX_HITS, maxMs: 60_000 };

const aborted = (): FsError => new FsError('aborted', '中止しました');

export async function boundedSearch(
  list: (dir: string) => Promise<Entry[]>,
  query: SearchQuery,
  on: { hits(entries: Entry[]): void; signal: AbortSignal },
  limits: BoundedLimits = BOUNDED_LIMITS,
  now: () => number = Date.now,
): Promise<SearchOutcome> {
  const text = query.text.trim();
  if (text === '') return { partial: null };
  const started = now();
  const queue: { dir: string; depth: number }[] = [{ dir: query.dir, depth: 0 }];
  let read = 0;
  let hits = 0;
  let skippedDepth = false;
  while (queue.length > 0) {
    if (on.signal.aborted) throw aborted();
    if (now() - started > limits.maxMs) return { partial: 'time' };
    if (read >= limits.maxDirs) return { partial: 'scan' };
    const { dir, depth } = queue.shift()!;
    read++;
    let entries: Entry[];
    try {
      entries = await list(dir);
    } catch (e) {
      if (on.signal.aborted) throw aborted();
      if (depth === 0) throw e;
      continue;
    }
    if (on.signal.aborted) throw aborted();
    const prefix = query.dir === '' ? '' : `${query.dir}/`;
    const found = entries.filter((e) => (!query.dirsOnly || e.kind === 'dir') && matchesName(text.includes('/') && e.path.startsWith(prefix) ? e.path.slice(prefix.length) : e.name, text));
    if (found.length > 0) {
      const room = limits.maxHits - hits;
      on.hits(found.slice(0, room));
      hits += Math.min(found.length, room);
      if (hits >= limits.maxHits) return { partial: 'hits' };
    }
    for (const e of entries) {
      if (e.kind !== 'dir') continue;
      if (depth >= limits.maxDepth) skippedDepth = true;
      else queue.push({ dir: e.path, depth: depth + 1 });
    }
  }
  return { partial: skippedDepth ? 'depth' : null };
}
