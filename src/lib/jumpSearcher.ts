import type { NavEntry } from '../components/PlacesNav.svelte';
import type { Searcher } from '../components/BookmarkSearch.svelte';
import { matchesJumpEntry, mergeRanked, type IndexState, type JumpAnchor, type JumpFound, type JumpItem, type JumpScanResult } from './jump';
import type { LocalFs } from './fs/local';

// 「フォルダへジャンプ」の探索（BookmarkSearch の `search`）。打つたびに、前の探索を止めて、新しく始める（古い答えは捨てる・Rust の処理も打ち切る）。
//   1. 履歴・ブックマーク・ドライブ: すぐ Rust に並べてもらって出す（インデックスを待たない）
//   2. インデックス: 候補と合わせて Rust が並べた答えが来たら、並びを置き換える（作成中は、読めた分だけ）
//   3. 「現在のフォルダ以下を探す」にチェックがあれば、いまのフォルダの下を走査して、さらに合わせる（上限つき・中止できる）
// 点数・並べ方は Rust にしか無い。ここでは Rust が付けた (段, 点数) を比べて合わせるだけ。

export type JumpDeps = {
  fs: Pick<LocalFs, 'jumpSearch' | 'jumpScan' | 'cancelJob'> | null;
  /** このデバイスの置き場所の id */
  local: string;
  android: boolean;
  /** 候補 → Rust に渡す項目（置き場所・フォルダ・名前・頻度）。渡した順に 1 対 1 */
  items(entries: NavEntry[]): JumpItem[];
  anchors(): JumpAnchor[];
  /** いま見ている場所 */
  here(): { place: string; dir: string } | null;
  /** インデックス・走査で見つけたこのデバイスのフォルダの候補 */
  foundEntry(dir: string): NavEntry;
  /** 検索するだけ。走査の開始は画面側で管理する。 */
  network?: { entries(): NavEntry[]; building(): boolean; subscribe(listen: () => void): () => void };
  /** 出す数の上限 */
  limit: number;
};

const idOf = (f: JumpFound): string => (f.dir === null ? f.key : `index:${f.dir}`);

/** インデックスの様子の案内（普通に使えるときは無し） */
export function indexNote(state: IndexState, android: boolean): string {
  if (state === 'first') return 'インデックスを作成中です';
  // Android にはインデックスが無いので、案内は出さない
  if (state === 'none') return android ? '' : 'インデックスはまだありません';
  return '';
}

export function deepNote(stopped: JumpScanResult['stopped'], running: boolean): string {
  if (running) return '検索中';
  return stopped === 'time' || stopped === 'dirs' ? '検索停止中' : '';
}

let jobs = 0;

export function createJumpSearcher(deps: JumpDeps): Searcher {
  return ({ words, entries, deep }, publish) => {
    const fs = deps.fs;
    if (!fs) {
      publish({ hits: [], done: true });
      return () => {};
    }
    let alive = true;
    const pending = new Set<string>();
    const start = <T>(run: (job: string) => Promise<T>, job = `jump-${++jobs}`): Promise<T | null> => {
      pending.add(job);
      return run(job).then(
        (r) => (pending.delete(job), r),
        () => (pending.delete(job), null),
      );
    };

    const items = deps.items(entries);
    const byKey = new Map(entries.map((e) => [e.key, e]));
    const anchors = deps.anchors();
    const here = deps.here();
    const hereLocal = here !== null && here.place === deps.local ? here : null;
    const exclude = [...items.filter((i) => i.place === deps.local).map((i) => i.dir), ...(hereLocal ? [hereLocal.dir] : [])];
    const base = { words, anchors, local: deps.local, exclude, limit: deps.limit };

    const searching = words.length > 0;
    const scanning = deep && searching && hereLocal !== null && hereLocal.dir !== '';
    let main: JumpFound[] = [];
    let scanned: JumpFound[] = [];
    let networkHits: JumpFound[] = [];
    let networkDone = true;
    let networkJob: string | null = null;
    let networkEntries = new Map<string, NavEntry>();
    let mainFull = false;
    let state: IndexState = 'ready';
    let mainDone = false;
    let scanDone = !scanning;
    let stopped: JumpScanResult['stopped'] = null;

    const emit = (): void => {
      if (!alive) return;
      const merged = mergeRanked([main, scanned, networkHits], idOf, deps.limit);
      const hits = merged.flatMap((f) => {
        const e = f.dir === null ? byKey.get(f.key) ?? networkEntries.get(f.key) : deps.foundEntry(f.dir);
        return e ? [e] : [];
      });
      const building = searching && deps.network?.building() === true;
      const index = building ? 'first' : state;
      const note = [deepNote(stopped, !scanDone), searching && (mainDone || building) ? indexNote(index, deps.android) : ''].filter(Boolean).join('\n');
      publish({ hits, note, done: mainDone && scanDone && networkDone && !building });
    };

    // 1. 候補だけ（すぐ）
    void start((job) => fs.jumpSearch({ ...base, items, index: false }, job)).then((r) => {
      if (!alive || mainFull) return;
      if (r) main = r.hits;
      // 語があるときは、インデックスの答えまで待つ印は付けない（候補は先に出す）
      if (!searching) mainDone = true;
      emit();
    });
    // 2. 候補 + インデックス
    if (searching) {
      void start((job) => fs.jumpSearch({ ...base, items, index: true }, job)).then((r) => {
        if (!alive) return;
        mainDone = true;
        if (r) {
          main = r.hits;
          mainFull = true;
          state = r.index.state;
        }
        emit();
      });
    }
    // ネットワークの読み取りが進んでも、ローカルの検索・走査はやり直さない。
    const network = deps.network;
    let unsubscribe: (() => void) | undefined;
    if (searching && network) {
      const keyOf = ({ place, dir }: { place: string; dir: string }) => `${place}\n${dir}`;
      const seen = new Set([...items.map(keyOf), ...(here ? [keyOf(here)] : [])]);
      const searchNetwork = (updated: boolean) => {
        const entries = network.entries().filter((entry) => matchesJumpEntry(entry, words));
        const candidates = deps.items(entries).filter((item) => !seen.has(keyOf(item)));
        const keys = new Set(candidates.map((item) => item.key));
        const changed = keys.size !== networkEntries.size || [...keys].some((key) => !networkEntries.has(key));
        networkEntries = new Map(entries.filter((e) => keys.has(e.key)).map((e) => [e.key, e]));
        if (!changed) {
          if (updated) emit();
          return;
        }
        if (networkJob) {
          pending.delete(networkJob);
          void fs.cancelJob(networkJob);
        }
        networkJob = null;
        networkHits = networkHits.filter((hit) => keys.has(hit.key));
        networkDone = candidates.length === 0;
        if (updated) emit();
        if (networkDone) return;
        const job = `jump-${++jobs}`;
        networkJob = job;
        void start((id) => fs.jumpSearch({ ...base, items: candidates, index: false }, id), job).then((r) => {
          if (!alive || networkJob !== job) return;
          networkJob = null;
          networkDone = true;
          networkHits = r?.hits ?? [];
          emit();
        });
      };
      unsubscribe = network.subscribe(() => searchNetwork(true));
      searchNetwork(false);
    }

    // 3. いまのフォルダ以下
    if (scanning && hereLocal) {
      void start((job) => fs.jumpScan({ words, anchors, local: deps.local, root: hereLocal.dir, exclude, limit: deps.limit }, job)).then((r) => {
        if (!alive) return;
        scanDone = true;
        if (r) {
          scanned = r.hits;
          stopped = r.stopped;
        }
        emit();
      });
    }

    return () => {
      alive = false;
      unsubscribe?.();
      for (const job of pending) void fs.cancelJob(job);
      pending.clear();
    };
  };
}
