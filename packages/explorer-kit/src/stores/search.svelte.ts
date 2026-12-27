import { shownName } from '../names';
import type { Entry, ExplorerApi, GrepHit, SearchOutcome } from '../types';
import { SEARCH_MAX_HITS } from '../types';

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

  #ctl: AbortController | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly api: ExplorerApi,
    private readonly errorText: (e: unknown) => string,
    private readonly delayMs = 250,
  ) {}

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
    return this.recursive && this.available && this.nameQuery.text !== '';
  }

  get filtering(): boolean {
    return this.open && !this.showingResults && this.text.trim() !== '';
  }

  /** 検索を（予約して）やり直す */
  refresh(dir: string): void {
    this.#cancelRun();
    this.hits = [];
    this.grepHits = [];
    this.outcome = null;
    this.error = null;
    if (!this.showingResults) return;
    this.running = true;
    this.#timer = setTimeout(() => void this.#run(dir), this.delayMs);
  }

  /** 検索を止める。そこまでに見つけたものは残す */
  stop(): void {
    if (!this.running) return;
    this.#cancelRun();
    this.outcome = { partial: 'stopped' };
  }

  /** 削除した項目を、結果から外す */
  forget(path: string): void {
    this.hits = this.hits.filter((h) => h.path !== path);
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

  close(): void {
    this.#cancelRun();
    this.open = false;
    this.mode = 'name';
    this.text = '';
    this.hits = [];
    this.grepHits = [];
    this.outcome = null;
    this.error = null;
  }
}
