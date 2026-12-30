import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const calls: [string, unknown][] = [];
  /** 答えを手で返すコマンド */
  const held: { cmd: string; resolve: (value: unknown) => void; reject: (e: unknown) => void }[] = [];
  const events: ((ev: { payload: unknown }) => void)[] = [];
  return { calls, held, events, unlistened: 0 };
});
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args: unknown) => {
    fake.calls.push([cmd, args]);
    return new Promise((resolve, reject) => fake.held.push({ cmd, resolve, reject }));
  },
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (_name: string, handler: (ev: { payload: unknown }) => void) => {
    fake.events.push(handler);
    return () => fake.unlistened++;
  },
}));

import { createNetworkJumpIndex } from './networkJumpIndex';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const commands = (): string[] => fake.calls.map(([cmd]) => cmd);
const target = { id: 'web', url: 'https://nas.example/dav/', held: false, share: null };
const config = { server: 'http://100.1.2.3:8100', rebuild: 'on' } as const;

beforeEach(() => {
  fake.calls.length = 0;
  fake.held.length = 0;
  fake.events.length = 0;
  fake.unlistened = 0;
});

describe('ネットワークのインデックスへの依頼', () => {
  it('依頼は 1 つずつ順に送り、前の失敗で止まらない', async () => {
    const index = createNetworkJumpIndex();
    index.forget('web');
    index.sync([target], config);
    index.refresh();
    index.refresh('web');
    await flush();
    expect(commands()).toEqual(['network_index_forget']);
    fake.held[0].reject(new Error('io'));
    await flush();
    expect(fake.calls[1]).toEqual(['network_index_sync', { targets: [target], config }]);
    fake.held[1].resolve({ building: true, partial: [] });
    await flush();
    expect(index.building()).toBe(true);
    fake.held[2].resolve(null);
    await flush();
    expect(fake.calls.slice(2)).toEqual([['network_index_refresh', { place: null }], ['network_index_refresh', { place: 'web' }]]);
  });

  it('Rust からの知らせを伝える。探すのは、先に送った依頼の後', async () => {
    const index = createNetworkJumpIndex();
    const listener = vi.fn();
    const stop = index.subscribe(listener);
    await flush();
    fake.events[0]({ payload: { building: false, partial: ['web'] } });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(index.partial()).toEqual(['web']);

    index.unshare(target.url);
    const req = { words: ['a'], dirsOnly: false, anchors: [], places: [{ id: 'web', label: 'NAS' }], exclude: [], limit: 100 };
    const found = index.search(req, 'jump-1');
    await flush();
    expect(commands()).toEqual(['network_index_unshare']);
    fake.held[0].resolve(null);
    await flush();
    expect(fake.calls[1]).toEqual(['network_jump_search', { job: 'jump-1', req }]);
    fake.held[1].resolve({ hits: [], more: false });
    await expect(found).resolves.toEqual({ hits: [], more: false });

    stop();
    index.stop();
    expect(fake.unlistened).toBe(1);
    fake.events[0]({ payload: { building: true, partial: [] } });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
