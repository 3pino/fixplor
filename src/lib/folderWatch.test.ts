import { describe, expect, it, vi } from 'vitest';
import type { DirState } from '@3pino/explorer-kit';
import { createFolderWatch, rustWatch, tellsNothing, watchItem, type ShownFolder, type WatchItem } from './folderWatch';

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args: { items: unknown[]; onChange: { onmessage: (key: string) => void } }) => {}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  Channel: class {
    onmessage = (_: string): void => {};
  },
}));

const shown = (key: string, state: DirState | undefined, item: WatchItem | null = { key, path: `/${key}` }, silent = false) => {
  const refresh = vi.fn();
  const follow = vi.fn();
  const folder: ShownFolder = { key, dir: key, index: { state: () => state, ensure: () => {}, invalidate: () => {}, refresh, follow }, item, silent };
  return { folder, refresh, follow };
};
const ok: DirState = { kind: 'ok', entries: new Map() };

describe('folder watch', () => {
  it('asks Rust in order, with a channel of its own for each call', async () => {
    const changed = vi.fn();
    const send = rustWatch(changed);
    send([{ key: 'a', path: '/a' }]);
    send([]);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    const [first, second] = invoke.mock.calls.map(([, args]) => args);
    expect([first.items.length, second.items.length]).toEqual([1, 0]);
    expect(second.onChange).not.toBe(first.onChange);
    second.onChange.onmessage('a');
    expect(changed).toHaveBeenCalledWith('a');
  });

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

  it('keeps reading the folders of servers which cannot tell, only while they are in sight', () => {
    const watch = createFolderWatch(() => {});
    const dav = shown('a', ok, null, true);
    const local = shown('b', ok);
    watch.show([dav.folder, local.folder]);
    expect(dav.follow).toHaveBeenLastCalledWith(['a']);
    expect(local.follow).not.toHaveBeenCalled();
    watch.hidden();
    expect(dav.follow).toHaveBeenLastCalledWith([]);
    watch.front();
    expect(dav.follow).toHaveBeenLastCalledWith(['a']);
    // another tab comes into view: the one left is let go
    watch.show([local.folder]);
    expect(dav.follow).toHaveBeenLastCalledWith([]);
    expect([tellsNothing({ dav: { base: 'https://h/' } }), tellsNothing({ dav: { base: 'sftp://h/' } }), tellsNothing({ dav: { base: 'smb://h/' } }), tellsNothing({})]).toEqual([true, true, false, false]);
  });

  it('keeps reading a folder of this device whose watch misses changes made elsewhere', async () => {
    const unnoticed = vi.fn(async (path: string) => path === '/m');
    const watch = createFolderWatch(() => {}, unnoticed);
    const mount = shown('m', ok);
    const home = shown('h', ok);
    watch.show([mount.folder, home.folder]);
    await vi.waitFor(() => expect(mount.follow).toHaveBeenLastCalledWith(['m']));
    expect(unnoticed.mock.calls.map(([path]) => path)).toEqual(['/m', '/h']);
    expect(home.follow).not.toHaveBeenCalled();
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
