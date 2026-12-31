// アプリのファイル（exe・lnk・apk・AppImage・.desktop）のアイコンの読み込み。読むのは、画面に出ている行の分のみ（AppGlyph.svelte）。
// 同じファイルは 1 回だけ読む。同時に読む数を抑え、読み始める前に画面から外れた分は、読まない。

import { isAppName } from './kinds';
import type { Entry, ExplorerApi } from './types';

/** 同時に読む数（残りは順番を待つ。待っている間に画面から外れたものは、読まずに済む） */
const PARALLEL = 4;
/** 覚えておくアイコンの量（文字の数）。超えた分は、古いものから捨てる */
const CACHE_CHARS = 32 * 1024 * 1024;

type Job = { key: string; path: string; api: ExplorerApi; waiting: Set<(url: string | null) => void> };

/** 置き場所ごと（同じパスでも、置き場所が違えば別のファイル） */
const caches = new WeakMap<ExplorerApi, Map<string, string | null>>();
const jobs = new WeakMap<ExplorerApi, Map<string, Job>>();
const queue: Job[] = [];
/** 覚えたものを、古い順に */
const kept: { cache: Map<string, string | null>; key: string; size: number }[] = [];
let keptChars = 0;
let running = 0;

/** アプリのアイコンを出せる項目か。ゴミ箱の中と、読むと受け取りが始まるファイルは読まない */
export const hasAppIcon = (e: Entry): boolean => e.kind === 'file' && e.iconKind !== 'dir' && !e.trash && !e.onlineOnly && isAppName(e.name);

/** 中身が変わったら、読み直す */
export const appIconKey = (e: Entry): string => `${e.path}\n${e.modified}\n${e.size}`;

/** 読んだ結果（null はアイコン無し）。まだ読んでいなければ undefined */
export const cachedAppIcon = (api: ExplorerApi, key: string): string | null | undefined => caches.get(api)?.get(key);

function remember(api: ExplorerApi, key: string, url: string | null): void {
  let cache = caches.get(api);
  if (!cache) caches.set(api, (cache = new Map()));
  cache.set(key, url);
  const size = key.length + (url?.length ?? 0);
  kept.push({ cache, key, size });
  keptChars += size;
  while (keptChars > CACHE_CHARS && kept.length > 1) {
    const old = kept.shift()!;
    old.cache.delete(old.key);
    keptChars -= old.size;
  }
}

function next(): void {
  while (running < PARALLEL && queue.length > 0) {
    const job = queue.shift()!;
    running++;
    const done = (url: string | null): void => {
      running--;
      jobs.get(job.api)?.delete(job.key);
      for (const tell of job.waiting) tell(url);
      next();
    };
    void job.api.appIcon!(job.path).then(
      (url) => {
        remember(job.api, job.key, url);
        done(url);
      },
      // 読めなかったものは覚えない（次に画面に出たときに、もう一度読む）
      () => done(null),
    );
  }
}

/** `path` のアイコンを頼み、読み終えたら `tell` を呼ぶ。戻り値で取り消す */
export function requestAppIcon(api: ExplorerApi, key: string, path: string, tell: (url: string | null) => void): () => void {
  let byKey = jobs.get(api);
  if (!byKey) jobs.set(api, (byKey = new Map()));
  let job = byKey.get(key);
  if (!job) {
    job = { key, path, api, waiting: new Set() };
    byKey.set(key, job);
    queue.push(job);
  }
  const mine = job;
  mine.waiting.add(tell);
  next();
  return () => {
    mine.waiting.delete(tell);
    const at = queue.indexOf(mine);
    // まだ読み始めていなくて、待つものが無くなったら、読まない
    if (mine.waiting.size > 0 || at < 0) return;
    queue.splice(at, 1);
    byKey.delete(mine.key);
  };
}
