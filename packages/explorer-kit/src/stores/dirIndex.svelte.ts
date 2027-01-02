import { SvelteMap } from 'svelte/reactivity';
import { parentOf } from '../path';
import type { DirIndexLike, DirState, Entry } from '../types';

/** 読めなかった一覧を読み直すまでの時間（ms） */
const RETRY_MS = 5_000;
/**
 * How long after a read of a followed folder ends the next one starts. Nothing says when such a folder changes, so
 * there is no signal to wait for; the pause is what keeps the place from being asked without end
 */
export const FOLLOW_MS = 5_000;

export function affects(dir: string, changed: string): boolean {
  if (dir === changed || dir === parentOf(changed)) return true;
  return dir.startsWith(changed + '/');
}

function sameEntries(a: ReadonlyMap<string, Entry>, b: ReadonlyMap<string, Entry>): boolean {
  if (a.size !== b.size) return false;
  for (const [name, entry] of b) {
    const old = a.get(name);
    if (old === undefined || JSON.stringify(old) !== JSON.stringify(entry)) return false;
  }
  return true;
}

/** first: nothing is shown yet. stale: the app changed something. refresh: the folder may have changed elsewhere */
type LoadMode = 'first' | 'stale' | 'refresh';

export type DirIndexOptions = {
  list(dir: string): Promise<Entry[]>;
  /** 失敗が「そのフォルダが無い」か。省くと、どの失敗も error */
  isMissing?(e: unknown): boolean;
  /** Whether reading again cannot help (a refused password): a followed folder is then left alone */
  isFinal?(e: unknown): boolean;
};

/**
 * フォルダの一覧の手元のキャッシュ。必要になったフォルダだけ読み、変わったら（invalidate）そのキャッシュを捨てる。
 * 読めなかったものは、次に必要になったとき（ensure）もう一度読む。
 */
export class DirIndex implements DirIndexLike {
  protected dirs = new SvelteMap<string, DirState>();
  /** 再読み込みの世代。読んでいる途中で変わったら、その結果は捨てる */
  private gen = new Map<string, number>();
  /** 見せたまま読み直しているフォルダ */
  private refreshing = new Set<string>();
  /** Folders asked to be read again while that was not possible */
  private later = new Set<string>();
  /** When the last read of a folder ended, and how long it took */
  private reads = new Map<string, { took: number; end: number }>();
  private waits = new Map<string, ReturnType<typeof setTimeout>>();
  private held = false;
  private followed = new Set<string>();
  private follows = new Map<string, ReturnType<typeof setTimeout>>();
  /** Folders whose last read failed in a way that reading again cannot help */
  private refused = new Set<string>();

  constructor(private readonly options: DirIndexOptions) {}

  /** フォルダの一覧の今の状態（なければ undefined。描画の中で読むと、捨てられたときに見ている側が気付く） */
  state(dir: string): DirState | undefined {
    return this.dirs.get(dir);
  }

  ensure(dir: string): void {
    const st = this.dirs.get(dir);
    if (st?.kind === 'ok' && st.stale) {
      if (!this.refreshing.has(dir)) this.load(dir, 'stale');
      return;
    }
    // 読めなかったものは RETRY_MS のあと読み直す（一時的な失敗が、再読み込みまで続かないように）
    if (st !== undefined && !(st.kind === 'error' && Date.now() - st.at >= RETRY_MS)) return;
    this.load(dir, 'first');
  }

  /**
   * The folder may have changed outside the app: reads it again behind the shown list. Requests during a read are
   * answered by one more read after it, which waits as long as the last one took, so a folder that keeps changing
   * is read at most half of the time
   */
  refresh(dir: string): void {
    const st = this.dirs.get(dir);
    if (st === undefined || this.waits.has(dir)) return;
    if (this.held || st.kind === 'loading' || this.refreshing.has(dir)) {
      this.later.add(dir);
      return;
    }
    const last = this.reads.get(dir);
    const wait = last ? last.end + last.took - Date.now() : 0;
    if (wait > 0) {
      this.waits.set(dir, setTimeout(() => {
        this.waits.delete(dir);
        this.refresh(dir);
      }, wait));
      return;
    }
    this.load(dir, 'refresh');
  }

  /**
   * Keeps reading these folders, whose places tell of no change, each `FOLLOW_MS` after its last read ended. Takes
   * the place of the folders given before
   */
  follow(dirs: readonly string[]): void {
    this.followed = new Set(dirs);
    for (const dir of [...this.follows.keys()]) if (!this.followed.has(dir)) this.unschedule(dir);
    for (const dir of this.followed) this.schedule(dir);
  }

  /** The next read of a followed folder. Not while one is running or waiting: its end comes here again */
  private schedule(dir: string): void {
    if (!this.followed.has(dir) || this.follows.has(dir) || this.waits.has(dir) || this.refreshing.has(dir) || this.refused.has(dir)) return;
    if (this.dirs.get(dir)?.kind !== 'ok') return;
    this.follows.set(dir, setTimeout(() => {
      this.follows.delete(dir);
      this.refresh(dir);
    }, FOLLOW_MS));
  }

  private unschedule(dir: string): void {
    clearTimeout(this.follows.get(dir));
    this.follows.delete(dir);
  }

  /** While held (a name is being typed in a list), `refresh` leaves the lists as they are */
  hold(on: boolean): void {
    this.held = on;
    if (on) return;
    for (const dir of [...this.later]) {
      this.later.delete(dir);
      this.refresh(dir);
    }
  }

  /** 読む。first でないときは、いまの一覧を見せたまま読み直す（読み終えると入れ替える。「読み込み中」に戻さない） */
  private load(dir: string, mode: LoadMode): void {
    const g = this.gen.get(dir) ?? 0;
    const started = Date.now();
    this.unschedule(dir);
    if (mode === 'first') this.dirs.set(dir, { kind: 'loading' });
    else this.refreshing.add(dir);
    const done = (apply: () => void): void => {
      if ((this.gen.get(dir) ?? 0) !== g) return;
      this.refreshing.delete(dir);
      const end = Date.now();
      this.reads.set(dir, { took: end - started, end });
      // A name started being typed during the read: the list stays until it is done
      if (mode === 'refresh' && this.held) {
        this.later.add(dir);
        return;
      }
      apply();
      if (this.later.delete(dir)) this.refresh(dir);
      else this.schedule(dir);
    };
    this.options.list(dir).then(
      (list) => done(() => {
        this.refused.delete(dir);
        const entries = new Map(list.map((e) => [e.name, e]));
        const old = this.dirs.get(dir);
        if (mode === 'refresh' && old?.kind === 'ok' && !old.stale && sameEntries(old.entries, entries)) return;
        this.dirs.set(dir, { kind: 'ok', entries });
        this.loaded(dir, entries);
      }),
      (e: unknown) => done(() => {
        if (this.options.isFinal?.(e)) this.refused.add(dir);
        const missing = this.options.isMissing?.(e) ?? false;
        // Nobody asked for this read: a place that does not answer keeps showing what it had
        if (mode === 'refresh' && !missing && this.dirs.get(dir)?.kind === 'ok') return;
        this.dirs.set(dir, missing ? { kind: 'missing' } : { kind: 'error', message: e instanceof Error ? e.message : String(e), at: Date.now() });
      }),
    );
  }

  /** 継承先が、読めた中身を使うためのもの */
  protected loaded(_dir: string, _entries: Map<string, Entry>): void {}

  /** 手元のキャッシュをすべて捨てる（置き場所が変わったとき）。読んでいる途中の結果も、世代を進めて捨てる */
  clear(): void {
    for (const dir of this.dirs.keys()) this.gen.set(dir, (this.gen.get(dir) ?? 0) + 1);
    this.dirs.clear();
    this.refreshing.clear();
    this.later.clear();
    this.reads.clear();
    for (const timer of this.waits.values()) clearTimeout(timer);
    this.waits.clear();
    for (const dir of [...this.follows.keys()]) this.unschedule(dir);
    this.refused.clear();
  }

  /**
   * すべてのキャッシュを古いものにする。keep のフォルダだけは見せたまま読み直し、他は捨てる
   */
  invalidateAll(keep: readonly string[]): void {
    for (const dir of [...this.dirs.keys()]) {
      this.gen.set(dir, (this.gen.get(dir) ?? 0) + 1);
      this.refreshing.delete(dir);
      const st = this.dirs.get(dir);
      if (st?.kind === 'ok' && keep.includes(dir)) this.dirs.set(dir, { kind: 'ok', entries: st.entries, stale: true });
      else this.dirs.delete(dir);
    }
  }

  /**
   * 変わった項目に関わるフォルダのキャッシュを古いものにする。その項目のフォルダと、その親フォルダで読めていたものは、一覧を見せたまま、見る側が次に読み直す（`stale`。スクロールとカーソルを動かさない）。
   * それ以外（下の階層など）は捨てて、見るときに読む
   */
  invalidate(changed: string): void {
    for (const dir of [...this.dirs.keys()]) {
      if (!affects(dir, changed)) continue;
      this.gen.set(dir, (this.gen.get(dir) ?? 0) + 1);
      this.refreshing.delete(dir);
      const st = this.dirs.get(dir);
      if (st?.kind === 'ok' && (dir === changed || dir === parentOf(changed))) this.dirs.set(dir, { kind: 'ok', entries: st.entries, stale: true });
      else this.dirs.delete(dir);
    }
  }
}
