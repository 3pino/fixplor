import { FsError } from './fs/types';

export type NetworkJumpTarget = { id: string; url: string };
type Cached = { target: NetworkJumpTarget; dirs: Set<string>; retryAt: number };

const FRESH = 5 * 60_000;
const RETRY = 60_000;
const DIR_LIMIT = 512;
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

/** 置き場所ごとのメモリ内インデックス。入力はこの写しを読むだけで、巡回は別に始める。 */
export function createNetworkJumpIndex(
  list: (target: NetworkJumpTarget, dir: string) => Promise<readonly string[]>,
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
    for (const target of targets) if (!places.has(target.id)) places.set(target.id, { target, dirs: new Set(), retryAt: 0 });
  }

  async function walk(cache: Cached): Promise<void> {
    const active = () => places.get(cache.target.id) === cache;
    const publish = (dirs: Set<string>) => {
      cache.dirs = dirs;
      notify();
    };
    const fresh = new Set<string>();
    const first = cache.dirs.size === 0;
    const queued = new Set(['']);
    const todo = [{ dir: '', depth: 0 }];
    const until = Date.now() + TIME_LIMIT;
    let publishedAt = Date.now();
    let publishedCount = 0;
    let failed = false;
    for (const { dir, depth } of todo) {
      if (!active() || Date.now() >= until) break;
      try {
        const listed = await list(cache.target, dir);
        if (!active()) return;
        // 読めたフォルダだけを候補にする。取得できなかった権限を推測しない。
        if (dir !== '') fresh.add(dir);
        if (depth < DEPTH_LIMIT) {
          for (const child of listed) {
            if (todo.length >= DIR_LIMIT) break;
            if (!queued.has(child) && childOf(dir, child)) {
              queued.add(child);
              todo.push({ dir: child, depth: depth + 1 });
            }
          }
        }
      } catch (e) {
        if (!active()) return;
        failed = true;
        const code = e instanceof FsError ? e.code : 'io';
        if (dir === '' || code === 'offline' || code === 'auth' || code === 'tls' || code === 'cert_changed') {
          cache.retryAt = Date.now() + RETRY;
          publish(new Set());
          return;
        }
        // 読めない範囲の以前の候補も出さない。ほかの範囲は読み続ける。
        if (cache.dirs.has(dir)) publish(new Set([...cache.dirs].filter((p) => p !== dir && !p.startsWith(`${dir}/`))));
      }
      if (first && fresh.size > publishedCount && Date.now() - publishedAt >= PUBLISH_EVERY) {
        publish(new Set(fresh));
        publishedCount = fresh.size;
        publishedAt = Date.now();
      }
      await pause();
    }
    if (!active()) return;
    cache.retryAt = Date.now() + (failed ? RETRY : FRESH);
    publish(fresh);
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
      places.set(id, { target: old.target, dirs: new Set(), retryAt: Date.now() + RETRY });
    },
    refresh,
    building: () => [...pending].some((cache) => cache.retryAt === 0),
    subscribe(listen: () => void) {
      listeners.add(listen);
      return () => { listeners.delete(listen); };
    },
    has(id: string, url: string, path: string) {
      const cache = places.get(id);
      return cache?.target.url === url && cache.dirs.has(path);
    },
    folders: () => [...places.values()].flatMap(({ target, dirs }) => [...dirs].map((dir) => ({ place: target.id, dir }))),
  };
}
