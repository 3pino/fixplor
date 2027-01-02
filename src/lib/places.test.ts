// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkUrl, places } from './places.svelte';

describe('URL の確かめ', () => {
  it('http・https だけ。末尾の / を補い、検索語と # は除く', () => {
    expect(checkUrl('https://h.example/dav')).toEqual({ ok: true, url: 'https://h.example/dav/' });
    expect(checkUrl('  http://h:8080/a/b/?x=1#f ')).toEqual({ ok: true, url: 'http://h:8080/a/b/' });
    expect(checkUrl('https://h.example')).toEqual({ ok: true, url: 'https://h.example/' });
  });

  it('sftp:// も受ける（ポート・パスを保ち、末尾の / を補う）。ユーザー名つきは断る', () => {
    expect(checkUrl('sftp://nas.example')).toEqual({ ok: true, url: 'sftp://nas.example/' });
    expect(checkUrl('sftp://nas.example:2222/home/me')).toEqual({ ok: true, url: 'sftp://nas.example:2222/home/me/' });
    expect(checkUrl('sftp://me@nas.example/').ok).toBe(false);
  });

  it('ftp://・ftps://も受ける（ポート・パスを保ち、末尾の / を補う）。ユーザー名つきは断る', () => {
    expect(checkUrl('ftp://nas.example')).toEqual({ ok: true, url: 'ftp://nas.example/' });
    expect(checkUrl('ftp://nas.example:2121/pub')).toEqual({ ok: true, url: 'ftp://nas.example:2121/pub/' });
    expect(checkUrl('ftps://nas.example/pub')).toEqual({ ok: true, url: 'ftps://nas.example/pub/' });
    expect(checkUrl('ftp://me@nas.example/').ok).toBe(false);
  });

  it('smb:// も受ける。共有名は無くてよい', () => {
    expect(checkUrl('smb://nas/public')).toEqual({ ok: true, url: 'smb://nas/public/' });
    expect(checkUrl('smb://nas.local/public/docs')).toEqual({ ok: true, url: 'smb://nas.local/public/docs/' });
    expect(checkUrl('smb://nas')).toEqual({ ok: true, url: 'smb://nas/' });
    expect(checkUrl('smb://nas/')).toEqual({ ok: true, url: 'smb://nas/' });
    expect(checkUrl('smb://me@nas/public/').ok).toBe(false);
  });

  it('「//」の後をパスとして読む古い WebView でも、smb・sftp・ftps のホスト名を読む', () => {
    const Native = URL;
    // Chromium 130 より前の読み方: 特別でないスキームは、ホストが空で、残りがパス
    vi.stubGlobal(
      'URL',
      class {
        constructor(text: string) {
          const scheme = /^(smb|sftp|ftps):/i.exec(text)?.[1].toLowerCase();
          if (!scheme) return new Native(text);
          return { protocol: `${scheme}:`, hostname: '', host: '', username: '', password: '', pathname: text.slice(scheme.length + 1), search: '', hash: '' };
        }
      },
    );
    try {
      expect(checkUrl('smb://nas.example:14445/share')).toEqual({ ok: true, url: 'smb://nas.example:14445/share/' });
      expect(checkUrl('SFTP://nas.example/home/me')).toEqual({ ok: true, url: 'sftp://nas.example/home/me/' });
      expect(checkUrl('ftps://nas.example')).toEqual({ ok: true, url: 'ftps://nas.example/' });
      expect(checkUrl('smb://me@nas/public/').ok).toBe(false);
      expect(checkUrl('smb:///share/').ok).toBe(false);
      const added = places.add('', 'smb://nas.example:14445/share');
      expect(added.ok && added.place.name).toBe('nas.example:14445');
      if (added.ok) places.remove(added.place.id);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('空・読めない・別の種類・ホスト名なし・ユーザー名つきは理由つきで断る', () => {
    for (const bad of ['', '   ', 'not a url', 'gopher://h/', 'file:///etc', 'javascript:alert(1)', 'smb:///share/', 'https:///', 'https://u:p@h/', 'https://u@h/']) {
      const r = checkUrl(bad);
      expect(r.ok, bad).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(0);
    }
  });
});

describe('置き場所の保存', () => {
  beforeEach(() => {
    localStorage.clear();
    for (const p of [...places.list]) places.remove(p.id);
  });

  it('追加・名前と URL の変更・削除ができ、保存は再読み込みしても残る', async () => {
    const a = places.add('家', 'https://nas.example/dav');
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(places.list).toEqual([{ id: a.place.id, name: '家', url: 'https://nas.example/dav/' }]);
    const u = places.update(a.place.id, '自宅', 'http://nas.local:8080/files');
    expect(u.ok && u.place).toMatchObject({ id: a.place.id, name: '自宅', url: 'http://nas.local:8080/files/' });
    expect(JSON.parse(localStorage.getItem('fixplor.places')!)).toHaveLength(1);
    places.remove(a.place.id);
    expect(places.list).toEqual([]);
    expect(localStorage.getItem('fixplor.places')).toBe('[]');
  });

  it('名前が空なら、ホスト名を名前にする。URL が正しくなければ、保存しない', () => {
    const r = places.add('  ', 'https://nas.example:8443/dav');
    expect(r.ok && r.place.name).toBe('nas.example:8443');
    expect(places.add('x', 'nope').ok).toBe(false);
    expect(places.list).toHaveLength(1);
    expect(places.update('missing', 'x', 'https://h/').ok).toBe(false);
  });

  it('検索対象から外したことだけを、場所ごとに保存する', () => {
    const a = places.add('ホスト', 'smb://nas.example/');
    places.add('共有', 'smb://nas.example/share/folder', false);
    places.add('手動', 'https://nas.example/dav', true);
    places.reload();
    expect(places.list.map((p) => p.jumpIndex)).toEqual([undefined, false, undefined]);
    if (!a.ok) throw new Error(a.reason);
    places.update(a.place.id, a.place.name, a.place.url, false);
    places.update(a.place.id, '名前', a.place.url);
    places.reload();
    expect(places.list.map((p) => p.jumpIndex)).toEqual([false, false, undefined]);
    places.update(a.place.id, a.place.name, a.place.url, null);
    places.reload();
    expect(places.list.map((p) => p.jumpIndex)).toEqual([undefined, false, undefined]);
  });

  it('資格情報は保存しない（保存する値に、URL の名前・パスワード以外が無い）', () => {
    places.add('x', 'https://h.example/dav');
    expect(Object.keys(JSON.parse(localStorage.getItem('fixplor.places')!)[0]).sort()).toEqual(['id', 'name', 'url']);
  });
});
