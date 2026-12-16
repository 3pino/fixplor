import { read, write } from './settings.svelte';

// 追加したネットワークの置き場所（WebDAV・SFTP・FTP・SMB）。名前・URL・検索の設定を各デバイスに保存する（資格情報は別に保管する）。
// 置き場所を消しても、サーバーのファイルは消えない（一覧から外すだけ）。

export type DavPlace = { id: string; name: string; url: string; jumpIndex?: true };

const KEY = 'fixplor.places';

const PROTOCOLS = ['http:', 'https:', 'sftp:', 'ftp:', 'ftps:', 'smb:'];

export type UrlCheck = { ok: true; url: string } | { ok: false; reason: string };

/** 利用者が打った URL を確認して、正しい形（末尾の / つき・検索語と # なし）にする */
export function checkUrl(raw: string): UrlCheck {
  const text = raw.trim();
  if (text === '') return { ok: false, reason: 'URL を入力してください' };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, reason: 'URL を読めません（https://…、sftp://…、ftp://…、smb://… の形で入力してください）' };
  }
  if (!PROTOCOLS.includes(u.protocol)) return { ok: false, reason: 'URL は http://・https://・sftp://・ftp://・ftps://・smb:// で始めてください' };
  if (u.hostname === '') return { ok: false, reason: 'URL にホスト名がありません' };
  if (u.username !== '' || u.password !== '') return { ok: false, reason: 'URL にユーザー名・パスワードは書けません' };
  u.search = '';
  u.hash = '';
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return { ok: true, url: u.toString() };
}

/** SMB は共有名のある URL に限る。サーバーの共有一覧からは走査しない。 */
export function canIndexPlace(raw: string): boolean {
  const c = checkUrl(raw);
  if (!c.ok) return false;
  const u = new URL(c.url);
  return u.protocol !== 'smb:' || u.pathname.split('/').some(Boolean);
}

const indexSetting = (enabled: boolean, url: string): Pick<DavPlace, 'jumpIndex'> => (enabled && canIndexPlace(url) ? { jumpIndex: true } : {});

function load(): DavPlace[] {
  const raw = read(KEY);
  if (raw === null) return [];
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.flatMap((x): DavPlace[] => {
      const p = x as Partial<DavPlace> | null;
      if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || typeof p.url !== 'string') return [];
      const c = checkUrl(p.url);
      return c.ok && p.name.trim() !== '' ? [{ id: p.id, name: p.name, url: c.url, ...indexSetting(p.jumpIndex === true, c.url) }] : [];
    });
  } catch {
    return [];
  }
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

class Places {
  list = $state.raw<DavPlace[]>(load());

  /** 保存した値を読み直す（JSONC 設定ファイルの読み込み後・試験用） */
  reload(): void {
    this.list = load();
  }

  private save(next: DavPlace[]): void {
    this.list = next;
    write(KEY, JSON.stringify(next));
  }

  get(id: string): DavPlace | undefined {
    return this.list.find((p) => p.id === id);
  }

  /** 追加する。名前が空なら、URL のホスト名を名前にする。URL が正しくなければ理由を返す */
  add(name: string, rawUrl: string, jumpIndex = false): { ok: true; place: DavPlace } | { ok: false; reason: string } {
    const c = checkUrl(rawUrl);
    if (!c.ok) return c;
    const place: DavPlace = { id: newId(), name: name.trim() || new URL(c.url).host, url: c.url, ...indexSetting(jumpIndex, c.url) };
    this.save([...this.list, place]);
    return { ok: true, place };
  }

  update(id: string, name: string, rawUrl: string, jumpIndex?: boolean): { ok: true; place: DavPlace } | { ok: false; reason: string } {
    const old = this.get(id);
    if (!old) return { ok: false, reason: '置き場所が見つかりません' };
    const c = checkUrl(rawUrl);
    if (!c.ok) return c;
    const place: DavPlace = { id, name: name.trim() || new URL(c.url).host, url: c.url, ...indexSetting(jumpIndex ?? (old.jumpIndex === true && old.url === c.url), c.url) };
    this.save(this.list.map((p) => (p.id === id ? place : p)));
    return { ok: true, place };
  }

  remove(id: string): void {
    this.save(this.list.filter((p) => p.id !== id));
  }

  move(id: string, toIndex: number): void {
    const from = this.list.findIndex((p) => p.id === id);
    if (from < 0) return;
    const to = Math.max(0, Math.min(this.list.length - 1, toIndex));
    if (to === from) return;
    const next = [...this.list];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    this.save(next);
  }
}

export const places = new Places();
