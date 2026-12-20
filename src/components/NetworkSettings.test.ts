// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import NetworkSettings from './NetworkSettings.svelte';
import { places } from '../lib/places.svelte';

let app: ReturnType<typeof mount> | undefined;
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

const onadd = vi.fn();
const onedit = vi.fn();
const onremove = vi.fn();
const onopen = vi.fn();

const text = (sel: string): string[] => [...document.querySelectorAll(sel)].map((e) => e.textContent?.trim() ?? '');
const names = (): string[] => places.list.map((p) => p.name);

async function show(): Promise<void> {
  app = mount(NetworkSettings, { target: document.body, props: { onadd, onedit, onremove, onopen } });
  await settle();
}

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  for (const p of [...places.list]) places.remove(p.id);
  for (const f of [onadd, onedit, onremove, onopen]) f.mockClear();
});
afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
});

describe('設定の「ネットワークの場所」', () => {
  it('場所が無ければ、空の案内と「場所を追加」だけ。追加を押すと onadd', async () => {
    await show();
    expect(document.body.textContent).toContain('ネットワークの場所はまだありません');
    document.querySelector<HTMLButtonElement>('.network-add')!.click();
    expect(onadd).toHaveBeenCalledTimes(1);
  });

  it('lists each network place by name without its URL', async () => {
    places.add('自宅', 'https://nas.example/dav');
    await show();
    expect(text('.network-row .setting-row-name')).toEqual(['自宅']);
    expect(document.body.textContent).not.toContain('https://nas.example/dav/');
    expect(document.querySelector('[role="switch"]')).toBeNull();
  });

  it('編集・外すは、その場所を渡して本体へ頼む', async () => {
    const a = places.add('自宅', 'https://nas.example/dav');
    if (!a.ok) throw new Error('追加できません');
    await show();
    document.querySelector<HTMLButtonElement>('.network-edit')!.click();
    document.querySelector<HTMLButtonElement>('.network-remove')!.click();
    expect(onedit).toHaveBeenCalledWith(a.place);
    expect(onremove).toHaveBeenCalledWith(a.place);
  });

  it('「新しいタブで開く」は、その場所を渡して本体へ頼む', async () => {
    const a = places.add('自宅', 'https://nas.example/dav');
    if (!a.ok) throw new Error('追加できません');
    await show();
    document.querySelector<HTMLButtonElement>('.network-open')!.click();
    expect(onopen).toHaveBeenCalledWith(a.place);
  });

  it('並べ替えると、場所の並びが変わって保存される', async () => {
    for (const n of ['A', 'B', 'C']) places.add(n, `https://${n.toLowerCase()}.example/`);
    await show();
    const [a] = places.list;
    places.move(a.id, 2);
    await settle();
    expect(names()).toEqual(['B', 'C', 'A']);
    expect(JSON.parse(localStorage.getItem('fixplor.places')!).map((p: { name: string }) => p.name)).toEqual(['B', 'C', 'A']);
    expect(text('.network-row .setting-row-name')).toEqual(['B', 'C', 'A']);
  });
});

describe('場所の並べ替え（places.move）', () => {
  it('動かしたあとの位置へ。範囲の外は端に丸め、同じ位置・知らない id は何もしない', () => {
    for (const n of ['A', 'B', 'C']) places.add(n, `https://${n.toLowerCase()}.example/`);
    const [a, b, c] = places.list;
    places.move(c.id, 0);
    expect(names()).toEqual(['C', 'A', 'B']);
    places.move(c.id, 0);
    places.move('none', 1);
    expect(names()).toEqual(['C', 'A', 'B']);
    places.move(c.id, 99);
    expect(names()).toEqual(['A', 'B', 'C']);
    places.move(a.id, -5);
    expect(names()).toEqual(['A', 'B', 'C']);
    expect(b.name).toBe('B');
  });
});
