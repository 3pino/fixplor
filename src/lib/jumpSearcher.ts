import type { NavEntry } from '../components/PlacesNav.svelte';
import type { Searcher } from '../components/BookmarkSearch.svelte';
import { matchesJumpEntry, mergeRanked, type IndexState, type JumpAnchor, type JumpFound, type JumpItem } from './jump';
import type { LocalFs } from './fs/local';

// 「フォルダへジャンプ」の探索（BookmarkSearch の `search`）。打つたびに、前の探索を止めて、新しく始める（古い結果は捨てる・Rust の処理も打ち切る）。
//   1. 履歴・ブックマーク・ドライブ: すぐ Rust に並べてもらって出す（インデックスを待たない）
//   2. インデックス: 候補と合わせて Rust が並べた結果が来たら、並びを置き換える（作成中は、読めた分だけ）
//   3. ネットワークのインデックスからも、候補を受け取って合流する。
// 点数の式は Rust にだけある。ここでは Rust が付けた点数を比べて合わせるだけ。

export type JumpDeps = {
  fs: Pick<LocalFs, 'jumpSearch' | 'cancelJob'> | null;
  /** このデバイスの置き場所の id */
  local: string;
  android: boolean;
  /** 候補 → Rust に渡す項目（置き場所・フォルダ・名前・頻度）。渡した順に 1 対 1 */
  items(entries: NavEntry[]): JumpItem[];
  anchors(): JumpAnchor[];
  /** いま見ている場所 */
  here(): { place: string; dir: string } | null;
  /** インデックスで見つけたこのデバイスの項目 */
  foundEntry(path: string, file?: true): NavEntry;
  /** 検索するだけ。走査の開始は画面側で管理する。`partial` は、上限で一部がインデックスに入っていない置き場所の名前 */
  network?: { entries(words: readonly string[], dirsOnly: boolean): NavEntry[]; building(): boolean; partial(): string[]; subscribe(listen: () => void): () => void };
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

let jobs = 0;

export function createJumpSearcher(deps: JumpDeps): Searcher {
  return ({ words, entries, dirsOnly }, publish) => {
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
    const base = { words, anchors, local: deps.local, exclude, limit: deps.limit, ...(dirsOnly ? { dirsOnly: true } : {}) };

    const searching = words.length > 0;
    let main: JumpFound[] = [];
    let mainMore = false;
    let networkHits: JumpFound[] = [];
    let networkMore = false;
    let networkDone = true;
    let networkJob: string | null = null;
    let networkEntries = new Map<string, NavEntry>();
    let mainFull = false;
    let state: IndexState = 'ready';
    let mainDone = false;

    const emit = (): void => {
      if (!alive) return;
      // 続きがあるかが分かるように、1 つ多く合わせる
      const merged = mergeRanked([main, networkHits], idOf, deps.limit + 1);
      // 語が無いときの一覧は履歴なので、続きの案内は出さない
      const more = searching && (mainMore || networkMore || merged.length > deps.limit);
      const hits = merged.slice(0, deps.limit).flatMap((f) => {
        const e = f.dir === null ? byKey.get(f.key) ?? networkEntries.get(f.key) : deps.foundEntry(f.dir, f.file);
        return e ? [e] : [];
      });
      const building = searching && deps.network?.building() === true;
      const index = building ? 'first' : state;
      let note = searching && (mainDone || building) ? indexNote(index, deps.android) : '';
      const partial = searching && mainDone && !building ? (deps.network?.partial() ?? []) : [];
      if (note === '' && partial.length > 0) note = `${partial.join('、')} の一部はインデックスにありません`;
      publish({ hits, note, more, done: mainDone && networkDone && !building });
    };

    // 1. 候補だけ（すぐ）
    void start((job) => fs.jumpSearch({ ...base, items, index: false }, job)).then((r) => {
      if (!alive || mainFull) return;
      if (r) {
        main = r.hits;
        mainMore = r.more === true;
      }
      // 語があるときは、インデックスの結果まで待つ印は付けない（候補は先に出す）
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
          mainMore = r.more === true;
          mainFull = true;
          state = r.index.state;
        }
        emit();
      });
    }
    // ネットワークの読み取りが進んでも、ローカルの検索はやり直さない。
    const network = deps.network;
    let unsubscribe: (() => void) | undefined;
    if (searching && network) {
      const keyOf = ({ place, dir }: { place: string; dir: string }) => `${place}\n${dir}`;
      const seen = new Set([...items.map(keyOf), ...(here ? [keyOf(here)] : [])]);
      const searchNetwork = (updated: boolean) => {
        const entries = network.entries(words, dirsOnly).filter((entry) => !(dirsOnly && entry.file) && matchesJumpEntry(entry, words));
        const files = new Set(entries.filter((entry) => entry.file).map((entry) => entry.key));
        const candidates = deps.items(entries).filter((item) => files.has(item.key) || !seen.has(keyOf(item)));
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
        if (networkDone) networkMore = false;
        if (updated) emit();
        if (networkDone) return;
        const job = `jump-${++jobs}`;
        networkJob = job;
        void start((id) => fs.jumpSearch({ ...base, items: candidates, index: false }, id), job).then((r) => {
          if (!alive || networkJob !== job) return;
          networkJob = null;
          networkDone = true;
          networkHits = r?.hits ?? [];
          networkMore = r?.more === true;
          emit();
        });
      };
      unsubscribe = network.subscribe(() => searchNetwork(true));
      searchNetwork(false);
    }

    return () => {
      alive = false;
      unsubscribe?.();
      for (const job of pending) void fs.cancelJob(job);
      pending.clear();
    };
  };
}
