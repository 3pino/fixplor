import { baseName, childPath, parentOf } from './path';
import type { TransferItem, TransferOp } from './transfer';
import type { DirIndexLike, Entry, EntryUrls, ExplorerApi } from './types';

/**
 * ほかの置き場所でコピー・切り取りしたもの（貼り付けの元）。本体が、置き場所ごとのバッファから作って、貼り付ける側のエクスプローラーへ渡す。
 * 貼り付ける側は、自分のバッファより新しい（at）ときだけ、これを貼る
 */
export type ForeignPaste = {
  op: TransferOp;
  items: readonly TransferItem[];
  /** コピー・切り取りした時刻（ms） */
  at: number;
  /** 元の置き場所の名前（知らせに使う） */
  label: string;
  /** 元の置き場所 */
  source: CrossSource;
  /** 切り取りを移し終えた項目を、元のバッファから外す */
  done(paths: readonly string[]): void;
};

/** 元の置き場所（中身は readUrl で読む） */
export type CrossSource = { api: ExplorerApi; urls: EntryUrls; index: DirIndexLike; trash: boolean };
/** 貼り付ける先の置き場所 */
export type CrossDest = { api: ExplorerApi; index: DirIndexLike };

export type CrossResult = {
  /** 運び終えた項目（元のパス） */
  done: string[];
  /** 同名があったので運ばなかった項目（元のパス） */
  skipped: string[];
  failed: { path: string; message: string }[];
};

export type CrossOptions = {
  op: TransferOp;
  items: readonly TransferItem[];
  destDir: string;
  from: CrossSource;
  to: CrossDest;
  errorText: (e: unknown) => string;
  /** 中身を読む（既定は fetch） */
  read?: (url: string) => Promise<Blob>;
  /** 運んだファイルの数（進み具合） */
  onFile?: (name: string) => void;
  /** ルートの 1 件が進んだとき */
  onItem?: (done: number, total: number, name: string) => void;
};

async function fetchBlob(url: string): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`読めませんでした（${res.status}）`);
  return res.blob();
}

/**
 * ほかの置き場所の項目を、この置き場所へ運ぶ（コピー。切り取りなら、運び終えたものを元から消す）。
 * ファイルは中身を読んで送る。フォルダは作ってから中身（隠しファイルも）を順に運ぶ。
 * 宛先に同名があるものは運ばない（上書きしない）。切り取りの元は、全部運べた項目だけ消す（ゴミ箱があれば、ゴミ箱へ）
 */
export async function crossTransfer(o: CrossOptions): Promise<CrossResult> {
  const read = o.read ?? fetchBlob;
  const listAll = (p: string): Promise<Entry[]> => (o.from.api.listAll ?? o.from.api.list).call(o.from.api, p);
  const result: CrossResult = { done: [], skipped: [], failed: [] };
  const existing = new Set((await o.to.api.list(o.destDir)).map((e) => e.name));
  /** 元のフォルダごとの一覧（項目の Entry を引く） */
  const parents = new Map<string, Promise<Entry[]>>();
  const entryOf = async (path: string): Promise<Entry> => {
    const dir = parentOf(path);
    if (!parents.has(dir)) parents.set(dir, listAll(dir));
    const found = (await parents.get(dir)!).find((e) => e.path === path);
    if (!found) throw new Error('元の項目が見つかりません');
    return found;
  };

  async function carry(e: Entry, target: string): Promise<void> {
    if (e.kind === 'dir') {
      await o.to.api.mkdir(target);
      for (const child of await listAll(e.path)) await carry(child, childPath(target, child.name));
      return;
    }
    const blob = await read(o.from.urls.readUrl(e));
    await o.to.api.upload(target, new File([blob], e.name, { type: e.mime ?? blob.type })).promise;
    o.onFile?.(e.name);
  }

  let processed = 0;
  const total = o.items.length;
  for (const item of o.items) {
    const name = item.name ?? baseName(item.path);
    if (existing.has(name)) {
      result.skipped.push(item.path);
      o.onItem?.(++processed, total, name);
      continue;
    }
    const target = childPath(o.destDir, name);
    try {
      await carry(await entryOf(item.path), target);
      existing.add(name);
      if (o.op === 'move') {
        const api = o.from.api;
        if (o.from.trash && (api.trashable?.(item.path) ?? true)) await api.trash(item.path);
        else if (api.remove) await api.remove(item.path);
        else throw new Error('元を消せませんでした（コピーは済んでいます）');
        o.from.index.invalidate(item.path);
      }
      result.done.push(item.path);
    } catch (e) {
      result.failed.push({ path: item.path, message: o.errorText(e) });
    } finally {
      o.to.index.invalidate(target);
      o.onItem?.(++processed, total, name);
    }
  }
  return result;
}
