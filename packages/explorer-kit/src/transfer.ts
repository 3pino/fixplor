// ここの判定は先回りで、最後の判定は置き場所がする

import type { ByteProgress, Entry, ExplorerApi, Rules } from './types';
import { ByteTally, countSizes, type BytesTold } from './bytes';
import { shownName } from './names';
import { baseName, childPath, parentOf } from './path';
import { exactNameEntry, inSpecialDir, overwriteConfirm, ruleTexts, SAME_FILE_REASON, sameNameEntry } from './ops';
import { errorCodeOf, isAbortError } from './placeOps';

export type TransferOp = 'move' | 'copy';

/**
 * 移動・コピーする項目（パスと種類。バッファにも入る）。
 * name: 先の名前（省略はパスの末尾）。ゴミ箱の直下の項目は元の名前（別名のままコピーしない）。
 * trash: ゴミ箱の仮想フォルダの中での場所（省略は、ふつうの項目）。
 *   root = `.trash/` そのもの（動かせない・コピーもできない）/ inside = 中身（コピーだけ）/
 *   item = 直下の項目（コピーは元の名前で。移動は元の場所へ戻すときだけ。restoreTo は元のパス）
 */
export type TransferItem = {
  path: string;
  kind: 'file' | 'dir';
  name?: string;
  trash?: { where: 'root' } | { where: 'inside' } | { where: 'item'; restoreTo: string };
};

export type Check = { ok: true } | { ok: false; message: string };

const ok: Check = { ok: true };
const fail = (message: string): Check => ({ ok: false, message });

export function checkTransfer(rules: Rules, op: TransferOp, item: TransferItem, destDir: string): Check {
  const texts = ruleTexts(rules);
  if (rules.specialDir !== null && item.path === rules.specialDir) return fail(texts.reserved);
  const trash = item.trash;
  if (trash?.where === 'root') return fail('ゴミ箱のフォルダは動かせません');
  if (trash?.where === 'inside' && op === 'move') return fail('ゴミ箱の項目は移動できません');
  if (trash?.where === 'item' && op === 'move') {
    // 移動は、元の場所へ戻すことだけ（元のパスぴったり）。他の先へは移せない
    const back = parentOf(trash.restoreTo);
    const where = rules.pathText?.(back) ?? (back === '' ? `${texts.root}の直下` : back);
    return destDir === back ? ok : fail(`ゴミ箱の項目は ${where} にのみ戻せます`);
  }
  if (item.kind === 'dir' && (destDir === item.path || destDir.startsWith(item.path + '/'))) {
    return op === 'move' ? fail('フォルダを自分の中へは移せません') : fail('フォルダを自分の中へはコピーできません');
  }
  if (op === 'move' && !trash) {
    if (inSpecialDir(rules, item.path) !== inSpecialDir(rules, destDir)) return fail(texts.crossMove);
  }
  return ok;
}

export type Planned = {
  item: TransferItem;
  name: string;
  /** 先のパス（上書きのときは、既存の項目の名前に合わせる） */
  to: string;
  /** create: 作る / overwrite: 上書き（確認する） / skip: 何もしない（同じ場所） / blocked: 止める（message） */
  kind: 'create' | 'overwrite' | 'skip' | 'blocked';
  message?: string;
};

export function copyName(name: string, kind: 'file' | 'dir', exists: (name: string) => boolean): string {
  const dot = name.lastIndexOf('.');
  const split = kind === 'file' && dot > 0;
  const stem = split ? name.slice(0, dot) : name;
  const ext = split ? name.slice(dot) : '';
  for (let n = 1; ; n++) {
    const candidate = `${stem} copy${n === 1 ? '' : ` ${n}`}${ext}`;
    if (!exists(candidate)) return candidate;
  }
}

/**
 * 貼り付け・移動の前に、項目ごとの扱いを決める。
 * destEntries は移動先の一覧（読み終えていなければ null。その場合は止める: 同名を黙って上書きしないため）
 */
export function planTransfer(
  rules: Rules,
  op: TransferOp,
  items: readonly TransferItem[],
  destDir: string,
  destEntries: ReadonlyMap<string, Entry> | null,
): Planned[] {
  return items.map((item): Planned => {
    let name = item.name ?? baseName(item.path);
    let to = childPath(destDir, name);
    const blocked = (message: string): Planned => ({ item, name, to, kind: 'blocked', message });
    // フォルダを自分の中へ移す・コピーする（落とす先を間違えたとき。ゴミ箱の項目を除く）は、何もしない（エラーにしない）
    if (!item.trash && item.kind === 'dir' && (destDir === item.path || destDir.startsWith(item.path + '/'))) return { item, name, to, kind: 'skip' };
    const c = checkTransfer(rules, op, item, destDir);
    if (!c.ok) return blocked(c.message);
    if (to === item.path) {
      if (op !== 'copy') return { item, name, to, kind: 'skip', message: '同じ場所です' };
      // 同じフォルダへのコピーは、名前の末尾に ` copy` を付けた別の項目にする（あれば ` copy 2`…）
      if (!destEntries) return blocked('読み込み中です');
      const entries = destEntries;
      name = copyName(name, item.kind, (n) => sameNameEntry(rules, entries, destDir, n) !== undefined);
      to = childPath(destDir, name);
    }
    const bad = rules.nameError(destDir, name);
    if (bad) return blocked(bad);
    if (!destEntries) return blocked('読み込み中です');
    // Putting an item back from the trash keeps its own name: only an item of exactly that name is in the way
    const same = (op === 'move' && item.trash?.where === 'item' ? exactNameEntry : sameNameEntry)(rules, destEntries, destDir, name);
    if (!same) return { item, name, to, kind: 'create' };
    // ゴミ箱から元へ戻すときは、上書きしない（同じ名前があれば戻せない。置き場所の制約）
    if (op === 'move' && item.trash?.where === 'item') return blocked(`元の場所に同じ名前があります: ${name}`);
    if (same.kind === 'dir') return blocked('同じ名前のフォルダがあります');
    if (inSpecialDir(rules, destDir)) return blocked(SAME_FILE_REASON);
    // 上書きの先は既存の項目の名前
    return { item, name, to: childPath(destDir, same.name), kind: 'overwrite' };
  });
}

/**
 * 実行の結果。done: できた / failed: 止めた or 失敗 / skipped: 同じ場所で何もしなかった /
 * declined: 上書きの確認で取り消した（送っていない。切り取りのバッファには残す）
 */
export type TransferResult = {
  done: TransferItem[];
  /** 行った操作（元に戻すため）。上書きしたものは、元に戻せないので overwrote を真にする */
  applied: { op: TransferOp; from: string; to: string; overwrote: boolean }[];
  /** `to` is set when the place was asked to do it (then something may be left there). `code` is the error code, when known */
  failed: { item: TransferItem; message: string; to?: string; code?: string; overwrote?: boolean }[];
  skipped: TransferItem[];
  declined: TransferItem[];
  /** Cancelled by `signal`. Items that are in none of the lists were not touched */
  aborted?: boolean;
};

export type TransferInput = {
  op: TransferOp;
  items: readonly TransferItem[];
  destDir: string;
  destEntries: ReadonlyMap<string, Entry> | null;
  rules: Rules;
  errorText: (e: unknown) => string;
  /** false なら、その項目は何もしない */
  confirm: (c: ReturnType<typeof overwriteConfirm>) => Promise<boolean>;
  api: Pick<ExplorerApi, 'move' | 'moveMany' | 'copy' | 'copyMany'>;
  invalidate: (path: string) => void;
  /** 並列実行の上限（省略時は 1。batch API `moveMany`/`copyMany` がある場合はそちらを優先） */
  concurrency?: number;
  onProgress?: (done: number, total: number, name: string) => void;
  /**
   * For a place that tells the bytes it carries (`carriesBytes`). `sizes` counts the items of a copy at the side. A move
   * is not counted: it may be a rename, which a folder held open by the count would block
   */
  bytes?: { tell: BytesTold; sizes: Pick<ExplorerApi, 'size' | 'stat'> };
  /** Cancels: items not started yet are left alone. A running item is stopped when the place supports it, otherwise it finishes */
  signal?: AbortSignal;
};

const TRANSFER_CONCURRENCY = 4;

/** 上書きは 1 件ずつ確認する。失敗しても残りは続ける */
export async function runTransfer(input: TransferInput): Promise<TransferResult> {
  const result: TransferResult = { done: [], applied: [], failed: [], skipped: [], declined: [] };
  const plans = planTransfer(input.rules, input.op, input.items, input.destDir, input.destEntries);
  const total = plans.length;
  let processed = 0;

  const toRun: { plan: Planned; overwrite: boolean }[] = [];
  for (const p of plans) {
    if (p.kind === 'blocked') {
      result.failed.push({ item: p.item, message: p.message ?? '貼り付けられません' });
      input.onProgress?.(++processed, total, p.name);
      continue;
    }
    if (p.kind === 'skip') {
      result.skipped.push(p.item);
      input.onProgress?.(++processed, total, p.name);
      continue;
    }
    if (p.kind === 'overwrite' && !(await input.confirm(overwriteConfirm(p.to)))) {
      result.declined.push(p.item);
      input.onProgress?.(++processed, total, p.name);
      continue;
    }
    toRun.push({ plan: p, overwrite: p.kind === 'overwrite' });
  }

  const changed = new Set<string>();
  const markChanged = (from: string, to: string): void => {
    if (!changed.has(from)) {
      changed.add(from);
      input.invalidate(from);
    }
    if (!changed.has(to)) {
      changed.add(to);
      input.invalidate(to);
    }
  };

  const isAborted = (): boolean => input.signal?.aborted === true;
  const signalArg: [AbortSignal?] = input.signal ? [input.signal] : [];
  if (isAborted()) return { ...result, aborted: true };
  const tally = input.bytes ? new ByteTally(input.bytes.tell) : null;
  const batchFn = input.op === 'move' ? input.api.moveMany : input.api.copyMany;
  if (toRun.length > 1 && batchFn) {
    try {
      const res = await batchFn(
        toRun.map((r) => ({ from: r.plan.item.path, to: r.plan.to, overwrite: r.overwrite })),
        ...signalArg,
      );
      for (let i = 0; i < toRun.length; i++) {
        const { plan: p, overwrite } = toRun[i];
        const r = res[i];
        if (r?.error && r.code === 'aborted') {
          result.aborted = true;
          continue;
        }
        if (r?.error) {
          result.failed.push({ item: p.item, message: r.error, to: p.to, ...(r.code ? { code: r.code } : {}), ...(overwrite ? { overwrote: true } : {}) });
          markChanged(p.item.path, p.to);
        } else {
          result.done.push(p.item);
          result.applied.push({ op: input.op, from: p.item.path, to: p.to, overwrote: overwrite });
          markChanged(p.item.path, p.to);
        }
        input.onProgress?.(++processed, total, p.name);
      }
      return result;
    } catch (e) {
      const msg = input.errorText(e);
      for (const { plan: p, overwrite } of toRun) {
        result.failed.push({ item: p.item, message: msg, to: p.to, ...(overwrite ? { overwrote: true } : {}) });
        markChanged(p.item.path, p.to);
        input.onProgress?.(++processed, total, p.name);
      }
      return result;
    }
  }

  const uniqueDests = new Set(toRun.map((r) => r.plan.to)).size === toRun.length;
  const counting = new AbortController();
  const stopCounting = (): void => counting.abort();
  if (tally) {
    for (const { plan } of toRun) tally.item(plan.item.path);
    input.signal?.addEventListener('abort', stopCounting, { once: true });
    if (input.op === 'copy') void countSizes(input.bytes!.sizes, toRun.map((r) => r.plan.item), tally, counting.signal);
  }
  const maxConc = Math.max(1, input.concurrency ?? 1);
  const concurrency = uniqueDests ? Math.min(maxConc, TRANSFER_CONCURRENCY, toRun.length) : 1;
  let nextIdx = 0;
  const worker = async (): Promise<void> => {
    while (nextIdx < toRun.length) {
      if (isAborted()) {
        result.aborted = true;
        return;
      }
      const { plan: p, overwrite } = toRun[nextIdx++];
      try {
        // The one call carries the whole item, so what it says is to carry is the size of the item
        const rest: [AbortSignal?, ByteProgress?] = tally ? [input.signal, tally.call(p.item.path)] : signalArg;
        await input.api[input.op](p.item.path, p.to, overwrite, ...rest);
        result.done.push(p.item);
        result.applied.push({ op: input.op, from: p.item.path, to: p.to, overwrote: overwrite });
        markChanged(p.item.path, p.to);
      } catch (e) {
        if (isAborted() && isAbortError(e)) {
          result.aborted = true;
          return;
        }
        const code = errorCodeOf(e);
        result.failed.push({ item: p.item, message: input.errorText(e), to: p.to, ...(typeof code === 'string' ? { code } : {}), ...(overwrite ? { overwrote: true } : {}) });
        markChanged(p.item.path, p.to);
      }
      input.onProgress?.(++processed, total, p.name);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  input.signal?.removeEventListener('abort', stopCounting);
  counting.abort();
  return result;
}

/** 失敗がなければ null */
export function transferFailure(result: TransferResult): string | null {
  if (result.failed.length === 0) return null;
  return result.failed.map(({ item, message }) => `「${shownName(item.name ?? baseName(item.path))}」: ${message}`).join('。');
}
