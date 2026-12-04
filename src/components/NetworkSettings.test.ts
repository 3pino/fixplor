// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import NetworkSettings from './NetworkSettings.svelte';
import { places } from '../lib/places.svelte';
import { FsError } from '../lib/fs/types';
import type { CredSecret } from '../lib/fs/creds';

let app: ReturnType<typeof mount> | undefined;
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

const SECRETS: CredSecret[] = [];
const all = vi.fn(async (ids: string[]): Promise<CredSecret[]> => SECRETS.filter((s) => ids.includes(s.place)));
const onadd = vi.fn();
const onedit = vi.fn();
const onremove = vi.fn();
const onopen = vi.fn();

const ids = (): string[] => places.list.map((p) => p.id);
const text = (sel: string): string[] => [...document.querySelectorAll(sel)].map((e) => e.textContent?.trim() ?? '');
const names = (): string[] => places.list.map((p) => p.name);

async function show(): Promise<void> {
  app = mount(NetworkSettings, { target: document.body, props: { creds: { all }, onadd, onedit, onremove, onopen } });
  await settle();
}

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  for (const p of [...places.list]) places.remove(p.id);
  SECRETS.length = 0;
  all.mockClear();
  onadd.mockClear();
  onedit.mockClear();
  onremove.mockClear();
  onopen.mockClear();
});
afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
});

describe('設定の「ネットワークの場所」', () => {
  it('場所が無ければ、空の案内と「場所を追加」だけ。追加を押すと onadd', async () => {
    await show();
    expect(document.body.textContent).toContain('ネットワークの場所はまだありません');
    expect(all).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('.network-add')!.click();
    expect(onadd).toHaveBeenCalledTimes(1);
  });

  it('場所ごとに、名前・URL・ユーザー名を出す。認証の無い場所は「認証なし」。パスワードは初め伏せ字', async () => {
    const a = places.add('自宅', 'https://nas.example/dav');
    const b = places.add('公開', 'ftp://ftp.example/pub');
    if (!a.ok || !b.ok) throw new Error('追加できません');
    SECRETS.push({ place: a.place.id, base: a.place.url, user: 'taro', password: 'secret', key: null });
    await show();
    expect(all).toHaveBeenCalledWith(ids());
    expect(text('.network-user')).toEqual(['taro', '認証なし']);
    expect(text('.network-password')).toEqual(['••••••••']);
    expect(document.body.textContent).not.toContain('secret');
    expect(document.body.textContent).toContain('https://nas.example/dav/');
  });

  it('「表示」を切り替えると、全部の場所のパスワードと秘密鍵が一括で見える。もう一度で伏せ字に戻る', async () => {
    const a = places.add('自宅', 'https://nas.example/dav');
    const b = places.add('ssh', 'sftp://h.example/');
    if (!a.ok || !b.ok) throw new Error('追加できません');
    SECRETS.push(
      { place: a.place.id, base: a.place.url, user: 'taro', password: 'secret', key: null },
      { place: b.place.id, base: b.place.url, user: 'jiro', password: '', key: 'KEY-BODY\n' },
    );
    await show();
    const sw = document.querySelector<HTMLElement>('[role="switch"][aria-label="パスワード・秘密鍵を表示"]')!;
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(document.body.textContent).not.toContain('KEY-BODY');
    sw.click();
    await settle();
    expect(text('.network-password')).toEqual(['secret', '（なし）']);
    expect(document.querySelector('.network-key')!.textContent).toContain('KEY-BODY');
    // 鍵があるときの「パスワード」は、鍵のパスフレーズ
    expect(text('.network-cred dt')).toContain('パスフレーズ');
    sw.click();
    await settle();
    expect(text('.network-password')).toEqual(['••••••••', '（なし）']);
    expect(document.body.textContent).not.toContain('KEY-BODY');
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

  it('「新しいタブで開く」: 保存してあるフォルダ（この場所）を渡して本体へ頃む', async () => {
    const a = places.add('自宅', 'https://nas.example/dav');
    if (!a.ok) throw new Error('追加できません');
    await show();
    document.querySelector<HTMLButtonElement>('.network-open')!.click();
    expect(onopen).toHaveBeenCalledWith(a.place);
  });

  it('並べ替えると、場所の並びが変わって保存される（左の欄もこの順）', async () => {
    for (const n of ['A', 'B', 'C']) places.add(n, `https://${n.toLowerCase()}.example/`);
    await show();
    const [a] = places.list;
    places.move(a.id, 2);
    await settle();
    expect(names()).toEqual(['B', 'C', 'A']);
    expect(JSON.parse(localStorage.getItem('fixplor.places')!).map((p: { name: string }) => p.name)).toEqual(['B', 'C', 'A']);
    expect(text('.network-row .setting-row-name')).toEqual(['B', 'C', 'A']);
  });

  it('認証情報を読めなかったら、理由を出す（一覧は出したまま）', async () => {
    places.add('自宅', 'https://nas.example/dav');
    all.mockRejectedValueOnce(new FsError('keychain', '認証情報の保管先が使えません: 試験'));
    await show();
    expect(document.body.textContent).toContain('認証情報を読めません: 認証情報の保管先が使えません: 試験');
    expect(text('.network-row .setting-row-name')).toEqual(['自宅']);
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
