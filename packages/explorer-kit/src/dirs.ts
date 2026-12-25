// Pure helpers for how a folder is listed (view and sort order), kept per folder.
// The host stores them in its `explorerDirs` setting, on each device.
// Shape: { "<folder path (the root is an empty string)>": { view, viewChosen?, sortKey, sortOrder } }.
// `viewChosen: true` marks a view the user picked. Hosts with a default view setting write it (see isViewChosen).
// Every entry keeps a `view`, so that versions which do not know the mark still read all of them.
// Limits: 200 folders and 24 KiB (the ones changed longest ago are dropped). Unreadable and unknown values are dropped.
// Note: object key order puts number-like keys first, and a host may reorder keys when it stores them,
//       so "the last changed folder is last" holds only as far as the key order is kept.

import type { SortKey, SortOrder } from './listing';

export type ViewMode = 'details' | 'grid';
export type DirView = { view: ViewMode; sortKey: SortKey; sortOrder: SortOrder };
/** What is stored */
export type SavedDirView = DirView & { viewChosen?: boolean };
export type DirViewMap = Record<string, SavedDirView>;

/** The view types and their on-screen names, in the order of the view menu and of the default view choices */
export const VIEW_LABELS: Readonly<Record<ViewMode, string>> = { details: '詳細', grid: 'アイコン' };
export const VIEW_MODES = Object.keys(VIEW_LABELS) as readonly ViewMode[];

export const EXPLORER_DIRS_MAX = 200;
export const EXPLORER_DIRS_MAX_BYTES = 24 * 1024;

export const DEFAULT_DIR_VIEW: DirView = { view: 'details', sortKey: 'name', sortOrder: 'asc' };
const KEYS: readonly string[] = ['name', 'kind', 'modified', 'created', 'size'];
const ORDERS: readonly string[] = ['asc', 'desc'];

export function parseView(v: unknown): ViewMode | null {
  if (v === 'list') return 'details';
  return typeof v === 'string' && (VIEW_MODES as readonly string[]).includes(v) ? (v as ViewMode) : null;
}

function parseDirView(v: unknown): SavedDirView | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const view = parseView(o.view);
  if (!view || typeof o.sortKey !== 'string' || !KEYS.includes(o.sortKey) || typeof o.sortOrder !== 'string' || !ORDERS.includes(o.sortOrder)) return null;
  return { view, ...(o.viewChosen === true ? { viewChosen: true } : {}), sortKey: o.sortKey as SortKey, sortOrder: o.sortOrder as SortOrder };
}

/** 保存された値を読む。知らない項目は捨て、残りは順番のまま。上限を超えたら古いもの（先頭）から捨てる */
export function parseDirViewMap(raw: unknown): DirViewMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: [string, SavedDirView][] = [];
  for (const [dir, v] of Object.entries(raw as Record<string, unknown>)) {
    const dv = parseDirView(v);
    if (dv) entries.push([dir, dv]);
  }
  return fitDirViewMap(entries);
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** 件数と大きさの上限に収める（先頭＝古いものから捨てる）。1 件だけでも大きさを超えるなら、その件は保存しない */
function fitDirViewMap(entries: [string, SavedDirView][]): DirViewMap {
  let kept = entries.length > EXPLORER_DIRS_MAX ? entries.slice(entries.length - EXPLORER_DIRS_MAX) : entries;
  let out = Object.fromEntries(kept);
  while (kept.length > 0 && byteLength(JSON.stringify(out)) > EXPLORER_DIRS_MAX_BYTES) {
    kept = kept.slice(1);
    out = Object.fromEntries(kept);
  }
  return out;
}

export function withDirView(map: DirViewMap, dir: string, v: SavedDirView): DirViewMap {
  const entries = Object.entries(map).filter(([d]) => d !== dir);
  entries.push([dir, v]);
  return fitDirViewMap(entries);
}

/** The nearest stored entry, of this folder or of one above it, that matches */
function nearest(map: DirViewMap, dir: string, parentOf: (d: string) => string, match: (v: SavedDirView) => boolean): SavedDirView | undefined {
  for (let d = dir; ; d = parentOf(d)) {
    if (Object.hasOwn(map, d) && match(map[d])) return map[d];
    if (d === '') return undefined;
  }
}

/**
 * Whether an entry says which view the user wants for its folder. Earlier versions stored a view also when only
 * the sort order changed, and details was the only default then, so a "details" without the mark says nothing.
 */
function isViewChosen(v: SavedDirView): boolean {
  return v.view !== 'details' || v.viewChosen === true;
}

/**
 * How a folder is listed. The sort order comes from the nearest entry (by name, ascending, without one).
 * With `defaultView` (a host with a default view setting), the view comes from the nearest entry whose view was
 * chosen, else it is `defaultView`. Without it, the view is the nearest entry's (details without one).
 */
export function inheritedDirView(map: DirViewMap, dir: string, parentOf: (d: string) => string, defaultView?: ViewMode): DirView {
  const entry = nearest(map, dir, parentOf, () => true);
  const viewEntry = defaultView === undefined ? entry : nearest(map, dir, parentOf, isViewChosen);
  const { sortKey, sortOrder } = entry ?? DEFAULT_DIR_VIEW;
  return { view: viewEntry?.view ?? defaultView ?? DEFAULT_DIR_VIEW.view, sortKey, sortOrder };
}

