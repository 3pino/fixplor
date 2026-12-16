import type { NavEntry } from '../components/PlacesNav.svelte';
import type { Searcher } from '../components/BookmarkSearch.svelte';
import { mergeRanked, type IndexState, type JumpAnchor, type JumpFound, type JumpItem, type JumpScanResult } from './jump';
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
  /** 開く直前の確認で、無いとわかった場所（置き場所 + 改行 + フォルダ）。探索から除く */
  gone(): ReadonlySet<string>;
  /** 出す数の上限 */
  limit: number;
};

const idOf = (f: JumpFound): string => (f.dir === null ? f.key : `index:${f.dir}`);

/** インデックスの様子の案内（普通に使えるときは無し） */
export function indexNote(state: IndexState, android: boolean): string {
  if (state === 'first') return 'インデックスを作成中です（読めた分だけで探しています）';
  if (state === 'none') return android ? 'このデバイス全体のインデックスはありません（下のチェックで、いまのフォルダ以下を探せます）' : 'インデックスはまだありません';
  return '';
}

export function deepNote(stopped: JumpScanResult['stopped'], running: boolean): string {
  if (running) return 'いまのフォルダ以下を探しています…';
  if (stopped === 'time') return 'いまのフォルダ以下を、時間の上限まで探しました（まだ残りがあるかもしれません）';
  if (stopped === 'dirs') return 'いまのフォルダ以下を、フォルダ数の上限まで探しました（まだ残りがあるかもしれません）';
  return '';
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
    const start = <T>(run: (job: string) => Promise<T>): Promise<T | null> => {
      const job = `jump-${++jobs}`;
      pending.add(job);
      return run(job).then(
        (r) => (pending.delete(job), r),
        () => (pending.delete(job), null),
      );
    };

    const gone = deps.gone();
    const all = deps.items(entries);
    const live = entries.filter((_, i) => !gone.has(`${all[i].place}\n${all[i].dir}`));
    const items = all.filter((i) => !gone.has(`${i.place}\n${i.dir}`));
    const byKey = new Map(live.map((e) => [e.key, e]));
    const anchors = deps.anchors();
    const here = deps.here();
    const hereLocal = here !== null && here.place === deps.local ? here : null;
    const exclude = [...items.filter((i) => i.place === deps.local).map((i) => i.dir), ...(hereLocal ? [hereLocal.dir] : []), ...[...gone].flatMap((g) => (g.startsWith(`${deps.local}\n`) ? [g.slice(deps.local.length + 1)] : []))];
    const base = { words, anchors, local: deps.local, exclude, limit: deps.limit };

    const searching = words.length > 0;
    const scanning = deep && searching && hereLocal !== null && hereLocal.dir !== '';
    let main: JumpFound[] = [];
    let scanned: JumpFound[] = [];
    let mainFull = false;
    let state: IndexState = 'ready';
    let mainDone = false;
    let scanDone = !scanning;
    let stopped: JumpScanResult['stopped'] = null;

    const emit = (): void => {
      if (!alive) return;
      const merged = mergeRanked([main, scanned], idOf, deps.limit);
      const hits = merged.flatMap((f) => {
        const e = f.dir === null ? byKey.get(f.key) : deps.foundEntry(f.dir);
        return e ? [e] : [];
      });
      const note = [deepNote(stopped, !scanDone), searching && mainDone ? indexNote(state, deps.android) : ''].filter(Boolean).join('\n');
      publish({ hits, note, done: mainDone && scanDone });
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
      for (const job of pending) void fs.cancelJob(job);
      pending.clear();
    };
  };
}
