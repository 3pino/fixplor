import type { Entry, RuleTexts, Rules } from './types';
import { isEscaped, shownBase, shownName } from './names';
import { childPath, parentOf } from './path';

export { childPath };

/** ドロップ先が、この部品のドラッグかを見分ける印 */
export const EXPLORER_DRAG_TYPE = 'application/x-explorer-kit-items';
/** ドラッグする項目にフォルダがあるときだけ付ける印（ドロップ先が、落とす前にフォルダかを見分ける） */
export const EXPLORER_DRAG_DIR_TYPE = 'application/x-explorer-kit-has-dir';

type DragItems = readonly { path: string; kind: 'file' | 'dir' }[];
/** いまドラッグしている項目（パスと種類）。ドラッグの間だけ在る。落とす前（dragover）には、DataTransfer の中身は読めないので、ドロップ先が名前を見せるときに使う */
let draggingItems: DragItems | null = null;
export function setExplorerDragItems(items: DragItems | null): void {
  draggingItems = items;
}
export function explorerDragItems(): DragItems | null {
  return draggingItems ?? osDragItems;
}

/**
 * 他のアプリへ渡せるドラッグ（OS のドラッグ。Windows）の間の、このアプリの項目。このドラッグは、アプリの中では DataTransfer が
 * ファイル（Files）になるので、これがある間は項目のドラッグとして扱う。他のウィンドウにも伝える
 */
let osDragItems: DragItems | null = null;
/** このウィンドウで始めた OS のドラッグか。他のウィンドウの項目は移せないので、一覧・ブックマークでは項目のドラッグとして扱わない */
let osDragOwn = false;
const osDragChannel = typeof window !== 'undefined' && typeof BroadcastChannel === 'function' ? new BroadcastChannel('explorer-kit:os-drag') : null;
if (osDragChannel) {
  osDragChannel.onmessage = (ev: MessageEvent) => {
    osDragItems = ev.data as DragItems | null;
    osDragOwn = false;
  };
  (osDragChannel as { unref?: () => void }).unref?.();
  // ドラッグの間は押し直せないので、新しい押しがあれば終わっている（終わりが伝わらなかったときに備える）
  window.addEventListener('pointerdown', () => (osDragItems = null), true);
}
export function setExplorerOsDragItems(items: DragItems | null): void {
  osDragItems = items;
  osDragOwn = true;
  osDragChannel?.postMessage(items);
}

/** ここへ移せる項目のドラッグか（アプリの中だけのドラッグと、このウィンドウで始めた OS のドラッグ） */
export function isExplorerDrag(dt: Pick<DataTransfer, 'types'> | null): boolean {
  return !!dt && (dt.types.includes(EXPLORER_DRAG_TYPE) || (osDragOwn && osDragItems !== null && dt.types.includes('Files')));
}
/** フォルダを含む項目のドラッグか（他のウィンドウで始めたものを含む） */
export function isExplorerFolderDrag(dt: Pick<DataTransfer, 'types'> | null): boolean {
  if (!dt) return false;
  if (dt.types.includes(EXPLORER_DRAG_TYPE)) return dt.types.includes(EXPLORER_DRAG_DIR_TYPE);
  return dt.types.includes('Files') && !!osDragItems?.some((i) => i.kind === 'dir');
}
/** 項目を落とせる所が答える効果。OS のドラッグはコピーだけを許すので、移動のときも copy と答える（移動かコピーかはアプリが決める） */
export function explorerDropEffect(ev: { ctrlKey: boolean; dataTransfer: Pick<DataTransfer, 'types'> | null }): 'copy' | 'move' {
  return ev.ctrlKey || !ev.dataTransfer?.types.includes(EXPLORER_DRAG_TYPE) ? 'copy' : 'move';
}

/** ダブルクリックとみなす間隔（ms）。名前の文字を押してから、書き換えに入るまでの待ち時間にも使う */
export const DOUBLE_CLICK_MS = 300;

/** 特別なフォルダそのものも含む */
export function inSpecialDir(rules: Rules, path: string): boolean {
  const dir = rules.specialDir;
  return dir !== null && (path === dir || path.startsWith(dir + '/'));
}

/** 置き場所の名前の規則（Rules.nameError）の土台に使う */
export function basicNameError(name: string): string | null {
  if (name.trim() === '') return '名前を入力してください';
  if (name === '.' || name === '..') return 'この名前は使えません';
  if (name.includes('/') || /[\u0000-\u001f]/.test(name)) return '名前に / と改行は使えません';
  return null;
}

export const RESERVED_REASON = 'このフォルダは動かせません';

export function ruleTexts(rules: Rules): Required<RuleTexts> {
  const t = rules.texts ?? {};
  return {
    root: t.root ?? 'いちばん上',
    reserved: t.reserved ?? RESERVED_REASON,
    crossMove: t.crossMove ?? 'このフォルダの中と外の間は移動できません',
    noSubfolder: t.noSubfolder ?? 'このフォルダの中にはフォルダを作れません',
    cutSkipped: t.cutSkipped ?? (rules.specialDir === null ? 'ゴミ箱のフォルダは除きました' : 'このフォルダとゴミ箱のフォルダは除きました'),
  };
}

export type Allowed = { ok: true } | { ok: false; message: string };

export function renameAllowed(rules: Rules, path: string): Allowed {
  return rules.specialDir !== null && path === rules.specialDir ? { ok: false, message: ruleTexts(rules).reserved } : { ok: true };
}

export function permanentDeleteConfirm(items: readonly { path: string; kind: 'file' | 'dir' }[]): { title: string; body: string; okLabel: string; danger: true } {
  return { title: `${items.length} 件を完全に削除しますか`, body: '元に戻せません', okLabel: '完全に削除', danger: true };
}

export function undoPasteConfirm(paths: readonly string[], where: string): { title: string; body: string; okLabel: string; danger: true } {
  const title = paths.length === 1 ? `「${shownBase(paths[0])}」を完全に削除しますか` : `${paths.length} 件を完全に削除しますか`;
  return { title, body: `「${where}」から完全に削除します。元に戻せません`, okLabel: '完全に削除', danger: true };
}

export function overwriteConfirm(path: string): { title: string; body: string; okLabel: string; danger: true } {
  return { title: `「${shownBase(path)}」を上書きしますか`, body: '元に戻せません', okLabel: '上書き', danger: true };
}

/** A file of the same name is in the special folder: files there are never replaced */
export const SAME_FILE_REASON = '同じ名前のファイルがあります';

/**
 * Items that read as `name` on the screen but are named differently (one of the two is not UTF-8): to the user it is
 * the same name. A name that could not be read is not the same as another one
 */
export function readingAs(entries: ReadonlyMap<string, Entry>, name: string): Entry[] {
  const shown = shownName(name);
  const out: Entry[] = [];
  if (shown.includes('\uFFFD')) return out;
  const escaped = isEscaped(name);
  for (const [k, v] of entries) if (k !== name && (escaped || isEscaped(k)) && shownName(k) === shown) out.push(v);
  return out;
}

/** 特別なフォルダの中は大文字・小文字を区別しない */
export function exactNameEntry(rules: Rules, entries: ReadonlyMap<string, Entry>, dir: string, name: string): Entry | undefined {
  const exact = entries.get(name);
  if (exact || !inSpecialDir(rules, dir)) return exact;
  const lower = name.toLowerCase();
  for (const [k, v] of entries) if (k.toLowerCase() === lower) return v;
  return undefined;
}

/**
 * Without an item of that name, the only one that reads as it. With two or more, none: it is
 * never guessed which one to overwrite
 */
export function sameNameEntry(rules: Rules, entries: ReadonlyMap<string, Entry>, dir: string, name: string): Entry | undefined {
  const exact = exactNameEntry(rules, entries, dir, name);
  if (exact) return exact;
  const alike = readingAs(entries, name);
  return alike.length === 1 ? alike[0] : undefined;
}

export type UploadPlan =
  | { kind: 'create'; path: string }
  | { kind: 'overwrite'; path: string }
  | { kind: 'blocked'; message: string };

/**
 * 一覧が手元にない（読み終えていない）ときは止める（write は同名を黙って上書きするため）。
 * 同名がフォルダか、特別なフォルダの中なら止める。他のファイルなら上書き（確認は、ここではしない）
 */
export function planUpload(rules: Rules, dir: string, name: string, state: { kind: string; entries?: ReadonlyMap<string, Entry> }): UploadPlan {
  const path = childPath(dir, name);
  const bad = rules.nameError(dir, name);
  if (bad) return { kind: 'blocked', message: bad };
  if (state.kind !== 'ok' || !state.entries) return { kind: 'blocked', message: '読み込み中です' };
  const same = sameNameEntry(rules, state.entries, dir, name);
  if (!same) return { kind: 'create', path };
  if (same.kind === 'dir') return { kind: 'blocked', message: '同じ名前のフォルダがあります' };
  if (inSpecialDir(rules, dir)) return { kind: 'blocked', message: SAME_FILE_REASON };
  return { kind: 'overwrite', path: childPath(dir, same.name) };
}

export function renameTarget(path: string, to: string): string {
  return childPath(parentOf(path), to);
}
