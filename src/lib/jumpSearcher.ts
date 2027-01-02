import type { NavEntry } from '../components/PlacesNav.svelte';
import type { Searcher } from '../components/BookmarkSearch.svelte';
import { mergeRanked, type IndexState, type JumpAnchor, type JumpFound, type JumpItem } from './jump';
import type { LocalFs } from './fs/local';
import type { NetworkFound, NetworkHit, NetworkSearch } from './networkJumpIndex';

// 打つたびに前の探索を止めて新しく始める。インデックスを待たずに候補を先に出し、インデックスとネットワークのインデックスの結果は、届いたら足す。

export type JumpDeps = {
  fs: Pick<LocalFs, 'jumpSearch' | 'cancelJob'> | null;
  /** このデバイスの置き場所の id */
  local: string;
  android: boolean;
  /** 渡した順に 1 対 1 */
  items(entries: NavEntry[]): JumpItem[];
  anchors(): JumpAnchor[];
  here(): { place: string; dir: string } | null;
  foundEntry(path: string, file?: true): NavEntry;
  /** 検索だけをする（インデックスの作成は始めない） */
  network?: {
    search(req: Omit<NetworkSearch, 'places'>, job: string): Promise<NetworkFound>;
    entry(hit: NetworkHit): NavEntry;
    building(): boolean;
    subscribe(listen: () => void): () => void;
  };
  limit: number;
};

const idOf = (f: JumpFound): string => (f.dir === null ? f.key : `index:${f.dir}`);

export function indexNote(state: IndexState, android: boolean): string {
  if (state === 'first') return 'インデックス作成中';
  if (state === 'partial') return '一部インデックス作成中';
  // Android にはインデックスが無いので、案内は出さない
  if (state === 'none') return android ? '' : 'インデックス未作成';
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
    let networkHits: JumpFound[] = [];
    let networkDone = true;
    let networkEntries = new Map<string, NavEntry>();
    let mainFull = false;
    let state: IndexState = 'ready';
    let mainDone = false;

    const emit = (): void => {
      if (!alive) return;
      const hits = mergeRanked([main, networkHits], idOf, deps.limit).flatMap((f) => {
        const e = f.dir === null ? byKey.get(f.key) ?? networkEntries.get(f.key) : deps.foundEntry(f.dir, f.file);
        return e ? [e] : [];
      });
      const building = searching && deps.network?.building() === true;
      // A place built for the first time does not stop the rest from being searched: the note says only a part is
      // missing, and what was not found is said to be so
      const index = building && state !== 'first' ? 'partial' : state;
      const note = searching && (mainDone || building) ? indexNote(index, deps.android) : '';
      publish({ hits, note, done: mainDone && networkDone });
    };

    void start((job) => fs.jumpSearch({ ...base, items, index: false }, job)).then((r) => {
      if (!alive || mainFull) return;
      if (r) main = r.hits;
      // 語があるときは、インデックスの結果が来るまで done にしない
      if (!searching) mainDone = true;
      emit();
    });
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
