import { describe, expect, it, vi } from 'vitest';
import type { DirState } from '@3pino/explorer-kit';
import { createFolderWatch, watchItem, type ShownFolder, type WatchItem } from './folderWatch';

const shown = (key: string, state: DirState | undefined, item: WatchItem | null = { key, path: `/${key}` }) => {
  const refresh = vi.fn();
  const folder: ShownFolder = { key, dir: key, index: { state: () => state, ensure: () => {}, invalidate: () => {}, refresh }, item };
  return { folder, refresh };
};
const ok: DirState = { kind: 'ok', entries: new Map() };

describe('folder watch', () => {
  it('watches what can tell of changes: a real folder of this device, and SMB', () => {
    const local = { osPath: (p: string) => (p === '' ? '' : `C:\\${p}`) };
    expect(watchItem('k', 'a', { id: 'local', local })).toEqual({ key: 'k', path: 'C:\\a' });
    expect(watchItem('k', '', { id: 'local', local })).toBeNull();
    expect(watchItem('k', 's/d', { id: 'p', dav: { base: 'smb://h/' } })).toEqual({ key: 'k', place: 'p', base: 'smb://h/', path: 's/d' });
    expect(watchItem('k', 'd', { id: 'p', dav: { base: 'https://h/dav/' } })).toBeNull();
  });

  it('reads again a kept listing that comes into view, not one that is new or about to be read', () => {
    const send = vi.fn();
    const watch = createFolderWatch(send);
    const kept = shown('a', ok);
    const unread = shown('b', undefined);
    const loading = shown('c', { kind: 'loading' });
    const stale = shown('d', { kind: 'ok', entries: new Map(), stale: true });
    const missing = shown('e', { kind: 'missing' }, null);
    watch.show([kept.folder, unread.folder, loading.folder, stale.folder, missing.folder]);
    expect(send).toHaveBeenLastCalledWith([kept.folder.item, unread.folder.item, loading.folder.item, stale.folder.item]);
    expect(kept.refresh).toHaveBeenCalledWith('a');
    expect(missing.refresh).toHaveBeenCalledWith('e');
    for (const s of [unread, loading, stale]) expect(s.refresh).not.toHaveBeenCalled();
    watch.show([kept.folder]);
    expect(kept.refresh).toHaveBeenCalledTimes(1);
  });

  it('watches nothing while out of sight, and reads the shown folders again on return', () => {
    const send = vi.fn();
    const watch = createFolderWatch(send);
    const a = shown('a', ok);
    watch.show([a.folder]);
    watch.hidden();
    expect(send).toHaveBeenLastCalledWith([]);
    watch.front();
    expect(send).toHaveBeenLastCalledWith([a.folder.item]);
    expect(a.refresh).toHaveBeenCalledTimes(2);
  });

  it('reads a folder whose change is told, also while it is being read', () => {
    const watch = createFolderWatch(() => {});
    const a = shown('a', { kind: 'loading' });
    watch.show([a.folder]);
    watch.changed('a');
    watch.changed('gone');
    expect(a.refresh).toHaveBeenCalledTimes(1);
  });
});
