import type { NavEntry } from '../components/PlacesNav.svelte';
import type { Searcher } from '../components/BookmarkSearch.svelte';
import { mergeRanked, type IndexState, type JumpAnchor, type JumpFound, type JumpItem } from './jump';
import type { LocalFs } from './fs/local';
import type { NetworkFound, NetworkHit, NetworkSearch } from './networkJumpIndex';

// 「フォルダへジャンプ」の探索（BookmarkSearch の `search`）。打つたびに、前の探索を止めて、新しく始める（古い結果は捨てる・Rust の処理も打ち切る）。
//   1. 履歴・ブックマーク・ドライブ: すぐ Rust に並べてもらって出す（インデックスを待たない）
//   2. インデックス: 候補と合わせて Rust が並べた結果が来たら、並びを置き換える（作成中は、読めた分だけ）
//   3. ネットワークのインデックスも Rust に探してもらって、合流する。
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
  /** 検索するだけ。作成の開始は画面側で管理する。`partial` は、一部がインデックスに入っていない置き場所の名前 */
  network?: {
    search(req: Omit<NetworkSearch, 'places'>, job: string): Promise<NetworkFound>;
    entry(hit: NetworkHit): NavEntry;
    building(): boolean;
    partial(): string[];
    subscribe(listen: () => void): () => void;
  };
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
    // ネットワークのインデックスが変わっても、ローカルの検索はやり直さない。
    const network = deps.network;
    let unsubscribe: (() => void) | undefined;
    if (searching && network) {
      // 候補にあるフォルダと、いま見ているフォルダは、インデックスからは出さない
      const seen = [...items, ...(here ? [here] : [])].map(({ place, dir }): [string, string] => [place, dir]);
      const req = { words, dirsOnly, anchors, exclude: seen, limit: deps.limit };
      let running = false;
      let again = false;
      const searchNetwork = (): void => {
        // 変化は続けて届く。動いている探索は止めず、終わったら 1 回だけ探し直す
        if (running) {
          again = true;
          return;
        }
        running = true;
        void start((job) => network.search(req, job)).then((r) => {
          running = false;
          if (!alive) return;
          networkDone = true;
          if (r) {
            const found = r.hits.map((hit) => ({ entry: network.entry(hit), score: hit.score }));
            networkEntries = new Map(found.map(({ entry }) => [entry.key, entry]));
            networkHits = found.map(({ entry, score }) => ({ key: entry.key, dir: null, score }));
            networkMore = r.more;
          }
          emit();
          if (again) {
            again = false;
            searchNetwork();
          }
        });
      };
      networkDone = false;
      unsubscribe = network.subscribe(searchNetwork);
      searchNetwork();
    }

    return () => {
      alive = false;
      unsubscribe?.();
      for (const job of pending) void fs.cancelJob(job);
      pending.clear();
    };
  };
}
