import { shownName } from '@3pino/explorer-kit';
import { FsError } from './fs/types';

export type NetworkJumpTarget = { id: string; url: string };
export type NetworkJumpListing = { dirs: readonly string[]; files: readonly string[] };
/** `partial` は、上限（フォルダ・ファイル・深さ・時間）で一部を入れなかった */
type Cached = { target: NetworkJumpTarget; dirs: Set<string>; files: Set<string>; fileChars: number; partial: boolean; retryAt: number };
const emptyCache = (target: NetworkJumpTarget, retryAt = 0): Cached => ({ target, dirs: new Set(), files: new Set(), fileChars: 0, partial: false, retryAt });

const FRESH = 5 * 60_000;
const RETRY = 60_000;
const DIR_LIMIT = 512;
const FILE_LIMIT = 4096;
const FILE_CHARS = 512 * 1024;
const TOTAL_FILES = 16_384;
const TOTAL_FILE_CHARS = 2 * 1024 * 1024;
const DEPTH_LIMIT = 16;
const TIME_LIMIT = 30_000;
const GAP = 60;
const PUBLISH_EVERY = 250;

/** サーバーが返した直下のフォルダだけを辿る。大小文字は変えない。 */
function childOf(parent: string, path: string): boolean {
  const prefix = parent === '' ? '' : `${parent}/`;
  if (!path.startsWith(prefix)) return false;
  const name = path.slice(prefix.length);
  return name !== '' && !name.startsWith('.') && !/[/\\\0\r\n]/.test(name);
}

/** 置き場所ごとのメモリ内インデックス。入力はこのインデックスを読むだけで、巡回は別に始める。 */
export function createNetworkJumpIndex(
  list: (target: NetworkJumpTarget, dir: string) => Promise<NetworkJumpListing>,
  changed: () => void,
  pause: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, GAP)),
) {
  const places = new Map<string, Cached>();
  const pending = new Set<Cached>();
  const listeners = new Set<() => void>();
  const notify = () => {
    changed();
    for (const listen of listeners) listen();
  };
  let working = false;

  function forget(id: string): void {
    const old = places.get(id);
    if (!old) return;
    pending.delete(old);
    places.delete(id);
    notify();
  }

  function setTargets(targets: readonly NetworkJumpTarget[]): void {
    const urls = new Map(targets.map((p) => [p.id, p.url]));
    for (const [id, old] of places) if (old.target.url !== urls.get(id)) forget(id);
    for (const target of targets) if (!places.has(target.id)) places.set(target.id, emptyCache(target));
  }

  async function walk(cache: Cached): Promise<void> {
    const active = () => places.get(cache.target.id) === cache;
    const publish = (dirs: Set<string>, files: Set<string>, fileChars: number) => {
      cache.dirs = dirs;
      cache.files = files;
      cache.fileChars = fileChars;
      notify();
    };
    const fresh = new Set<string>();
    const files = new Set<string>();
    let fileChars = 0;
    let fileCountLimit = TOTAL_FILES;
    let fileCharsLimit = TOTAL_FILE_CHARS;
    for (const other of places.values()) {
      if (other === cache) continue;
      fileCountLimit -= other.files.size;
      fileCharsLimit -= other.fileChars;
    }
    fileCountLimit = Math.min(fileCountLimit, FILE_LIMIT);
    fileCharsLimit = Math.min(fileCharsLimit, FILE_CHARS);
    const first = cache.dirs.size + cache.files.size === 0;
    const queued = new Set(['']);
    const todo = [{ dir: '', depth: 0 }];
    const until = Date.now() + TIME_LIMIT;
    let publishedAt = Date.now();
    let publishedCount = 0;
    let failed = false;
    let partial = false;
    for (const { dir, depth } of todo) {
      if (!active()) break;
      if (Date.now() >= until) {
        partial = true;
        break;
      }
      try {
        const listed = await list(cache.target, dir);
        if (!active()) return;
        // 読めたフォルダだけを候補にする。取得できなかった権限を推測しない。
        if (dir !== '') fresh.add(dir);
        for (const file of listed.files) {
          if (!childOf(dir, file) || files.has(file)) continue;
          if (files.size >= fileCountLimit || fileChars + file.length > fileCharsLimit) {
            partial = true;
            continue;
          }
          files.add(file);
          fileChars += file.length;
        }
        for (const child of listed.dirs) {
          if (queued.has(child) || !childOf(dir, child)) continue;
          if (depth >= DEPTH_LIMIT || todo.length >= DIR_LIMIT) {
            partial = true;
            break;
          }
          queued.add(child);
          todo.push({ dir: child, depth: depth + 1 });
        }
      } catch (e) {
        if (!active()) return;
        failed = true;
        const code = e instanceof FsError ? e.code : 'io';
        if (dir === '' || code === 'offline' || code === 'auth' || code === 'tls' || code === 'cert_changed') {
          cache.retryAt = Date.now() + RETRY;
          cache.partial = false;
          publish(new Set(), new Set(), 0);
          return;
        }
        // 読めない範囲の以前の候補も出さない。他の範囲は読み続ける。
        if (cache.dirs.has(dir)) {
          const retained = new Set([...cache.files].filter((p) => !p.startsWith(`${dir}/`)));
          const chars = [...retained].reduce((n, p) => n + p.length, 0);
          publish(new Set([...cache.dirs].filter((p) => p !== dir && !p.startsWith(`${dir}/`))), retained, chars);
        }
      }
      if (first && fresh.size + files.size > publishedCount && Date.now() - publishedAt >= PUBLISH_EVERY) {
        publish(new Set(fresh), new Set(files), fileChars);
        publishedCount = fresh.size + files.size;
        publishedAt = Date.now();
      }
      await pause();
    }
    if (!active()) return;
    cache.retryAt = Date.now() + (failed ? RETRY : FRESH);
    cache.partial = partial;
    publish(fresh, files, fileChars);
  }

  async function drain(): Promise<void> {
    working = true;
    try {
      // 置き場所をまたいでも 1 並列。無効化しても、進行中の一覧が返るまでは次を呼ばない。
      for (const cache of pending) {
        await walk(cache);
        pending.delete(cache);
      }
    } finally {
      working = false;
    }
  }

  function refresh(): void {
    const now = Date.now();
    const before = pending.size;
    for (const cache of places.values()) if (cache.retryAt <= now) pending.add(cache);
    if (pending.size !== before) notify();
    if (!working && pending.size > 0) void drain();
  }

  return {
    setTargets,
    forget,
    suspend(id: string) {
      const old = places.get(id);
      if (!old) return;
      forget(id);
      places.set(id, emptyCache(old.target, Date.now() + RETRY));
    },
    refresh,
    building: () => [...pending].some((cache) => cache.retryAt === 0),
    /** 上限で一部が入っていない置き場所の id */
    partial: () => [...places.values()].filter((cache) => cache.partial).map((cache) => cache.target.id),
    subscribe(listen: () => void) {
      listeners.add(listen);
      return () => { listeners.delete(listen); };
    },
    has(id: string, url: string, path: string, file?: true) {
      const cache = places.get(id);
      return cache?.target.url === url && (file ? cache.files : cache.dirs).has(path);
    },
    find(words: readonly string[], dirsOnly: boolean, label: (place: string) => string) {
      const hits: { place: string; path: string; file?: true }[] = [];
      if (words.length === 0) return hits;
      for (const { target, dirs, files } of places.values()) {
        const name = label(target.id).toLowerCase();
        const add = (paths: Set<string>, file?: true) => {
          for (const path of paths) {
            // A name that is not UTF-8 is matched by how it reads
            const text = `${name}: ${shownName(path).toLowerCase()}`;
            if (words.every((w) => text.includes(w))) hits.push({ place: target.id, path, ...(file ? { file } : {}) });
          }
        };
        add(dirs);
        if (!dirsOnly) add(files, true);
      }
      return hits;
    },
  };
}
