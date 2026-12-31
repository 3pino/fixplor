import { describe, expect, it, vi } from 'vitest';
import { appIconKey, cachedAppIcon, hasAppIcon, requestAppIcon } from './appIcons';
import { fakeApi, file } from './test-support/fakes';
import type { ExplorerApi } from './types';

/** 答えを手で返す置き場所 */
function held(): { api: ExplorerApi; asked: string[]; answer(path: string, url: string | null): Promise<void> } {
  const api = fakeApi([]);
  const asked: string[] = [];
  const waiting = new Map<string, (url: string | null) => void>();
  api.appIcon = (path) => {
    asked.push(path);
    return new Promise((done) => waiting.set(path, done));
  };
  return {
    api,
    asked,
    async answer(path, url) {
      waiting.get(path)!(url);
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

describe('アプリのアイコンの読み込み', () => {
  it('アプリのファイルだけが対象。ゴミ箱の中と、読むと受け取りが始まるファイルは読まない', () => {
    for (const name of ['a.exe', 'A.LNK', 'b.apk', 'c.AppImage', 'd.desktop']) expect(hasAppIcon(file(name))).toBe(true);
    for (const name of ['a.msi', 'b.txt', 'apk', 'c.exe.bak']) expect(hasAppIcon(file(name))).toBe(false);
    expect(hasAppIcon({ ...file('a.exe'), kind: 'dir' })).toBe(false);
    expect(hasAppIcon({ ...file('a.lnk'), iconKind: 'dir' })).toBe(false);
    expect(hasAppIcon({ ...file('a.exe'), onlineOnly: true })).toBe(false);
  });

  it('同時に読むのは 4 つまで。順番を待つ間に取り消したものは読まない。同じファイルは 1 回だけ読む', async () => {
    const { api, asked, answer } = held();
    const got: (string | null)[] = [];
    const names = ['1.exe', '2.exe', '3.exe', '4.exe', '5.exe', '6.exe'];
    const cancel = names.map((n) => requestAppIcon(api, appIconKey(file(n)), n, (u) => got.push(u)));
    requestAppIcon(api, appIconKey(file('1.exe')), '1.exe', (u) => got.push(u));
    expect(asked).toEqual(['1.exe', '2.exe', '3.exe', '4.exe']);
    cancel[4]();
    await answer('1.exe', 'data:one');
    expect(asked).toEqual(['1.exe', '2.exe', '3.exe', '4.exe', '6.exe']);
    expect(got).toEqual(['data:one', 'data:one']);
    expect(cachedAppIcon(api, appIconKey(file('1.exe')))).toBe('data:one');
    for (const n of ['2.exe', '3.exe', '4.exe', '6.exe']) await answer(n, null);
    // アイコンが無いことも覚える
    expect(cachedAppIcon(api, appIconKey(file('2.exe')))).toBeNull();
    // 置き場所が違えば、別のファイル
    expect(cachedAppIcon(held().api, appIconKey(file('1.exe')))).toBeUndefined();
  });

  it('読めなかったものは覚えない', async () => {
    const api = fakeApi([]);
    api.appIcon = vi.fn(async () => {
      throw new Error('gone');
    });
    const tell = vi.fn();
    requestAppIcon(api, 'x', 'x.exe', tell);
    await vi.waitFor(() => expect(tell).toHaveBeenCalledWith(null));
    expect(cachedAppIcon(api, 'x')).toBeUndefined();
  });
});
