import { savedDir } from './fs/mapping';

/** これを超えた履歴は、古いものから捨てて保存する */
export const MAX_SAVED_HISTORY = 200;

/** back・forward は古い順（後ろが直近） */
export type SavedTab = { place: string; dir: string; back?: string[]; forward?: string[] };
export type SavedTabs = { tabs: SavedTab[]; active: number };

const tail = (list: readonly string[] | undefined): string[] | undefined => (list && list.length > 0 ? list.slice(-MAX_SAVED_HISTORY) : undefined);

/** `at` は保存した時刻（ms）。更新の前に保存したものと、どちらが新しいかの判定に使う */
export function serializeTabs(s: SavedTabs, at?: number): string {
  return JSON.stringify({ v: 1, at, active: s.active, tabs: s.tabs.map((t) => ({ place: t.place, dir: t.dir, back: tail(t.back), forward: tail(t.forward) })) });
}

/** 更新の前にウィンドウごとに保存する状態。`detached`（別のウィンドウ）はタブの保存を上書きしない */
export type WindowScreen = { detached: boolean; tabs: string };

export function windowScreen(v: unknown): WindowScreen | null {
  if (typeof v !== 'object' || v === null) return null;
  const { detached, tabs } = v as { detached?: unknown; tabs?: unknown };
  return typeof detached === 'boolean' && typeof tabs === 'string' ? { detached, tabs } : null;
}

function savedAt(raw: string | null): number {
  try {
    const at = (JSON.parse(raw ?? 'null') as { at?: unknown } | null)?.at;
    return typeof at === 'number' ? at : 0;
  } catch {
    return 0;
  }
}

/**
 * メインのウィンドウのタブ: 更新の前に保存したもの（`restored`）と、ふだんの保存（`stored`）の新しいほう。
 * 変えた直後に終わると、ふだんの保存は書き込まれていないことがある。更新を取り消して使い続けた（Android）後は、ふだんの保存のほうが新しい
 */
export function newerTabs(stored: string | null, restored: string | null): string | null {
  return restored !== null && savedAt(restored) >= savedAt(stored) ? restored : stored;
}

function stringList(v: unknown): string[] | undefined {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return undefined;
  return v.length > 0 ? v.slice(-MAX_SAVED_HISTORY) : undefined;
}

/** 壊れた値は null。exists が偽の置き場所（外した置き場所）のタブは捨てる */
export function parseSavedTabs(raw: string | null, exists: (place: string) => boolean): SavedTabs | null {
  if (raw === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const { tabs, active } = v as { tabs?: unknown; active?: unknown };
  if (!Array.isArray(tabs)) return null;
  const kept: SavedTab[] = [];
  let activeKept = -1;
  tabs.forEach((t: unknown, i) => {
    if (typeof t !== 'object' || t === null) return;
    const { place, dir, back, forward } = t as { place?: unknown; dir?: unknown; back?: unknown; forward?: unknown };
    if (typeof place !== 'string' || typeof dir !== 'string' || !exists(place)) return;
    if (i === active) activeKept = kept.length;
    const savedBack = stringList(back)?.map((d) => savedDir(place, d));
    const savedForward = stringList(forward)?.map((d) => savedDir(place, d));
    kept.push({ place, dir: savedDir(place, dir), ...(savedBack ? { back: savedBack } : {}), ...(savedForward ? { forward: savedForward } : {}) });
  });
  if (kept.length === 0) return null;
  return { tabs: kept, active: activeKept >= 0 ? activeKept : 0 };
}

export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (from === to || from < 0 || from >= out.length || to < 0 || to >= out.length) return out;
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x);
  return out;
}

/** 戻り値は閉じたあとの並びでの位置。length は閉じる前の個数 */
export function indexAfterClose(index: number, length: number, activeIndex: number): number {
  if (index < activeIndex) return activeIndex - 1;
  if (index > activeIndex) return activeIndex;
  return Math.min(index, length - 2);
}

export function cycleIndex(index: number, length: number, step: 1 | -1): number {
  return (index + step + length) % length;
}

export function leafName(dir: string): string {
  return dir.slice(Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\')) + 1);
}

export function tabLabel(placeName: string, dir: string): string {
  if (dir === '') return placeName;
  return leafName(dir) || placeName;
}

export const SETTINGS_PLACE = 'fixplor:settings';

/**
 * タブのドラッグが、ウィンドウの外へ落ちて終わったか（別のウィンドウで開くかの判定）。
 * どこにも受け取られず（dropEffect が none）、離した位置がウィンドウの外のとき。位置が分からない（0・0）ときは、外とは見なさない
 */
export function endedOutside(ev: { dropEffect: string; clientX: number; clientY: number; screenX: number; screenY: number }, size: { width: number; height: number }): boolean {
  if (ev.dropEffect !== 'none') return false;
  if (ev.clientX === 0 && ev.clientY === 0 && ev.screenX === 0 && ev.screenY === 0) return false;
  return ev.clientX < 0 || ev.clientY < 0 || ev.clientX > size.width || ev.clientY > size.height;
}
