// ゴミ箱の仮想フォルダ（`Rules.trashDir`。例 `.trash/`）の見え方と決まり。見た目は持たない。置き場所が一覧に印（Entry.trash）を入れたときだけ働く。
// 中身の種類は、置き場所が一覧の `trash` に入れた印（Entry.trash）で決める。パスや名前から推測しない。
//  - root: ゴミ箱のフォルダそのもの（一覧の '' に出る）。コピー・移動・削除・名前の変更はできない
//  - item: ゴミ箱の直下の 1 件（ゴミ箱の 1 件。名前は置き場所が決める）。元の名前は entry.original_path から出す。
//          読む・コピー（元の名前で）・元へ戻す・完全削除ができる。名前は変えられない
//  - descendant: 1 件の中のフォルダ・ファイル。読む・コピーだけ。書き込みは不可
// 同じ名前の実在のフォルダ（仮想が無効なとき）は、ふつうのフォルダとして扱う。

import type { DirState, Entry, TrashEntry } from './types';
import { baseName, parentOf } from './path';

export function entryLabel(e: Entry): string {
  if (e.trash?.kind === 'item') return baseName(e.trash.entry.original_path);
  if (e.label) return e.label;
  // A shortcut is shown without `.lnk`
  return e.shortcut ? e.name.replace(/\.lnk$/i, '') : e.name;
}

/**
 * The entry as listed. An item at the top of the trash and an entry with a `label` get the shown name as `name`
 * (requests use `path`). Other entries are returned as they are
 */
export function displayEntry(e: Entry): Entry {
  return e.trash?.kind === 'item' || e.label ? { ...e, name: entryLabel(e) } : e;
}

export function trashItemOf(e: Entry): TrashEntry | null {
  return e.trash?.kind === 'item' ? e.trash.entry : null;
}

export type TrashPlace = 'root' | 'item' | 'inside' | 'normal';

export function trashPlace(e: Entry): TrashPlace {
  switch (e.trash?.kind) {
    case 'root': return 'root';
    case 'item': return 'item';
    case 'descendant': return 'inside';
    default: return 'normal';
  }
}

/**
 * フォルダ（dir）が、仮想のゴミ箱（trashDir。`Rules.trashDir`）の中か。trashDir が無ければ、いつも normal。
 * - normal: ふつうのフォルダ（同じ名前の実在のフォルダを含む）
 * - root: ゴミ箱のフォルダそのもの
 * - inside: ゴミ箱の中（1 件の中身を含む）
 * - unknown: ゴミ箱の中かもしれないが、まだ確認できない（書き込みは止める）
 * 判定は、いちばん上の直下の一覧にあるゴミ箱の印（trash.kind === 'root'）で決める。
 * root の一覧（rootState）が手元に無いときは、ゴミ箱の下なら unknown。
 */
export type VirtualDir = 'normal' | 'root' | 'inside' | 'unknown';

export function virtualDir(dir: string, rootState: DirState | undefined, trashDir: string | null | undefined): VirtualDir {
  if (!trashDir || (dir !== trashDir && !dir.startsWith(trashDir + '/'))) return 'normal';
  if (rootState?.kind !== 'ok') return 'unknown';
  const root = rootState.entries.get(trashDir);
  if (root?.trash?.kind !== 'root') return 'normal';
  return dir === trashDir ? 'root' : 'inside';
}

/** 書き込みを止める理由（ふつうのフォルダなら null） */
export function writeBlockReason(v: VirtualDir): string | null {
  if (v === 'normal') return null;
  if (v === 'unknown') return 'ゴミ箱の場所を確認しています。もう一度お試しください';
  return 'ゴミ箱の中には書き込めません';
}

/** 直下の項目の、元の場所（親のフォルダ）。元の名前への移動（戻す）の先に使う */
export function restoreParent(e: Entry): string | null {
  const t = trashItemOf(e);
  return t ? parentOf(t.original_path) : null;
}
