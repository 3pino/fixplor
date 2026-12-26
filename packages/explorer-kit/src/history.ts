import { crossTransfer, rekey, verifyDigests, verifyPair, type CrossApplied, type CrossSource, type Renamed } from './crossPlace';
import { undoPasteConfirm } from './ops';
import { shownBase, shownName } from './names';
import { baseName, childPath, parentOf } from './path';
import { canTrash, compareTree, errorCodeOf, findEntry, holdsTree, namesText, readTree, removeTreeForGood, takeAwayTree, type PlaceRef, type TreeSnapshot, type TreeState } from './placeOps';
import type { ConfirmOptions, ExplorerApi, TrashEntry } from './types';

// 元に戻す・やり直す（Ctrl+Z・Ctrl+Y）の履歴。画面に依らない。アプリ全体で 1 つ（タブ・置き場所をまたぐ）。
// 対象: 名前の変更・移動・ペースト（コピーしたものの貼り付け）・ゴミ箱へ移す・新しいファイル（フォルダ）。
// Undoing a paste into a place without a trash deletes for good: it always asks first and never deletes what changed after the paste.
// Operations that cannot be undone (overwrites, permanent deletes, uploads…) leave a barrier, so that the next Ctrl+Z says so
// instead of silently undoing an older, unrelated operation.
// 1 つの項目は、操作した置き場所（api）を持つので、別の置き場所を見ていても、同じ置き場所へ戻す。

export type HistoryProgress = (done: number, total: number) => void;

/** What an undo or redo may ask of the screen. */
export type HistoryEnv = {
  confirm(opts: ConfirmOptions): Promise<boolean>;
  /** Something the user has to know although the operation succeeded (for example, items that were kept). */
  note(text: string): void;
  /** Words an error for the user. The default is its message */
  errorText?(e: unknown): string;
};

export type HistoryEntry = {
  label: string;
  total?: number;
  /** Set on a barrier: why the operation cannot be undone. */
  blocked?: string;
  undo(onProgress?: HistoryProgress, env?: HistoryEnv): Promise<void>;
  redo(onProgress?: HistoryProgress, env?: HistoryEnv): Promise<void>;
};

/** The user declined. Nothing (more) was done and the entry stays. */
export class HistoryDeclinedError extends Error {
  constructor(readonly progressed = false) {
    super('取り消しました');
    this.name = 'HistoryDeclinedError';
  }
}

/** The operation cannot be undone (any more). The entry is dropped and nothing older was touched. */
export class HistoryBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryBlockedError';
  }
}

/** Some items failed. `progressed` tells that others succeeded, so both undo and redo have something left to do. */
export class HistoryStepError extends Error {
  constructor(
    message: string,
    readonly progressed: boolean,
  ) {
    super(message);
    this.name = 'HistoryStepError';
  }
}

/** Operations are still running, so it is not known yet what the latest one is. */
export class HistoryBusyError extends Error {
  constructor() {
    super('進行中の操作が終わってから、もう一度試してください');
    this.name = 'HistoryBusyError';
  }
}

const LIMIT = 100;

export class ExplorerHistory {
  #undo: HistoryEntry[] = [];
  #redo: HistoryEntry[] = [];
  #busy = false;
  /** Operations that are still running (see `hold`) */
  #held = new Set<symbol>();

  get busy(): boolean {
    return this.#busy;
  }
  get canUndo(): boolean {
    return this.#undo.length > 0;
  }
  get canRedo(): boolean {
    return this.#redo.length > 0;
  }
  get undoLabel(): string | null {
    return this.#undo.at(-1)?.label ?? null;
  }
  get redoLabel(): string | null {
    return this.#redo.at(-1)?.label ?? null;
  }
  get undoTotal(): number {
    return this.#undo.at(-1)?.total ?? 1;
  }
  get redoTotal(): number {
    return this.#redo.at(-1)?.total ?? 1;
  }
  /** The entry the next undo or redo works on. */
  peek(way: 'undo' | 'redo'): HistoryEntry | null {
    return (way === 'undo' ? this.#undo : this.#redo).at(-1) ?? null;
  }

  /** 操作を積む（やり直しの履歴は捨てる） */
  push(e: HistoryEntry): void {
    this.#undo.push(e);
    if (this.#undo.length > LIMIT) this.#undo.shift();
    this.#redo = [];
  }

  /** Records an operation that cannot be undone. The next undo reports it instead of undoing something older. */
  pushBarrier(label: string, reason = 'この操作は元に戻せません'): void {
    const refuse = (): Promise<void> => Promise.reject(new HistoryBlockedError(reason));
    this.push({ label, blocked: reason, undo: refuse, redo: refuse });
  }

  /** Forgets one entry (it was undone another way, or the user gave up on it). */
  drop(e: HistoryEntry): void {
    this.#undo = this.#undo.filter((x) => x !== e);
    this.#redo = this.#redo.filter((x) => x !== e);
  }

  clear(): void {
    this.#undo = [];
    this.#redo = [];
    this.#held.clear();
  }

  /** Marks an operation that will be recorded when it ends. Undo and redo are refused until every one of them is released. */
  hold(): () => void {
    const token = Symbol('hold');
    this.#held.add(token);
    return () => void this.#held.delete(token);
  }

  /**
   * 元に戻す。戻した操作の名前を返す（履歴が無ければ null）。失敗したら、その操作は履歴に残したまま、reject する。
   * 実行中に呼ばれたときは何もしない（null）
   */
  async undo(onProgress?: HistoryProgress, env?: HistoryEnv): Promise<string | null> {
    return this.#run('undo', onProgress, env);
  }
  async redo(onProgress?: HistoryProgress, env?: HistoryEnv): Promise<string | null> {
    return this.#run('redo', onProgress, env);
  }

  async #run(way: 'undo' | 'redo', onProgress?: HistoryProgress, env?: HistoryEnv): Promise<string | null> {
    if (this.#busy) return null;
    if (this.#held.size > 0) throw new HistoryBusyError();
    const e = this.peek(way);
    if (!e) return null;
    if (e.blocked !== undefined) {
      // One message covers every barrier in a row. What comes next is named, so pressing again is a decision.
      while (this.peek('undo')?.blocked !== undefined) this.#undo.pop();
      const next = this.undoLabel;
      throw new HistoryBlockedError(`「${e.label}」は元に戻せません: ${e.blocked}${next === null ? '' : `。もう一度元に戻すと、その前の「${next}」を元に戻します`}`);
    }
    const redoAtStart = this.#redo;
    // Entries are found by identity: an operation may be pushed while this one runs.
    const keepFor = (other: 'undo' | 'redo'): void => {
      if (other === 'undo') this.#undo = [...this.#undo.filter((x) => x !== e), e];
      else if (this.#redo === redoAtStart) this.#redo = [...this.#redo.filter((x) => x !== e), e];
    };
    const remove = (from: 'undo' | 'redo'): void => {
      if (from === 'undo') this.#undo = this.#undo.filter((x) => x !== e);
      else this.#redo = this.#redo.filter((x) => x !== e);
    };
    this.#busy = true;
    try {
      await e[way](onProgress, env);
      keepFor(way === 'undo' ? 'redo' : 'undo');
      remove(way);
      return e.label;
    } catch (err) {
      if (err instanceof HistoryBlockedError) this.drop(e);
      // Partly done: what succeeded can be reverted from the other side as well.
      else if ((err instanceof HistoryStepError || err instanceof HistoryDeclinedError) && err.progressed) keepFor(way === 'undo' ? 'redo' : 'undo');
      throw err;
    } finally {
      this.#busy = false;
    }
  }
}

export const explorerHistory = new ExplorerHistory();

// ---- 操作ごとの履歴の作り方 ----
// Every entry remembers per item which side it is on, so a retry after a partial failure only handles what is left.

const messageOf = (e: unknown, env?: HistoryEnv): string => env?.errorText?.(e) ?? (e instanceof Error ? e.message : String(e));

/** 失敗した件をまとめて 1 つの文にする */
function throwFailed(failed: readonly string[], progressed: boolean): void {
  if (failed.length > 0) throw new HistoryStepError(failed.length === 1 ? failed[0] : `${failed.length} 件で失敗しました（${failed[0]}）`, progressed);
}

/** 複数の項目を、順に扱う。1 件でも失敗したら、残りも扱ってから、その文を持って reject する（成功した分は済んでいる） */
async function each<T>(list: readonly T[], run: (item: T) => Promise<void>, onProgress?: HistoryProgress, env?: HistoryEnv): Promise<void> {
  const failed: string[] = [];
  let done = 0;
  for (const item of list) {
    try {
      await run(item);
    } catch (e) {
      failed.push(messageOf(e, env));
    }
    onProgress?.(++done, list.length);
  }
  throwFailed(failed, failed.length < list.length);
}

type Api = Pick<ExplorerApi, 'move' | 'moveMany' | 'copy' | 'copyMany' | 'trash' | 'trashMany' | 'restore' | 'restoreMany'>;

/** 失敗の理由に、項目の名前を入れる（同名がある・見つからない） */
function named(path: string, way: 'undo' | 'redo', e: { code?: unknown; message: string }): string {
  if (e.code === 'exists') return way === 'undo' ? `「${shownBase(path)}」は元の場所に同じ名前があるため、戻せません` : `「${shownBase(path)}」は同じ名前があるため、やり直せません`;
  if (e.code === 'not_found') return `「${shownBase(path)}」が見つからないため、${way === 'undo' ? '戻せません' : 'やり直せません'}`;
  return e.message;
}

export function moveEntry(api: Pick<Api, 'move' | 'moveMany'>, moves: readonly { from: string; to: string }[], onChange: (path: string) => void = () => {}): HistoryEntry {
  const label = moves.length === 1 ? `${parentOf(moves[0].from) === parentOf(moves[0].to) ? '名前の変更' : '移動'}: ${shownBase(moves[0].from)}` : `移動: ${moves.length} 件`;
  const state = moves.map((m) => ({ ...m, moved: true }));
  const run = async (way: 'undo' | 'redo', onProgress?: HistoryProgress, env?: HistoryEnv): Promise<void> => {
    const list = way === 'undo' ? state.filter((m) => m.moved).reverse() : state.filter((m) => !m.moved);
    const pairs = list.map((m) => (way === 'undo' ? { from: m.to, to: m.from } : { from: m.from, to: m.to }));
    const settle = (i: number, error: { code?: unknown; message: string } | null): string | null => {
      // `partial`: everything arrived, but the side it came from could not be (fully) removed
      if (error && error.code !== 'partial') return named(pairs[i].to, way, error);
      list[i].moved = way === 'redo';
      onChange(pairs[i].from);
      onChange(pairs[i].to);
      if (error) env?.note(`「${shownBase(pairs[i].to)}」: ${error.message}`);
      return null;
    };
    if (pairs.length > 1 && api.moveMany) {
      const res = await api.moveMany(pairs);
      const failed = pairs.flatMap((_, i) => settle(i, res[i]?.error ? { code: res[i].code, message: res[i].error! } : null) ?? []);
      onProgress?.(pairs.length, pairs.length);
      throwFailed(failed, failed.length < pairs.length);
      return;
    }
    await each(
      pairs.map((p, i) => ({ p, i })),
      async ({ p, i }) => {
        const failed = await api.move(p.from, p.to).then(
          () => settle(i, null),
          (e: unknown) => settle(i, { code: errorCodeOf(e), message: messageOf(e, env) }),
        );
        if (failed !== null) throw new Error(failed);
      },
      onProgress,
      env,
    );
  };
  return { label, total: moves.length, undo: (p, env) => run('undo', p, env), redo: (p, env) => run('redo', p, env) };
}

/** One item that a paste (or 新規作成) created. */
type MadeItem = {
  path: string;
  /** What it looked like right after it was created. Without it, later changes cannot be noticed */
  snapshot?: TreeSnapshot;
  /** Optional content check when timestamps are missing or coarse. */
  verify?(path: string, snapshot: TreeSnapshot): Promise<TreeState>;
  /** Creates it again without overwriting. Returns what it looks like now, when it will be needed */
  again(): Promise<TreeSnapshot | undefined>;
};

/**
 * Undo removes the created items: to the trash, or for good after asking when the place has no trash.
 * Items that changed after they were created are never deleted for good; they are kept and reported.
 */
function madeEntry(o: { label: string; place: PlaceRef; where: (dir: string) => string; items: readonly MadeItem[]; onChange: (path: string) => void }): HistoryEntry {
  // there: at the destination / away: removed by undo / kept: changed after the paste, no longer ours to delete
  type State = MadeItem & { at: 'there' | 'away' | 'kept'; trashId: string };
  const state: State[] = o.items.map((i) => ({ ...i, at: 'there', trashId: '' }));
  const { api } = o.place;

  const gone = (i: State, trashId = ''): void => {
    i.at = 'away';
    i.trashId = trashId;
    o.onChange(i.path);
  };

  /** Moves items to the trash. Refusal is never permission to permanently delete. */
  async function trashAll(items: readonly State[], failed: string[], step: (n: number) => void, env?: HistoryEnv): Promise<void> {
    const list = [...items].reverse();
    if (list.length > 1 && api.trashMany) {
      try {
        const entries = await api.trashMany(list.map((i) => i.path));
        list.forEach((i, n) => gone(i, entries[n]?.id ?? ''));
        step(list.length);
        return;
      } catch (e) {
        // A batch may stop halfway. Handle what is still there one by one.
        const rest: State[] = [];
        for (const i of list) {
          if (await findEntry(api, i.path)) rest.push(i);
          else gone(i);
        }
        step(list.length - rest.length);
        if (rest.length === list.length || errorCodeOf(e) === 'no_trash') {
          failed.push(messageOf(e, env));
          return;
        }
        for (const i of rest) await trashOne(i, failed, step, env);
        return;
      }
    }
    for (const i of list) await trashOne(i, failed, step, env);
  }

  async function trashOne(i: State, failed: string[], step: (n: number) => void, env?: HistoryEnv): Promise<void> {
    try {
      const status = await check(i);
      if (status === 'changed') throw new Error('変更されたため削除しませんでした');
      if (status === 'gone') gone(i);
      else gone(i, (await api.trash(i.path)).id);
    } catch (e) {
      const code = errorCodeOf(e);
      if (code === 'not_found') gone(i);
      else failed.push(messageOf(e, env));
    }
    step(1);
  }

  const check = async (i: State): Promise<TreeState | 'gone'> => {
    if (!i.snapshot) return 'changed';
    const now = await readTree(api, i.path, i.snapshot);
    if (!now) return 'gone';
    const state = compareTree(i.snapshot, now);
    if (state === 'unknown' && i.verify) return i.verify(i.path, i.snapshot);
    return state;
  };

  /** Asks, then deletes for good. Every item is checked before asking and once more right before it is deleted. */
  async function deleteAll(items: readonly State[], failed: string[], step: (n: number) => void, env: HistoryEnv | undefined, progressed: () => boolean): Promise<State[]> {
    const checked = await Promise.all(items.map(async (i) => ({ i, is: await check(i) })));
    const doomed = checked.filter((c) => c.is === 'same' || c.is === 'unknown');
    const changed = checked.filter((c) => c.is === 'changed').map((c) => c.i);
    if (doomed.length > 0) {
      if (!env) throw new Error('確認を表示できないため、元に戻せません');
      const where = o.where(parentOf(doomed[0].i.path));
      const unknown = doomed.filter((c) => c.is === 'unknown').length;
      if (!(await env.confirm(undoPasteConfirm(doomed.map((c) => c.i.path), where, changed.map((i) => i.path), unknown)))) throw new HistoryDeclinedError(progressed());
    }
    for (const c of checked) if (c.is === 'gone') gone(c.i);
    step(checked.length - doomed.length);
    const kept = [...changed];
    for (const { i, is } of doomed.reverse()) {
      try {
        const now = await check(i);
        if (now === 'gone') gone(i);
        else if (now === 'changed' || (now === 'unknown' && is !== 'unknown')) kept.push(i);
        else {
          await removeTreeForGood(o.place, i.path, i.snapshot!);
          gone(i);
        }
      } catch (e) {
        o.onChange(i.path);
        failed.push(`「${shownBase(i.path)}」を削除できませんでした: ${messageOf(e, env)}`);
      }
      step(1);
    }
    for (const i of kept) i.at = 'kept';
    return kept;
  }

  return {
    label: o.label,
    total: state.length,
    async undo(onProgress, env) {
      const items = state.filter((i) => i.at === 'there');
      const failed: string[] = [];
      let done = 0;
      const step = (n: number): void => {
        if (n > 0) onProgress?.((done += n), items.length);
      };
      const progressed = (): boolean => items.some((i) => i.at !== 'there');
      const forGood = (i: State): boolean => !canTrash(o.place, i.path);
      // Ask first: when the user declines, nothing has been touched yet.
      const permanent = items.filter(forGood);
      const kept = permanent.length > 0 ? await deleteAll(permanent, failed, step, env, progressed) : [];
      const toTrash: State[] = [];
      for (const i of items.filter((i) => i.at === 'there' && !forGood(i))) {
        const status = await check(i);
        if (status === 'gone') gone(i);
        else if (status === 'changed') {
          kept.push(i);
          i.at = 'kept';
        } else toTrash.push(i);
      }
      if (toTrash.length > 0) await trashAll(toTrash, failed, step, env);
      const text = kept.length > 0 ? `${namesText(kept.map((i) => i.path))}は、貼り付けたあとに変わっているため、削除しませんでした` : '';
      if (failed.length === 0 && kept.length > 0 && !state.some((i) => i.at === 'away')) throw new HistoryBlockedError(text);
      if (text) env?.note(text);
      throwFailed(failed, progressed());
    },
    async redo(onProgress, env) {
      await each(
        state.filter((i) => i.at === 'away'),
        async (i) => {
          let back = false;
          if (i.trashId !== '') {
            try {
              // 入れたコピーを戻せるなら戻す（中身が同じ）。無ければ、もう一度コピーする
              await api.restore(i.trashId);
              back = true;
            } catch (e) {
              if (errorCodeOf(e) !== 'not_found') throw new Error(named(i.path, 'redo', { code: errorCodeOf(e), message: messageOf(e, env) }));
            }
          }
          if (!back) i.snapshot = await i.again();
          i.trashId = '';
          i.at = 'there';
          o.onChange(i.path);
        },
        onProgress,
        env,
      );
    },
  };
}

/** Where the items of a same-place entry live. The default is a place whose trash takes everything. */
export type EntryPlace = { trash?: boolean; where?: (dir: string) => string };

const defaultWhere = (dir: string): string => (dir === '' ? 'いちばん上' : dir);

/** Fails with the item's name when the source is gone or the name at the destination is taken. */
async function checkRedo(from: ExplorerApi, source: string, to: ExplorerApi, dest: string): Promise<void> {
  if (!(await findEntry(from, source))) throw new Error(`「${shownBase(source)}」が元の場所に見つからないため、やり直せません`); // check-typos:ignore (redo)
  if (await findEntry(to, dest)) throw new Error(`「${shownBase(dest)}」は同じ名前があるため、やり直せません`); // check-typos:ignore (redo)
}

/** コピー（from → to）。元に戻すと、できたコピーを取り除く（ゴミ箱が無ければ、確認のうえ完全に削除）。やり直しは、もう一度コピーする */
export function copyEntry(
  api: Pick<Api, 'copy' | 'copyMany' | 'trash' | 'trashMany' | 'restore'> & Partial<ExplorerApi>,
  copies: readonly { from: string; to: string; snapshot?: TreeSnapshot }[],
  onChange: (path: string) => void = () => {},
  at: EntryPlace = {},
): HistoryEntry {
  const place: PlaceRef = { api: api as ExplorerApi, trash: at.trash ?? true };
  return madeEntry({
    label: copies.length === 1 ? `ペースト: ${shownBase(copies[0].from)}` : `ペースト: ${copies.length} 件`,
    place,
    where: at.where ?? defaultWhere,
    onChange,
    items: copies.map((c) => ({
      path: c.to,
      snapshot: c.snapshot,
      again: async () => {
        await checkRedo(place.api, c.from, place.api, c.to);
        try {
          await place.api.copy(c.from, c.to);
        } catch (e) {
          if (errorCodeOf(e) !== 'exists') throw e;
          throw new Error(named(c.to, 'redo', { code: 'exists', message: '' }));
        }
        return (await readTree(place.api, c.to).catch(() => null)) ?? undefined;
      },
    })),
  });
}

export type CrossHistoryContext = {
  from: CrossSource;
  to: CrossSource;
  errorText: (e: unknown) => string;
  read?: (url: string, signal?: AbortSignal) => Promise<Blob>;
  /** Names a destination folder in the confirmation. */
  where?: (dir: string) => string;
};

/**
 * Cross-place copy history entry.
 * Undo removes the copied items at the destination (asking first when it has no trash) without touching the source.
 */
export function crossCopyEntry(ctx: CrossHistoryContext, copies: readonly CrossApplied[]): HistoryEntry {
  return madeEntry({
    label: copies.length === 1 ? `ペースト: ${shownBase(copies[0].to)}` : `ペースト: ${copies.length} 件`,
    place: ctx.to,
    where: ctx.where ?? defaultWhere,
    onChange: (p) => ctx.to.index.invalidate(p),
    items: copies.map((c) => {
      let digests: ReadonlyMap<string, Uint8Array[]> | undefined = c.digests && rekey(c.digests, c.renamed);
      return {
        path: c.to,
        snapshot: c.snapshot,
        verify: async (path, snapshot) => {
          if (!digests || !ctx.to.urls) return 'unknown';
          try {
            for (const [rel, n] of snapshot) {
              if (n.kind !== 'file' || n.link) continue;
              const sent = digests.get(rel);
              if (!sent) return 'unknown';
              const entry = await findEntry(ctx.to.api, rel ? childPath(path, rel) : path);
              if (!entry || entry.symlink || entry.size !== n.size) return 'changed';
              if (!(await verifyDigests(ctx.to.urls.readUrl(entry), n.size, sent, ctx.read))) return 'changed';
            }
            return 'same';
          } catch {
            return 'unknown';
          }
        },
        again: async () => {
          await checkRedo(ctx.from.api, c.item.path, ctx.to.api, c.to);
          let applied: CrossApplied | undefined;
          const name = baseName(c.to);
          const r = await crossTransfer({
            op: 'copy',
            items: [{ ...c.item, name }],
            destDir: parentOf(c.to),
            from: ctx.from,
            to: ctx.to,
            errorText: ctx.errorText,
            read: ctx.read,
            onApplied: (list) => (applied = list[0]),
          });
          if (r.skipped.length > 0) throw new Error(`「${name}」は同じ名前があるため、やり直せません`); // check-typos:ignore (redo)
          if (r.failed.length > 0) throw new Error(leftoverText(r.failed[0].message, r.leftovers));
          digests = applied?.digests && rekey(applied.digests, applied.renamed);
          return applied?.snapshot;
        },
      };
    }),
  });
}

/** 失敗の文に、片付けられなかった途中のコピーがあることを足す */
export function leftoverText(message: string, leftovers: readonly string[] | undefined): string {
  return leftovers && leftovers.length > 0 ? `${message}（途中までのコピー${namesText(leftovers)}が、貼り付け先に残っています）` : message;
}

/**
 * Cross-place move (cut-paste) history entry.
 * Undo returns moved items to their original paths without overwriting existing names.
 * One side always holds complete data: an item is only removed after the other side was read back.
 */
export function crossMoveEntry(ctx: CrossHistoryContext, moves: readonly CrossApplied[]): HistoryEntry {
  type Side = { place: CrossSource; path: string; trashId: string; snapshot?: TreeSnapshot };
  // sides[0]: the original place / sides[1]: the destination. `at` is where the item belongs now.
  // `stale`: the other side still has a copy, because removing it failed.
  const state = moves.map((m) => ({
    kind: m.item.kind,
    sides: [
      { place: ctx.from, path: m.item.path, trashId: m.trashId ?? '', snapshot: m.sourceSnapshot },
      { place: ctx.to, path: m.to, trashId: '', snapshot: m.snapshot },
    ] as [Side, Side],
    at: 1 as 0 | 1,
    stale: false,
    // Relative paths below the item that are named differently on the destination side (original → destination)
    renamed: m.renamed,
  }));
  /** The relative paths of side `from`, as the other side names them */
  const across = (renamed: Renamed | undefined, from: 0 | 1): Renamed | undefined =>
    from === 0 || !renamed ? renamed : new Map([...renamed].map(([original, there]) => [there, original]));
  const words = {
    0: { missing: (n: string) => `「${n}」が移動先に見つからないため、戻せません`, taken: (n: string) => `「${n}」は元の場所に同じ名前があるため、戻せません`, left: (n: string) => `「${n}」は元の場所へ戻しましたが、移動先を取り除けませんでした` },
    1: { missing: (n: string) => `「${n}」が元の場所に見つからないため、やり直せません`, taken: (n: string) => `「${n}」は同じ名前があるため、やり直せません`, left: (n: string) => `「${n}」はやり直しましたが、元の場所を取り除けませんでした` }, // check-typos:ignore (redo)
  } as const;

  /** Removes the copy on the side the item just left. Never removes a copy that changed meanwhile. */
  const removeStale = async (m: (typeof state)[number], env?: HistoryEnv): Promise<void> => {
    const oldAt = m.at === 0 ? 1 : 0;
    const old = m.sides[oldAt];
    const names = across(m.renamed, oldAt);
    const text = words[m.at].left(shownBase(m.sides[m.at].path));
    const plannedTrash = canTrash(old.place, old.path);
    try {
      const now = await readTree(old.place.api, old.path, old.snapshot);
      if (now && (!old.snapshot || compareTree(old.snapshot, now) === 'changed')) env?.note(`${text}（移したあとに変わっているため）`);
      else if (now) {
        const keep = m.sides[m.at];
        const unchanged = async (side: Side): Promise<TreeState | null> => {
          const tree = await readTree(side.place.api, side.path, side.snapshot);
          return tree && side.snapshot ? compareTree(side.snapshot, tree) : null;
        };
        const keepState = await unchanged(keep);
        const there = rekey(now, names);
        if (!keep.snapshot || !holdsTree(keep.snapshot, there) || !holdsTree(there, keep.snapshot) || keepState === null || keepState === 'changed') throw new Error('残す側を確認できません');
        await verifyPair(old.place, old.path, keep.place, keep.path, now, ctx.read, undefined, names);
        const oldAfter = await unchanged(old);
        const keepAfter = await unchanged(keep);
        if (oldAfter === null || oldAfter === 'changed' || keepAfter === null || keepAfter === 'changed') throw new Error('確認中に内容が変わりました');
        if (oldAfter === 'unknown' || keepAfter === 'unknown') {
          await verifyPair(old.place, old.path, keep.place, keep.path, now, ctx.read, undefined, names);
          const oldAgain = await unchanged(old);
          const keepAgain = await unchanged(keep);
          if (oldAgain === null || oldAgain === 'changed' || keepAgain === null || keepAgain === 'changed') throw new Error('確認中に内容が変わりました');
        }
        old.trashId = await takeAwayTree(old.place, old.path, now, plannedTrash);
      }
    } catch (e) {
      throw new Error(`${text}: ${ctx.errorText(e)}`);
    }
    m.stale = false;
    old.place.index.invalidate(old.path);
  };

  const shift = async (m: (typeof state)[number], to: 0 | 1, env?: HistoryEnv): Promise<void> => {
    const [src, dst] = to === 0 ? [m.sides[1], m.sides[0]] : [m.sides[0], m.sides[1]];
    const [srcName, dstName] = [baseName(src.path), baseName(dst.path)];
    if (m.stale && dst.snapshot) {
      // The item never left that side. When it is still whole, removing the other copy is all there is to do.
      const still = await readTree(dst.place.api, dst.path, dst.snapshot);
      if (still && holdsTree(still, dst.snapshot)) {
        m.at = to;
        await removeStale(m, env);
        return;
      }
    }
    const now = await readTree(src.place.api, src.path, src.snapshot);
    if (!now) throw new Error(words[to].missing(shownName(srcName)));
    // The trash still has the item as it was. Use it only when the other side is certainly the same, otherwise edits would be lost.
    if (dst.trashId !== '' && src.snapshot && compareTree(src.snapshot, now) === 'same') {
      let restored = false;
      try {
        const entry = await dst.place.api.restore(dst.trashId);
        if (entry.path !== dst.path) throw new Error(`「${shownName(dstName)}」の復元先が違うため、両方を残しました`);
        restored = true;
      } catch (e) {
        if (errorCodeOf(e) === 'exists') throw new Error(words[to].taken(shownName(dstName)));
        if (errorCodeOf(e) !== 'not_found') throw e;
      }
      if (restored) {
        dst.trashId = '';
        dst.place.index.invalidate(dst.path);
        m.at = to;
        m.stale = true;
        await removeStale(m, env);
        return;
      }
    }
    let applied: CrossApplied | undefined;
    const r = await crossTransfer({
      op: 'move',
      items: [{ path: src.path, kind: m.kind, name: dstName }],
      destDir: parentOf(dst.path),
      from: src.place,
      to: dst.place,
      errorText: ctx.errorText,
      read: ctx.read,
      renamed: across(m.renamed, to === 0 ? 1 : 0),
      onApplied: (list) => (applied = list[0]),
    });
    if (r.skipped.length > 0) throw new Error(words[to].taken(shownName(dstName)));
    const arrived = applied ?? r.copied?.[0];
    if (!arrived) throw new Error(leftoverText(r.failed[0]?.message ?? words[to].missing(shownName(srcName)), r.leftovers));
    dst.trashId = '';
    dst.snapshot = arrived.snapshot;
    src.snapshot = arrived.sourceSnapshot;
    m.renamed = across(arrived.renamed, to === 0 ? 1 : 0);
    src.trashId = arrived.trashId ?? '';
    m.at = to;
    if (!applied) {
      m.stale = true;
      throw new Error(`${words[to].left(shownName(dstName))}: ${r.failed[0].message}`);
    }
  };

  const run = (to: 0 | 1, list: typeof state, onProgress?: HistoryProgress, env?: HistoryEnv): Promise<void> =>
    each(list, async (m) => (m.at === to ? removeStale(m, env) : shift(m, to, env)), onProgress, env);
  return {
    label: moves.length === 1 ? `移動: ${shownBase(moves[0].item.path)}` : `移動: ${moves.length} 件`,
    total: moves.length,
    undo: (onProgress, env) => run(0, state.filter((m) => m.at === 1 || m.stale).reverse(), onProgress, env),
    redo: (onProgress, env) => run(1, state.filter((m) => m.at === 0 || m.stale), onProgress, env),
  };
}

/**
 * One paste that ended in several kinds of results. The parts are undone and redone together.
 * `note` tells what stays (for example, overwritten files).
 */
export function groupEntry(label: string, parts: readonly HistoryEntry[], note?: string): HistoryEntry {
  if (parts.length === 1 && note === undefined) return parts[0];
  let state = parts.map((part) => ({ part, applied: true }));
  const run = async (way: 'undo' | 'redo', onProgress?: HistoryProgress, env?: HistoryEnv): Promise<void> => {
    const list = state.filter((s) => s.applied === (way === 'undo'));
    if (way === 'undo') list.reverse();
    const total = list.reduce((n, s) => n + (s.part.total ?? 1), 0);
    let before = 0;
    let moved = false;
    for (const s of list) {
      try {
        await s.part[way]((done) => onProgress?.(before + done, total), env);
        s.applied = way === 'redo';
        moved = true;
      } catch (e) {
        if (e instanceof HistoryBlockedError) {
          state = state.filter((x) => x !== s);
          if (state.length === 0) throw e;
          env?.note(e.message);
        } else if (e instanceof HistoryDeclinedError) throw new HistoryDeclinedError(moved || e.progressed);
        else throw new HistoryStepError(messageOf(e, env), moved || (e instanceof HistoryStepError && e.progressed));
      }
      before += s.part.total ?? 1;
    }
    if (way === 'undo' && note !== undefined) env?.note(note);
  };
  return { label, total: parts.reduce((n, p) => n + (p.total ?? 1), 0), undo: (p, env) => run('undo', p, env), redo: (p, env) => run('redo', p, env) };
}

/**
 * ゴミ箱へ移した項目（path と、入ったときの id）。元に戻すと、元の場所へ戻す。やり直しは、もう一度ゴミ箱へ（id は新しくなる）
 */
export function trashEntry(api: Pick<Api, 'trash' | 'trashMany' | 'restore' | 'restoreMany'>, items: { path: string; id: string }[], onChange: (path: string) => void = () => {}): HistoryEntry {
  const state = items.map((i) => ({ ...i, trashed: true }));
  return {
    label: state.length === 1 ? `ゴミ箱へ移動: ${shownBase(state[0].path)}` : `ゴミ箱へ移動: ${state.length} 件`,
    total: state.length,
    undo: async (onProgress, env) => {
      const list = state.filter((i) => i.trashed).reverse();
      if (list.length > 1 && api.restoreMany) {
        const res = await api.restoreMany(list.map((i) => i.id));
        const failed: string[] = [];
        for (let idx = 0; idx < list.length; idx++) {
          if (res[idx]?.error) failed.push(res[idx].error!);
          else {
            list[idx].trashed = false;
            onChange(res[idx]?.path ?? list[idx].path);
          }
        }
        onProgress?.(list.length, list.length);
        throwFailed(failed, failed.length < list.length);
        return;
      }
      await each(
        list,
        async (i) => {
          await api.restore(i.id);
          i.trashed = false;
          onChange(i.path);
        },
        onProgress,
        env,
      );
    },
    redo: async (onProgress, env) => {
      const list = state.filter((i) => !i.trashed);
      if (list.length > 1 && api.trashMany) {
        const entries: TrashEntry[] = await api.trashMany(list.map((i) => i.path));
        for (let idx = 0; idx < list.length; idx++) {
          if (entries[idx]) list[idx].id = entries[idx].id;
          list[idx].trashed = true;
          onChange(list[idx].path);
        }
        onProgress?.(list.length, list.length);
        return;
      }
      await each(
        list,
        async (i) => {
          i.id = (await api.trash(i.path)).id;
          i.trashed = true;
          onChange(i.path);
        },
        onProgress,
        env,
      );
    },
  };
}

/** 新しいファイル・フォルダ。元に戻すと取り除く（ゴミ箱が無ければ、確認のうえ完全に削除。中身を書いたあとなら、削除しない） */
export function createEntry(
  api: Pick<Api, 'trash' | 'restore'> & Partial<ExplorerApi>,
  path: string,
  kind: 'file' | 'dir',
  onChange: (path: string) => void = () => {},
  at: EntryPlace & { snapshot?: TreeSnapshot; /** False when an empty file is not the same thing (a shortcut) */ again?: boolean } = {},
): HistoryEntry {
  const place: PlaceRef = { api: api as ExplorerApi, trash: at.trash ?? true };
  const entry = madeEntry({
    label: `新しい${kind === 'dir' ? 'フォルダ' : 'ファイル'}: ${shownBase(path)}`,
    place,
    where: at.where ?? defaultWhere,
    onChange,
    items: [
      {
        path,
        snapshot: at.snapshot,
        again: async () => {
          if (canTrash(place, path) || at.again === false) throw new Error('やり直せません'); // check-typos:ignore (redo)
          if (await findEntry(place.api, path)) throw new Error(`「${shownBase(path)}」は同じ名前があるため、やり直せません`); // check-typos:ignore (redo)
          if (kind === 'dir') await place.api.mkdir(path);
          else await place.api.write(path, '');
          return (await readTree(place.api, path).catch(() => null)) ?? undefined;
        },
      },
    ],
  });
  let undone = false;
  return {
    ...entry,
    async undo(onProgress, env) {
      await entry.undo(onProgress, env);
      undone = true;
    },
    async redo(onProgress, env) {
      if (!undone) throw new Error('やり直せません'); // check-typos:ignore (redo)
      await entry.redo(onProgress, env);
      undone = false;
    },
  };
}
