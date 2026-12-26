import { shownBase, shownName } from './names';
import { childPath, parentOf } from './path';
import type { Entry, EntryKind, ExplorerApi } from './types';

// Rules shared by pasting (same place and across places), undo/redo and cancel:
//  - whether an item goes to a trash or disappears for good when it is removed
//  - what a pasted item looked like, so that later changes are noticed before anything is deleted
//  - removing only what a paste created
// UI independent. A "place" is anything with an ExplorerApi and a flag telling whether it has a trash.

export type PlaceRef = { api: ExplorerApi; trash: boolean };

export const errorCodeOf = (e: unknown): unknown => (e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined);

export const abortError = (): Error & { code: 'aborted' } => Object.assign(new Error('中止しました'), { code: 'aborted' as const });

export const isAbortError = (e: unknown): boolean =>
  !!e && typeof e === 'object' && (errorCodeOf(e) === 'aborted' || (e as { name?: unknown }).name === 'AbortError');

/** Runs up to `n` functions at once. A freed slot is handed to the next waiter, so the count never exceeds `n`. */
export function limiter(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (fn) => {
    if (active < n) active++;
    else await new Promise<void>((r) => waiting.push(r));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** True when removing `path` keeps it in a trash. False means the item is gone for good. */
export function canTrash(place: PlaceRef, path: string): boolean {
  return place.trash && (place.api.trashable?.(path) ?? true);
}

/** Lists a folder including hidden items. */
export const listAll = (api: ExplorerApi, dir: string): Promise<Entry[]> => (api.listAll ?? api.list).call(api, dir);

/** Reads one item, or null when it does not exist. Any other failure (such as a lost connection) rejects. */
export async function findEntry(api: ExplorerApi, path: string): Promise<Entry | null> {
  if (api.stat) {
    try {
      return await api.stat(path);
    } catch (e) {
      const code = errorCodeOf(e);
      if (code === 'not_found') return null;
      if (code !== 'unsupported') throw e;
    }
  }
  return (await listAll(api, parentOf(path))).find((e) => e.path === path) ?? null;
}

/**
 * The real path of a folder that was typed as it reads (`shownName`), for names that are not UTF-8. Null when there is
 * no such folder, or two folders read alike
 */
export async function folderReadingAs(api: ExplorerApi, typed: string): Promise<string | null> {
  const parts = typed.split('/');
  // The longest leading part that opens as it was typed
  let keep = parts.length - 1;
  let entries: Entry[] | null = null;
  for (; keep >= 0 && entries === null; keep--) {
    entries = await listAll(api, parts.slice(0, keep).join('/')).catch(() => null);
  }
  if (entries === null) return null;
  keep++;
  let dir = parts.slice(0, keep).join('/');
  for (let i = keep; i < parts.length; i++) {
    if (i > keep) entries = await listAll(api, dir);
    const folders: Entry[] = entries.filter((e) => e.kind === 'dir');
    const found = folders.filter((e) => e.name === parts[i]);
    const alike = found.length > 0 ? found : folders.filter((e) => shownName(e.name) === parts[i]);
    if (alike.length !== 1) return null;
    dir = alike[0].path;
  }
  return dir;
}

// ---- What an item looked like ----

/** One item inside a tree. `link` marks a symbolic link that is kept as a link (its target is not part of the tree). */
export type TreeNode = { kind: EntryKind; size: number; modified: number; link?: true };
/** An item and everything below it. Keys are relative paths; the item itself is `''`. */
export type TreeSnapshot = ReadonlyMap<string, TreeNode>;

export const nodeOf = (e: Entry): TreeNode => ({ kind: e.kind, size: e.kind === 'dir' ? 0 : e.size, modified: e.modified });

const TREE_CONCURRENCY = 4;

/**
 * Reads an item and everything below it. Null when the item does not exist.
 * With `like`, only folders known to `like` are opened (enough to notice changes and additions).
 * Without it, symbolic links are recorded as links and not followed.
 */
export async function readTree(api: ExplorerApi, path: string, like?: TreeSnapshot): Promise<TreeSnapshot | null> {
  const root = await findEntry(api, path);
  if (!root) return null;
  const out = new Map<string, TreeNode>();
  const limit = limiter(TREE_CONCURRENCY);
  const add = async (e: Entry, rel: string): Promise<void> => {
    const known = like?.get(rel);
    const link = e.symlink === true;
    out.set(rel, { ...nodeOf(e), ...(link ? { link: true as const } : {}) });
    if (e.kind !== 'dir' || link || (like !== undefined && known?.kind !== 'dir')) return;
    const children = await limit(() => listAll(api, e.path));
    await Promise.all(children.map((c) => add(c, rel === '' ? c.name : `${rel}/${c.name}`)));
  };
  await add(root, '');
  return out;
}

/** The part of `now` that is also in `known`. Items that somebody else added stay out, so they are noticed later. */
export function pickTree(now: TreeSnapshot, known: TreeSnapshot): TreeSnapshot {
  return new Map([...now].filter(([rel]) => known.has(rel)));
}

/**
 * same: nothing was changed, removed or added.
 * changed: something was changed or added.
 * unknown: sizes agree, but the place does not tell a modification time.
 */
export type TreeState = 'same' | 'changed' | 'unknown';

/** True when a timestamp is missing or only accurate to the minute (such as FTP LIST or DOS listings). */
export const isUntrustedTime = (modified: number): boolean => modified === 0 || modified % 60_000 === 0;

export function compareTree(known: TreeSnapshot, now: TreeSnapshot): TreeState {
  if (known.size !== now.size) return 'changed';
  let unknown = false;
  for (const [rel, n] of now) {
    const k = known.get(rel);
    if (!k || k.kind !== n.kind || (k.link === true) !== (n.link === true)) return 'changed';
    if (n.link) return 'changed';
    if (n.kind === 'dir') continue;
    if (k.size !== n.size) return 'changed';
    if (k.modified !== 0 && n.modified !== 0 && k.modified !== n.modified) return 'changed';
    if (isUntrustedTime(k.modified) || isUntrustedTime(n.modified)) unknown = true;
  }
  return unknown ? 'unknown' : 'same';
}

/** True when `now` holds everything in `expected` with the same kinds and sizes. */
export function holdsTree(now: TreeSnapshot, expected: TreeSnapshot): boolean {
  for (const [rel, e] of expected) {
    const n = now.get(rel);
    if (!n || n.kind !== e.kind) return false;
    if (e.kind === 'file' && !e.link && n.size !== e.size) return false;
  }
  return true;
}

// ---- Removing ----

/** Deletes for good. A place without `remove` (its trash is the only way) goes through the trash. */
export async function removeForGood(place: PlaceRef, path: string): Promise<void> {
  if (place.api.remove) return place.api.remove(path);
  if (!place.trash) throw new Error('この置き場所は、完全な削除に対応していません');
  await place.api.purge((await place.api.trash(path)).id);
}

/**
 * Removes only items in `manifest` (never recursively deletes new children).
 * Files are deleted first, then directories deepest-first only when empty.
 * Items added after verification are kept and named in the thrown error.
 */
export async function takeAwayTree(place: PlaceRef, root: string, manifest: TreeSnapshot, plannedTrash: boolean): Promise<string> {
  if (plannedTrash || canTrash(place, root)) {
    if (!canTrash(place, root)) throw new Error('ゴミ箱に入れられないため、削除しませんでした');
    return (await place.api.trash(root))?.id ?? '';
  }
  if (!place.api.removeEmpty && !place.api.remove) throw new Error('元を削除できませんでした（コピーは済んでいます）');
  const entries = [...manifest.entries()].sort(([a, na], [b, nb]) => {
    if (na.kind !== nb.kind) return na.kind === 'file' ? -1 : 1;
    const da = a === '' ? 0 : a.split('/').length;
    const db = b === '' ? 0 : b.split('/').length;
    return db - da;
  });
  const late: string[] = [];
  const failed: string[] = [];
  for (const [rel, node] of entries) {
    const path = rel === '' ? root : childPath(root, rel);
    try {
      if (node.kind === 'dir') {
        const children = await listAll(place.api, path);
        const extra = children.filter((c) => !manifest.has(rel === '' ? c.name : `${rel}/${c.name}`));
        if (extra.length > 0) {
          late.push(...extra.map((c) => c.path));
          continue;
        }
        if (children.length > 0) continue;
      }
      if (place.api.removeEmpty) {
        await place.api.removeEmpty(path, node.kind);
      } else {
        const cur = await findEntry(place.api, path);
        if (!cur) continue;
        if (cur.kind !== node.kind) {
          late.push(path);
          continue;
        }
        await place.api.remove!(path);
      }
    } catch (e) {
      if (errorCodeOf(e) === 'not_found') continue;
      if (errorCodeOf(e) === 'not_empty') {
        const extra = await listAll(place.api, path).catch(() => []);
        const names = extra.filter((c) => !manifest.has(rel === '' ? c.name : `${rel}/${c.name}`)).map((c) => c.path);
        late.push(...(names.length > 0 ? names : [path]));
        continue;
      }
      const msg = e instanceof Error ? e.message : String(e);
      failed.push(path === root ? msg : `${shownBase(path)}: ${msg}`);
    }
  }
  if (late.length > 0 || failed.length > 0) {
    const parts: string[] = [];
    if (late.length > 0) parts.push(`確認後に追加された項目${namesText(late)}が残っているため、フォルダを残しました`);
    if (failed.length > 0) parts.push(failed.join('。'));
    throw new Error(parts.join('。'));
  }
  return '';
}

/** Deletes only items in `manifest` for good (never recursively removes late additions). */
export async function removeTreeForGood(place: PlaceRef, root: string, manifest: TreeSnapshot): Promise<void> {
  if (!place.api.removeEmpty && !place.api.remove) {
    if (!place.trash) throw new Error('この置き場所は、完全な削除に対応していません');
    await place.api.purge((await place.api.trash(root)).id);
    return;
  }
  await takeAwayTree(place, root, manifest, false);
}

/** Removes an item whose data is safe elsewhere: to the trash when there is one, otherwise for good. Returns the trash id ('' when it cannot be restored). */
export async function takeAway(place: PlaceRef, path: string, plannedTrash: boolean): Promise<string> {
  // A verified move on a known binless volume is not a failed trash request.
  if (plannedTrash || canTrash(place, path)) {
    if (!canTrash(place, path)) throw new Error('ゴミ箱に入れられないため、削除しませんでした');
    return (await place.api.trash(path))?.id ?? '';
  }
  if (!place.api.remove) throw new Error('元を削除できませんでした（コピーは済んでいます）');
  await place.api.remove(path);
  return '';
}

/** A matching name, size or tree after an error does not establish ownership. */
export async function inspectFailed(api: ExplorerApi, to: string, code?: string): Promise<'none' | 'mixed'> {
  return code === 'exists' || !(await findEntry(api, to)) ? 'none' : 'mixed';
}

/** Names for a message: 「a.txt」, or 「a.txt」など 3 件. */
export function namesText(paths: readonly string[]): string {
  return paths.length === 1 ? `「${shownBase(paths[0])}」` : `「${shownBase(paths[0])}」など ${paths.length} 件`;
}
