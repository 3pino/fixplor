import { crossTransfer, type CrossApplied, type CrossSource } from './crossPlace';
import { baseName, parentOf } from './path';
import type { Entry, ExplorerApi, TrashEntry } from './types';

// 元に戻す・やり直す（Ctrl+Z・Ctrl+Y）の履歴。画面に依らない。アプリ全体で 1 つ（タブ・置き場所をまたぐ）。
// 対象: 名前の変更・移動・ペースト（コピーしたものの貼り付け）・ゴミ箱へ移す・新しいファイル（フォルダ）。上書きを伴うもの・完全な削除・取り込み（アップロード）は、元に戻せないので積まない。
// 1 つの項目は、操作した置き場所（api）を持つので、別の置き場所を見ていても、同じ置き場所へ戻す。

export type HistoryProgress = (done: number, total: number) => void;

export type HistoryEntry = {
  label: string;
  total?: number;
  undo(onProgress?: HistoryProgress): Promise<void>;
  redo(onProgress?: HistoryProgress): Promise<void>;
};

const LIMIT = 100;

export class ExplorerHistory {
  #undo: HistoryEntry[] = [];
  #redo: HistoryEntry[] = [];
  #busy = false;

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

  /** 操作を積む（やり直しの履歴は捨てる） */
  push(e: HistoryEntry): void {
    this.#undo.push(e);
    if (this.#undo.length > LIMIT) this.#undo.shift();
    this.#redo = [];
  }

  clear(): void {
    this.#undo = [];
    this.#redo = [];
  }

  /**
   * 元に戻す。戻した操作の名前を返す（履歴が無ければ null）。失敗したら、その操作は履歴に残したまま、reject する。
   * 実行中に呼ばれたときは何もしない（null）
   */
  async undo(onProgress?: HistoryProgress): Promise<string | null> {
    return this.#run(this.#undo, this.#redo, 'undo', onProgress);
  }
  async redo(onProgress?: HistoryProgress): Promise<string | null> {
    return this.#run(this.#redo, this.#undo, 'redo', onProgress);
  }

  async #run(from: HistoryEntry[], to: HistoryEntry[], way: 'undo' | 'redo', onProgress?: HistoryProgress): Promise<string | null> {
    if (this.#busy) return null;
    const e = from.at(-1);
    if (!e) return null;
    this.#busy = true;
    try {
      await e[way](onProgress);
      from.pop();
      to.push(e);
      return e.label;
    } finally {
      this.#busy = false;
    }
  }
}

export const explorerHistory = new ExplorerHistory();

// ---- 操作ごとの履歴の作り方 ----

/** 複数の項目を、順に（元に戻すときは逆順に）扱う。1 件でも失敗したら、その文を持って reject する（成功した分は戻っている） */
async function each<T>(items: readonly T[], run: (item: T) => Promise<void>, reverse: boolean, onProgress?: HistoryProgress): Promise<void> {
  const list = reverse ? [...items].reverse() : [...items];
  const failed: string[] = [];
  let done = 0;
  for (const item of list) {
    try {
      await run(item);
    } catch (e) {
      failed.push(e instanceof Error ? e.message : String(e));
    }
    onProgress?.(++done, list.length);
  }
  if (failed.length > 0) throw new Error(failed.length === 1 ? failed[0] : `${failed.length} 件で失敗しました（${failed[0]}）`);
}

type Api = Pick<ExplorerApi, 'move' | 'moveMany' | 'copy' | 'copyMany' | 'trash' | 'trashMany' | 'restore' | 'restoreMany'>;

const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

export function moveEntry(api: Pick<Api, 'move' | 'moveMany'>, moves: readonly { from: string; to: string }[], onChange: (path: string) => void = () => {}): HistoryEntry {
  const parent = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));
  const label = moves.length === 1 ? `${parent(moves[0].from) === parent(moves[0].to) ? '名前の変更' : '移動'}: ${nameOf(moves[0].from)}` : `移動: ${moves.length} 件`;
  const runBatch = async (pairs: readonly { from: string; to: string }[], onProgress?: HistoryProgress) => {
    if (pairs.length > 1 && api.moveMany) {
      const res = await api.moveMany(pairs);
      const failed: string[] = [];
      for (let i = 0; i < pairs.length; i++) {
        if (res[i]?.error) failed.push(res[i].error!);
        else {
          onChange(pairs[i].from);
          onChange(pairs[i].to);
        }
      }
      onProgress?.(pairs.length, pairs.length);
      if (failed.length > 0) throw new Error(failed.length === 1 ? failed[0] : `${failed.length} 件で失敗しました（${failed[0]}）`);
      return;
    }
    await each(
      pairs,
      async (p) => {
        await api.move(p.from, p.to);
        onChange(p.from);
        onChange(p.to);
      },
      false,
      onProgress,
    );
  };
  return {
    label,
    total: moves.length,
    undo: (onProgress) => runBatch([...moves].reverse().map((m) => ({ from: m.to, to: m.from })), onProgress),
    redo: (onProgress) => runBatch(moves, onProgress),
  };
}

async function trashTargets(
  api: Pick<Api, 'trash' | 'trashMany'>,
  paths: readonly string[],
  trashed: Map<string, TrashEntry>,
  onChange: (path: string) => void,
  onProgress?: HistoryProgress,
): Promise<void> {
  if (paths.length > 1 && api.trashMany) {
    const rev = [...paths].reverse();
    const entries = await api.trashMany(rev);
    for (let i = 0; i < rev.length; i++) {
      if (entries[i]) trashed.set(rev[i], entries[i]);
      onChange(rev[i]);
    }
    onProgress?.(rev.length, rev.length);
    return;
  }
  await each(
    paths,
    async (path) => {
      trashed.set(path, await api.trash(path));
      onChange(path);
    },
    true,
    onProgress,
  );
}

/** コピー（from → to）。元に戻すと、できたコピーをゴミ箱へ入れる（やり直しは、もう一度コピーする） */
export function copyEntry(api: Pick<Api, 'copy' | 'copyMany' | 'trash' | 'trashMany' | 'restore'>, copies: readonly { from: string; to: string }[], onChange: (path: string) => void = () => {}): HistoryEntry {
  const trashed = new Map<string, TrashEntry>();
  return {
    label: copies.length === 1 ? `ペースト: ${nameOf(copies[0].from)}` : `ペースト: ${copies.length} 件`,
    total: copies.length,
    undo: (onProgress) => trashTargets(api, copies.map((c) => c.to), trashed, onChange, onProgress),
    redo: (onProgress) =>
      each(
        copies,
        async (c) => {
          const t = trashed.get(c.to);
          // 入れたコピーを戻せるなら戻す（中身が同じ）。無ければ、もう一度コピーする
          if (t && t.id !== '') await api.restore(t.id);
          else await api.copy(c.from, c.to);
          trashed.delete(c.to);
          onChange(c.to);
        },
        false,
        onProgress,
      ),
  };
}

export type CrossHistoryContext = {
  from: CrossSource;
  to: CrossSource;
  errorText: (e: unknown) => string;
  read?: (url: string, signal?: AbortSignal) => Promise<Blob>;
};

const errorCodeOf = (e: unknown): unknown =>
  e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;

const listAllEntries = (api: ExplorerApi, dir: string): Promise<Entry[]> =>
  (api.listAll ?? api.list).call(api, dir);

async function removeCrossItem(source: CrossSource, path: string): Promise<string> {
  if (source.trash && (source.api.trashable?.(path) ?? true)) {
    const trashed = await source.api.trash(path);
    return trashed?.id ?? '';
  }
  if (source.api.remove) {
    await source.api.remove(path);
    return '';
  }
  throw new Error('項目を取り除けませんでした');
}

/**
 * Cross-place copy history entry (only pushed when the destination supports restorable trash).
 * Undo trashes the copied items at the destination without touching the source.
 */
export function crossCopyEntry(ctx: CrossHistoryContext, copies: readonly CrossApplied[]): HistoryEntry {
  const trashed = new Map<string, TrashEntry>();
  const invalidateTo = (p: string): void => ctx.to.index.invalidate(p);
  return {
    label: copies.length === 1 ? `ペースト: ${baseName(copies[0].to)}` : `ペースト: ${copies.length} 件`,
    total: copies.length,
    undo: (onProgress) => trashTargets(ctx.to.api, copies.map((c) => c.to), trashed, invalidateTo, onProgress),
    redo: (onProgress) =>
      each(
        copies,
        async (c) => {
          const t = trashed.get(c.to);
          if (t && t.id !== '') {
            await ctx.to.api.restore(t.id);
          } else {
            const name = baseName(c.to);
            const r = await crossTransfer({
              op: 'copy',
              items: [{ ...c.item, name }],
              destDir: parentOf(c.to),
              from: ctx.from,
              to: ctx.to,
              errorText: ctx.errorText,
              read: ctx.read,
            });
            if (r.skipped.length > 0) throw new Error(`「${name}」は同じ名前があるため、やり直せません`);
            if (r.failed.length > 0) throw new Error(r.failed[0].message);
          }
          trashed.delete(c.to);
          invalidateTo(c.to);
        },
        false,
        onProgress,
      ),
  };
}

/**
 * Cross-place move (cut-paste) history entry.
 * Undo returns moved items to their original paths without overwriting existing names.
 */
export function crossMoveEntry(ctx: CrossHistoryContext, moves: readonly CrossApplied[]): HistoryEntry {
  const state = moves.map((m) => ({
    item: m.item,
    to: m.to,
    fromTrashId: m.trashId ?? '',
    toTrashId: '',
    atDest: true,
  }));
  const moveBack = async (m: (typeof state)[number]): Promise<void> => {
    if (!m.atDest) return;
    const origDir = parentOf(m.item.path);
    const origName = baseName(m.item.path);
    const destDir = parentOf(m.to);
    const destName = baseName(m.to);
    if (ctx.from.trash && m.fromTrashId !== '' && (ctx.from.api.trashable?.(m.item.path) ?? true)) {
      const destEntries = await listAllEntries(ctx.to.api, destDir);
      if (!destEntries.some((e) => e.path === m.to)) {
        throw new Error(`「${destName}」が移動先に見つからないため、戻せません`);
      }
      let restored = false;
      try {
        await ctx.from.api.restore(m.fromTrashId);
        restored = true;
      } catch (e) {
        if (errorCodeOf(e) !== 'not_found') throw e;
      }
      if (restored) {
        m.fromTrashId = '';
        ctx.from.index.invalidate(m.item.path);
        try {
          m.toTrashId = await removeCrossItem(ctx.to, m.to);
        } catch (e) {
          throw new Error(`「${origName}」は元の場所へ戻しましたが、移動先を取り除けませんでした: ${ctx.errorText(e)}`);
        }
        ctx.to.index.invalidate(m.to);
        m.atDest = false;
        return;
      }
    }
    let backApplied: CrossApplied[] = [];
    const r = await crossTransfer({
      op: 'move',
      items: [{ path: m.to, kind: m.item.kind, name: origName }],
      destDir: origDir,
      from: ctx.to,
      to: ctx.from,
      errorText: ctx.errorText,
      read: ctx.read,
      onApplied: (list) => {
        backApplied = list;
      },
    });
    if (r.skipped.length > 0) throw new Error(`「${origName}」は元の場所に同じ名前があるため、戻せません`);
    if (r.failed.length > 0) throw new Error(r.failed[0].message);
    m.fromTrashId = '';
    m.toTrashId = backApplied[0]?.trashId ?? '';
    m.atDest = false;
  };
  const moveForward = async (m: (typeof state)[number]): Promise<void> => {
    if (m.atDest) return;
    const origDir = parentOf(m.item.path);
    const origName = baseName(m.item.path);
    const destDir = parentOf(m.to);
    const destName = baseName(m.to);
    if (ctx.to.trash && m.toTrashId !== '' && (ctx.to.api.trashable?.(m.to) ?? true)) {
      const origEntries = await listAllEntries(ctx.from.api, origDir);
      if (!origEntries.some((e) => e.path === m.item.path)) {
        throw new Error(`「${origName}」が元の場所に見つからないため、やり直せません`);
      }
      let restored = false;
      try {
        await ctx.to.api.restore(m.toTrashId);
        restored = true;
      } catch (e) {
        if (errorCodeOf(e) !== 'not_found') throw e;
      }
      if (restored) {
        m.toTrashId = '';
        ctx.to.index.invalidate(m.to);
        try {
          m.fromTrashId = await removeCrossItem(ctx.from, m.item.path);
        } catch (e) {
          throw new Error(`「${destName}」はやり直しましたが、元の場所を取り除けませんでした: ${ctx.errorText(e)}`);
        }
        ctx.from.index.invalidate(m.item.path);
        m.atDest = true;
        return;
      }
    }
    let fwdApplied: CrossApplied[] = [];
    const r = await crossTransfer({
      op: 'move',
      items: [{ ...m.item, name: destName }],
      destDir,
      from: ctx.from,
      to: ctx.to,
      errorText: ctx.errorText,
      read: ctx.read,
      onApplied: (list) => {
        fwdApplied = list;
      },
    });
    if (r.skipped.length > 0) throw new Error(`「${destName}」は同じ名前があるため、やり直せません`);
    if (r.failed.length > 0) throw new Error(r.failed[0].message);
    m.toTrashId = '';
    m.fromTrashId = fwdApplied[0]?.trashId ?? '';
    m.atDest = true;
  };
  return {
    label: moves.length === 1 ? `移動: ${baseName(moves[0].item.path)}` : `移動: ${moves.length} 件`,
    total: moves.length,
    undo: (onProgress) => each(state, moveBack, true, onProgress),
    redo: (onProgress) => each(state, moveForward, false, onProgress),
  };
}

/**
 * ゴミ箱へ移した項目（path と、入ったときの id）。元に戻すと、元の場所へ戻す。やり直しは、もう一度ゴミ箱へ（id は新しくなる）
 */
export function trashEntry(api: Pick<Api, 'trash' | 'trashMany' | 'restore' | 'restoreMany'>, items: { path: string; id: string }[], onChange: (path: string) => void = () => {}): HistoryEntry {
  const state = items.map((i) => ({ ...i }));
  return {
    label: state.length === 1 ? `ゴミ箱へ移動: ${nameOf(state[0].path)}` : `ゴミ箱へ移動: ${state.length} 件`,
    total: state.length,
    undo: async (onProgress) => {
      if (state.length > 1 && api.restoreMany) {
        const rev = [...state].reverse();
        const res = await api.restoreMany(rev.map((i) => i.id));
        const failed: string[] = [];
        for (let idx = 0; idx < rev.length; idx++) {
          if (res[idx]?.error) failed.push(res[idx].error!);
          else onChange(res[idx]?.path ?? rev[idx].path);
        }
        onProgress?.(rev.length, rev.length);
        if (failed.length > 0) throw new Error(failed.length === 1 ? failed[0] : `${failed.length} 件で失敗しました（${failed[0]}）`);
        return;
      }
      await each(
        state,
        async (i) => {
          await api.restore(i.id);
          onChange(i.path);
        },
        true,
        onProgress,
      );
    },
    redo: async (onProgress) => {
      if (state.length > 1 && api.trashMany) {
        const entries = await api.trashMany(state.map((i) => i.path));
        for (let idx = 0; idx < state.length; idx++) {
          if (entries[idx]) state[idx].id = entries[idx].id;
          onChange(state[idx].path);
        }
        onProgress?.(state.length, state.length);
        return;
      }
      await each(
        state,
        async (i) => {
          i.id = (await api.trash(i.path)).id;
          onChange(i.path);
        },
        false,
        onProgress,
      );
    },
  };
}

export function createEntry(api: Pick<Api, 'trash' | 'restore'>, path: string, kind: 'file' | 'dir', onChange: (path: string) => void = () => {}): HistoryEntry {
  let id: string | null = null;
  return {
    label: `新しい${kind === 'dir' ? 'フォルダ' : 'ファイル'}: ${nameOf(path)}`,
    total: 1,
    async undo(onProgress) {
      id = (await api.trash(path)).id;
      onChange(path);
      onProgress?.(1, 1);
    },
    async redo(onProgress) {
      if (id === null) throw new Error('やり直せません');
      await api.restore(id);
      id = null;
      onChange(path);
      onProgress?.(1, 1);
    },
  };
}
