import type { SearchPlace } from '../explorer';
import { shownName } from '../names';
import type { Entry, ExplorerApi, GrepHit, SearchOutcome } from '../types';
import { SEARCH_MAX_HITS } from '../types';

/** A result of a search of all places. `key` cannot be a path (paths do not start with `/`) */
export type Found = { key: string; name: string; place: SearchPlace; entry: Entry };
/** A place of that search, with what there is to say about it ('' when it was searched to the end) */
export type PlaceProgress = { id: string; name: string; note: string; running: boolean };

const SEARCHING = '検索中';
const STOPPED = '検索停止中';

/** The folders to search in a place. The folder on screen is added when they do not cover it */
function placeDirs(place: SearchPlace, dir: string): string[] {
  if (!place.current) return place.dirs;
  const covered = place.dirs.some((d) => d === '' || d === dir || dir.startsWith(d.endsWith('/') ? d : `${d}/`));
  return covered ? place.dirs : [dir, ...place.dirs];
}

export function matchesName(name: string, text: string): boolean {
  const t = text.trim().toLowerCase();
  // A name that is not UTF-8 is also compared as it is shown
  return t === '' || name.toLowerCase().includes(t) || shownName(name).toLowerCase().includes(t);
}

/**
 * 名前が text で始まる項目を先に並べる（大文字・小文字は区別しない）。それぞれの中の順は変えない。
 * 絞り込み・サブフォルダの検索の両方で使う（先頭一致を優先する）。
 */
export function preferPrefix<T extends { name: string }>(items: readonly T[], text: string): T[] {
  const t = text.trim().toLowerCase();
  if (t === '') return [...items];
  const head: T[] = [];
  const rest: T[] = [];
  for (const x of items) (shownName(x.name).toLowerCase().startsWith(t) ? head : rest).push(x);
  return [...head, ...rest];
}

export type SearchMode = 'name' | 'content';

/**
 * エクスプローラー 1 つ分の検索。
 *  - 名前の絞り込み（mode === 'name' && !recursive）: 開いているフォルダの一覧を、名前で絞る。
 *  - サブフォルダも（mode === 'name' && recursive && api.search）: 置き場所に頼んで、見つかった順に hits へ溜める。
 *  - 中身の検索（mode === 'content' && api.grep）: ripgrep 等でファイルの中身から探す。
 *  - All places (mode === 'name' && everywhere): each place's own search at the same time, so that a slow or unreachable
 *    one holds nothing back. Results go to `found`.
 */
export class ExplorerSearch {
  open = $state(false);
  text = $state('');
  mode = $state<SearchMode>('name');
  recursive = $state(true);
  caseSensitive = $state(false);
  hits = $state.raw<Entry[]>([]);
  grepHits = $state.raw<GrepHit[]>([]);
  running = $state(false);
  outcome = $state.raw<SearchOutcome | null>(null);
  error = $state<string | null>(null);
  everywhere = $state(false);
  found = $state.raw<Found[]>([]);
  progress = $state.raw<PlaceProgress[]>([]);
  /** The folder the search was last asked in */
  dir = '';

  #ctl: AbortController | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly api: ExplorerApi,
    private readonly errorText: (e: unknown) => string,
    private readonly delayMs = 250,
    private readonly places?: () => readonly SearchPlace[],
  ) {}

  /** Whether there is anywhere else to search */
  get everywhereAvailable(): boolean {
    return (this.places?.().length ?? 0) > 1;
  }

  get searchingEverywhere(): boolean {
    return this.everywhere && this.mode === 'name' && this.showingResults;
  }

  get available(): boolean {
    return this.api.search !== undefined;
  }

  get grepAvailable(): boolean {
    return this.api.grep !== undefined;
  }

  get nameQuery(): { text: string; dirsOnly: boolean } {
    const raw = this.text.trim().replaceAll('\\', '/');
    return { text: raw.replace(/^\/+|\/+$/g, '').trim(), dirsOnly: raw.startsWith('/') };
  }

  /** 結果の一覧（サブフォルダ検索 or 中身検索）を出すか。文字が無いうちは、フォルダの一覧のまま */
  get showingResults(): boolean {
    if (!this.open || this.text.trim() === '') return false;
    if (this.mode === 'content') return this.grepAvailable;
    return this.nameQuery.text !== '' && (this.everywhere || (this.recursive && this.available));
  }

  get filtering(): boolean {
    return this.open && !this.showingResults && this.text.trim() !== '';
  }

  /** 検索を（予約して）やり直す */
  refresh(dir: string): void {
    this.#cancelRun();
    this.#clear();
    this.dir = dir;
    if (!this.showingResults) return;
    this.running = true;
    // A search of all places asks several servers: wait longer for the typing to end
    this.#timer = setTimeout(() => void this.#run(dir), this.searchingEverywhere ? this.delayMs * 2 : this.delayMs);
  }

  /** Stops what is running and keeps what was found */
  stop(): void {
    if (!this.running) return;
    this.#cancelRun();
    this.outcome = { partial: 'stopped' };
    this.progress = this.progress.map((p) => (p.running ? { ...p, running: false, note: STOPPED } : p));
  }

  /** Takes a result off the list (it was deleted). `key` is the path, or the key of a result of all places */
  forget(key: string): void {
    this.hits = this.hits.filter((h) => h.path !== key);
    this.found = this.found.filter((f) => f.key !== key);
  }

  #clear(): void {
    this.hits = [];
    this.grepHits = [];
    this.found = [];
    this.progress = [];
    this.outcome = null;
    this.error = null;
  }

  #cancelRun(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#ctl?.abort();
    this.#ctl = null;
    this.running = false;
  }

  async #run(dir: string): Promise<void> {
    this.#timer = null;
    if (this.mode === 'content') {
      const grep = this.api.grep;
      if (!grep) return;
      const ctl = new AbortController();
      this.#ctl = ctl;
      try {
        const outcome = await grep.call(
          this.api,
          { dir, text: this.text.trim(), caseSensitive: this.caseSensitive, useIgnore: true },
          {
            signal: ctl.signal,
            hits: (entries) => {
              if (ctl.signal.aborted) return;
              const room = SEARCH_MAX_HITS - this.grepHits.length;
              if (room <= 0) return;
              this.grepHits = [...this.grepHits, ...entries.slice(0, room)];
              if (this.grepHits.length >= SEARCH_MAX_HITS) {
                this.outcome = { partial: 'hits' };
                ctl.abort();
              }
            },
          },
        );
        if (!ctl.signal.aborted) this.outcome = outcome;
      } catch (e) {
        if (!ctl.signal.aborted) this.error = this.errorText(e);
      } finally {
        if (this.#ctl === ctl) {
          this.#ctl = null;
          this.running = false;
        }
      }
      return;
    }

    if (this.everywhere) return this.#runEverywhere(dir);

    const search = this.api.search;
    if (!search) return;
    const ctl = new AbortController();
    this.#ctl = ctl;
    try {
      const { text, dirsOnly } = this.nameQuery;
      const outcome = await search.call(
        this.api,
        { dir, text, ...(dirsOnly ? { dirsOnly: true } : {}) },
        {
          signal: ctl.signal,
          hits: (entries) => {
            if (ctl.signal.aborted) return;
            const room = SEARCH_MAX_HITS - this.hits.length;
            if (room <= 0) return;
            const matching = dirsOnly ? entries.filter((entry) => entry.kind === 'dir') : entries;
            this.hits = preferPrefix([...this.hits, ...matching.slice(0, room)], text);
            // 画面の上限に達したら、止める（置き場所の上限より先に）
            if (this.hits.length >= SEARCH_MAX_HITS) {
              this.outcome = { partial: 'hits' };
              ctl.abort();
            }
          },
        },
      );
      if (!ctl.signal.aborted) this.outcome = outcome;
    } catch (e) {
      if (!ctl.signal.aborted) this.error = this.errorText(e);
    } finally {
      if (this.#ctl === ctl) {
        this.#ctl = null;
        this.running = false;
      }
    }
  }

  async #runEverywhere(dir: string): Promise<void> {
    const places = this.places?.() ?? [];
    const ctl = new AbortController();
    this.#ctl = ctl;
    const { text, dirsOnly } = this.nameQuery;
    const query = { text, ...(dirsOnly ? { dirsOnly: true } : {}) };
    // No place may fill the whole list
    const room = Math.floor(SEARCH_MAX_HITS / Math.max(1, places.length));
    let partial: SearchOutcome['partial'] = null;
    this.progress = places.map((p) => ({ id: p.id, name: p.name, note: p.unavailable ?? SEARCHING, running: !p.unavailable }));
    // Two places can show the same item (a server, and one folder of it added as a place of its own): it is listed
    // once, under the place nearer to it
    const byAddress = new Map<string, Found>();
    const done = (id: string, note: string): void => {
      this.progress = this.progress.map((p) => (p.id === id ? { ...p, note, running: false } : p));
    };

    const one = async (place: SearchPlace): Promise<void> => {
      const own = new AbortController();
      const abort = (): void => own.abort();
      ctl.signal.addEventListener('abort', abort, { once: true });
      const seen = new Set<string>();
      let full = false;
      const add = (entries: Entry[]): void => {
        if (own.signal.aborted) return;
        const fresh: Found[] = [];
        const replaced = new Set<string>();
        for (const entry of entries) {
          const key = `/${place.id}/${entry.path}`;
          if ((dirsOnly && entry.kind !== 'dir') || seen.has(key)) continue;
          seen.add(key);
          const item = { key, name: entry.name, place, entry };
          const address = place.address === undefined ? null : place.address + entry.path;
          const other = address === null ? undefined : byAddress.get(address);
          if (!other || place.address!.length > other.place.address!.length) {
            if (other) replaced.add(other.key);
            if (address !== null) byAddress.set(address, item);
            fresh.push(item);
          }
          if (seen.size >= room) {
            full = true;
            own.abort();
            break;
          }
        }
        if (fresh.length > 0) this.found = preferPrefix([...this.found.filter((f) => !replaced.has(f.key)), ...fresh], text);
      };
      try {
        const { api } = place.explorer();
        const results = await Promise.allSettled(
          placeDirs(place, dir).map((d) => api.search!({ dir: d, ...query }, { signal: own.signal, hits: add })),
        );
        if (ctl.signal.aborted) return;
        const read = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
        // One folder of several that cannot be read (an empty drive) does not fail the place
        if (!full && read.length === 0) throw (results[0] as PromiseRejectedResult).reason;
        const stopped = full ? 'hits' : (read.find((o) => o.partial)?.partial ?? null);
        partial ??= stopped;
        done(place.id, stopped ? STOPPED : '');
      } catch (e) {
        if (!ctl.signal.aborted) done(place.id, this.errorText(e));
      } finally {
        ctl.signal.removeEventListener('abort', abort);
      }
    };

    await Promise.all(places.filter((p) => !p.unavailable).map(one));
    if (this.#ctl !== ctl) return;
    this.outcome = { partial };
    this.#ctl = null;
    this.running = false;
  }

  close(): void {
    this.#cancelRun();
    this.#clear();
    this.open = false;
    this.mode = 'name';
    this.text = '';
    this.everywhere = false;
  }
}
