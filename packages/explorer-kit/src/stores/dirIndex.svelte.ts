import { SvelteMap } from 'svelte/reactivity';
import { parentOf } from '../path';
import type { DirIndexLike, DirState, Entry } from '../types';

/** 読めなかった一覧を読み直すまでの時間（ms） */
const RETRY_MS = 5_000;

export function affects(dir: string, changed: string): boolean {
  if (dir === changed || dir === parentOf(changed)) return true;
  return dir.startsWith(changed + '/');
}

export type DirIndexOptions = {
  list(dir: string): Promise<Entry[]>;
  /** 失敗が「そのフォルダが無い」か（無ければ、どの失敗も error） */
  isMissing?(e: unknown): boolean;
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

  constructor(private readonly options: DirIndexOptions) {}

  /** フォルダの一覧の今の状態（なければ undefined。描画の中で読むと、捨てられたときに見ている側が気付く） */
  state(dir: string): DirState | undefined {
    return this.dirs.get(dir);
  }

  ensure(dir: string): void {
    const st = this.dirs.get(dir);
    if (st?.kind === 'ok' && st.stale) {
      if (!this.refreshing.has(dir)) this.load(dir, true);
      return;
    }
    // 読めなかったものは RETRY_MS のあと読み直す（一時的な失敗が、再読み込みまで続かないように）
    if (st !== undefined && !(st.kind === 'error' && Date.now() - st.at >= RETRY_MS)) return;
    this.load(dir);
  }

  /** 読む。silent のときは、いまの一覧を見せたまま読み直す（読み終えると入れ替える。「読み込み中」に戻さない） */
  private load(dir: string, silent = false): void {
    const g = this.gen.get(dir) ?? 0;
    if (silent) this.refreshing.add(dir);
    else this.dirs.set(dir, { kind: 'loading' });
    this.options.list(dir).then(
      (list) => {
        if ((this.gen.get(dir) ?? 0) !== g) return;
        this.refreshing.delete(dir);
        const entries = new Map(list.map((e) => [e.name, e]));
        this.dirs.set(dir, { kind: 'ok', entries });
        this.loaded(dir, entries);
      },
      (e: unknown) => {
        if ((this.gen.get(dir) ?? 0) !== g) return;
        this.refreshing.delete(dir);
        const missing = this.options.isMissing?.(e) ?? false;
        this.dirs.set(dir, missing ? { kind: 'missing' } : { kind: 'error', message: e instanceof Error ? e.message : String(e), at: Date.now() });
      },
    );
  }

  /** 一覧を読み終えたとき（継いだ側が、読めた中身を使う） */
  protected loaded(_dir: string, _entries: Map<string, Entry>): void {}

  /** 手元のキャッシュをすべて捨てる（置き場所が変わったとき）。読んでいる途中の結果も、世代を進めて捨てる */
  clear(): void {
    for (const dir of this.dirs.keys()) this.gen.set(dir, (this.gen.get(dir) ?? 0) + 1);
    this.dirs.clear();
    this.refreshing.clear();
  }

  /**
   * すべてのキャッシュを古いものにする（読み方を変えたとき。隠しファイルの切り替えなど）。keep のフォルダだけは見せたまま読み直し、他は捨てる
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
