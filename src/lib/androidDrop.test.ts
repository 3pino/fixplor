import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addPluginListener, invoke } from '@tauri-apps/api/core';
import { createAndroidOsDrop } from './androidDrop';

vi.mock('@tauri-apps/api/core', () => ({
  addPluginListener: vi.fn(),
  invoke: vi.fn(),
}));

describe('createAndroidOsDrop', () => {
  beforeEach(() => {
    vi.mocked(addPluginListener).mockReset();
    vi.mocked(invoke).mockReset();
  });

  it('forwards hover events with CSS pixel positions and unregisters cleanly', async () => {
    const unregister = vi.fn(async () => {});
    let emit!: (p: unknown) => void;
    vi.mocked(addPluginListener).mockImplementationOnce(async (_plugin, _event, cb) => {
      emit = cb;
      return { unregister } as never;
    });
    const drop = createAndroidOsDrop();
    const received: unknown[] = [];
    const off = await drop.listenNative((ev) => received.push(ev));

    emit({ type: 'enter', x: 120, y: 240 });
    emit({ type: 'over', x: 130, y: 250, own: true, dragId: 'own-7' });
    emit({ type: 'leave' });
    emit({ type: 'unknown', x: 0, y: 0 });

    expect(drop.nativePaths).toBe(true);
    expect(addPluginListener).toHaveBeenCalledWith('fixplor-storage', 'dnd-hover', expect.any(Function));
    expect(received).toEqual([
      { type: 'enter', paths: [], position: { x: 120, y: 240 } },
      { type: 'over', paths: [], position: { x: 130, y: 250 }, own: true, dragId: 'own-7' },
      { type: 'leave', paths: [], position: null },
    ]);

    off();
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  it('forwards own-drop events and unregisters cleanly', async () => {
    const unregister = vi.fn(async () => {});
    let emit!: (p: unknown) => void;
    vi.mocked(addPluginListener).mockImplementationOnce(async (_plugin, _event, cb) => {
      emit = cb;
      return { unregister } as never;
    });
    const drop = createAndroidOsDrop();
    const received: unknown[] = [];
    const off = await drop.listenOwnDrop!((ev) => received.push(ev));

    emit({ dragId: 'own-9', x: 55, y: 66 });
    emit({ x: 10, y: 20 });
    expect(addPluginListener).toHaveBeenCalledWith('fixplor-storage', 'dnd-own-drop', expect.any(Function));
    expect(received).toEqual([{ dragId: 'own-9', position: { x: 55, y: 66 } }]);

    off();
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  it('forwards drop events, maps staged entries with nativePath, rejects JS read(), and releases session', async () => {
    const unregister = vi.fn(async () => {});
    let emit!: (p: unknown) => void;
    vi.mocked(addPluginListener).mockImplementationOnce(async (_plugin, _event, cb) => {
      emit = cb;
      return { unregister } as never;
    });
    const drop = createAndroidOsDrop();
    const received: unknown[] = [];
    const off = await drop.listen((ev) => received.push(ev));

    emit({ id: 3, x: 40, y: 80 });
    emit({ error: 'この項目は受け取れません', x: 10, y: 20 });
    expect(received).toEqual([
      { id: 3, error: null, position: { x: 40, y: 80 } },
      { id: null, error: 'この項目は受け取れません', position: { x: 10, y: 20 } },
    ]);

    vi.mocked(invoke).mockResolvedValueOnce({
      entries: [{ rel: 'photo.jpg', size: 1234, stagedPath: '/data/user/0/dev.fixplor.app/cache/dnd-inbox/3/0/photo.jpg' }],
      skipped: ['bad'],
    });
    const res = await drop.entries(3);
    expect(invoke).toHaveBeenCalledWith('plugin:fixplor-storage|dnd_entries', { id: 3 });
    expect(res.skipped).toEqual(['bad']);
    expect(res.entries).toHaveLength(1);
    const first = res.entries[0];
    expect(first.dir).toBe(false);
    if (!first.dir) {
      expect(first.nativePath).toBe('/data/user/0/dev.fixplor.app/cache/dnd-inbox/3/0/photo.jpg');
      await expect(first.read()).rejects.toThrow();
    }

    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    await drop.release(3);
    expect(invoke).toHaveBeenCalledWith('plugin:fixplor-storage|dnd_release', { id: 3 });

    off();
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});
