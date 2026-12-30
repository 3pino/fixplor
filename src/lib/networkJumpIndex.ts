import { shownName } from '@3pino/explorer-kit';
import { FsError } from './fs/types';

/** `held`: つながらないと分かっている間（認証・証明書・Pinohub）。読まずに、読み終えた分で探せる */
export type NetworkJumpTarget = { id: string; url: string; held?: boolean };
export type NetworkJumpListing = { dirs: readonly string[]; files: readonly string[] };
/** `partial` は、上限（フォルダ・ファイル・深さ・時間）で一部を入れなかった */
type Cached = { target: NetworkJumpTarget; dirs: Set<string>; files: Set<string>; fileChars: number; partial: boolean; retryAt: number };
/** What is kept of a place outside the window: what was read, and when to read it again (`until`) */
export type KeptNetworkPlace = { url: string; dirs: string[]; files: string[]; partial: boolean; until: number };
export type NetworkJumpStore = {
  load(): Promise<Record<string, unknown>>;
  /** `null` drops the place */
  put(id: string, place: KeptNetworkPlace | null): void;
};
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

const isPaths = (v: unknown): v is string[] => Array.isArray(v) && v.every((p) => typeof p === 'string');

/** What was kept of this URL (null: none, or not in a shape this version reads) */
function readKept(value: unknown, url: string): KeptNetworkPlace | null {
  const v = value as Partial<KeptNetworkPlace> | null;
  if (v?.url !== url || !isPaths(v.dirs) || !isPaths(v.files) || typeof v.until !== 'number') return null;
  return { url, dirs: v.dirs, files: v.files, partial: v.partial === true, until: v.until };
}

/**
 * 置き場所ごとのメモリ内インデックス。入力はこのインデックスを読むだけで、巡回は別に始める。
 * `store` があれば、読み終えた分をウィンドウの外に残し、次のウィンドウや次の起動は、読み直す前からそれで探せる。
 */
export function createNetworkJumpIndex(
  list: (target: NetworkJumpTarget, dir: string) => Promise<NetworkJumpListing>,
  changed: () => void,
  pause: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, GAP)),
  store?: NetworkJumpStore,
) {
  const places = new Map<string, Cached>();
  let held = new Set<string>();
  const pending = new Set<Cached>();
  const listeners = new Set<() => void>();
  const notify = () => {
    changed();
    for (const listen of listeners) listen();
  };
  let working = false;
  // What was kept is put into the places once it is read and the places are known. No crawl starts before it is read
  let loading = store !== undefined;
  let wanted = false;
  let kept: Record<string, unknown> | null = null;
  let targeted = false;
  /** Dropped before what was kept got into the places: it must not come back */
  const dropped = new Set<string>();

  function restore(): void {
    if (!kept || !targeted) return;
    for (const [id, value] of Object.entries(kept)) {
      if (dropped.has(id)) continue;
      const cache = places.get(id);
      const old = cache && readKept(value, cache.target.url);
      // 無効にした・消した・接続先を変えた置き場所の分は、残さない
      if (!cache || !old) {
        store?.put(id, null);
        continue;
      }
      cache.dirs = new Set(old.dirs);
      cache.files = new Set(old.files);
      cache.fileChars = old.files.reduce((n, p) => n + p.length, 0);
      cache.partial = old.partial;
      // Never 0, which is a place not read yet
      cache.retryAt = Math.max(1, Math.min(old.until, Date.now() + FRESH));
    }
    kept = null;
    dropped.clear();
    notify();
  }

  void store?.load()
    .then((all) => { kept = all; }, () => {})
    .then(() => {
      loading = false;
      restore();
      if (wanted) refresh();
    });

  const keep = (cache: Cached) => store?.put(cache.target.id, { url: cache.target.url, dirs: [...cache.dirs], files: [...cache.files], partial: cache.partial, until: cache.retryAt });

  function forget(id: string): void {
    if (loading || kept) dropped.add(id);
    store?.put(id, null);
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
    held = new Set(targets.filter((p) => p.held).map((p) => p.id));
    targeted = true;
    restore();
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
          // つながらない・途中で切れた: 前に読み終えた分はそのまま残す（はじめての読み込みで出した途中の分は、取り下げる）
          cache.retryAt = Date.now() + RETRY;
          if (first) publish(new Set(), new Set(), 0);
          keep(cache);
          return;
        }
        const under = (p: string) => p.startsWith(`${dir}/`);
        if (code !== 'denied' && code !== 'not_found' && code !== 'not_dir') {
          // 一時的な失敗: このフォルダの下は、前の分を引き継ぐ（一部だけの結果に置き換えない）
          for (const p of cache.dirs) if (p === dir || under(p)) fresh.add(p);
          for (const p of cache.files) {
            if (!under(p) || files.has(p)) continue;
            if (files.size >= fileCountLimit || fileChars + p.length > fileCharsLimit) {
              partial = true;
              continue;
            }
            files.add(p);
            fileChars += p.length;
          }
        } else if (cache.dirs.has(dir)) {
          // 読めない範囲の以前の候補も出さない。他の範囲は読み続ける。
          const retained = new Set([...cache.files].filter((p) => !under(p)));
          const chars = [...retained].reduce((n, p) => n + p.length, 0);
          publish(new Set([...cache.dirs].filter((p) => p !== dir && !under(p))), retained, chars);
          keep(cache);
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
    keep(cache);
  }

  async function drain(): Promise<void> {
    working = true;
    try {
      // 置き場所をまたいでも 1 並列。無効化しても、進行中の一覧が返るまでは次を呼ばない。
      for (const cache of pending) {
        if (!held.has(cache.target.id)) await walk(cache);
        pending.delete(cache);
      }
    } finally {
      working = false;
    }
  }

  function refresh(): void {
    if (loading) {
      wanted = true;
      return;
    }
    const now = Date.now();
    const before = pending.size;
    for (const cache of places.values()) if (!held.has(cache.target.id) && cache.retryAt <= now) pending.add(cache);
    if (pending.size !== before) notify();
    if (!working && pending.size > 0) void drain();
  }

  return {
    setTargets,
    forget,
    /** つながらなかった: 読み終えた分は残し、少しの間、読みに行かない */
    suspend(id: string) {
      const cache = places.get(id);
      if (cache) cache.retryAt = Date.now() + RETRY;
    },
    /** The screen goes away: stop reading. What is kept stays */
    stop() {
      places.clear();
      pending.clear();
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
