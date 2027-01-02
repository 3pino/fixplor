import { read, write } from './settings.svelte';

/** `jumpIndex`: ジャンプの検索対象にするか。無ければ対象（利用者が外したときに false を残す） */
export type DavPlace = { id: string; name: string; url: string; jumpIndex?: boolean };

const KEY = 'fixplor.places';

const PROTOCOLS = ['http:', 'https:', 'sftp:', 'ftp:', 'ftps:', 'smb:'];

export type UrlCheck = { ok: true; url: string } | { ok: false; reason: string };

/** 末尾に / を付け、? と # は落とす */
export function checkUrl(raw: string): UrlCheck {
  const text = raw.trim();
  if (text === '') return { ok: false, reason: 'URL を入力してください' };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, reason: '非対応のネットワークドライブ形式です' };
  }
  if (!PROTOCOLS.includes(u.protocol)) return { ok: false, reason: '対応していない URL です' };
  // 古い Android の WebView（Chromium 130 より前）は、smb: などの「//」の後をホスト名ではなくパスとして読む。http: として読んで組み立てる
  const scheme = u.hostname === '' && /^(smb|sftp|ftps):\/\/[^/]/i.test(text) ? u.protocol : null;
  if (scheme) {
    try {
      u = new URL(`http:${text.slice(scheme.length)}`);
    } catch {
      return { ok: false, reason: '非対応のネットワークドライブ形式です' };
    }
  }
  if (u.hostname === '') return { ok: false, reason: 'URL にホスト名がありません' };
  if (u.username !== '' || u.password !== '') return { ok: false, reason: 'URL にユーザー名・パスワードは書けません' };
  u.search = '';
  u.hash = '';
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return { ok: true, url: scheme ? `${scheme}//${u.host}${u.pathname}` : u.toString() };
}

/** `checkUrl` を通った URL のホスト名（ポートを含む） */
const hostOf = (url: string): string => new URL(url).host || url.split('/')[2];

const indexSetting = (enabled: unknown): Pick<DavPlace, 'jumpIndex'> => (typeof enabled === 'boolean' ? { jumpIndex: enabled } : {});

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
      return c.ok && p.name.trim() !== '' ? [{ id: p.id, name: p.name, url: c.url, ...indexSetting(p.jumpIndex) }] : [];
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

  /** 名前が空なら、URL のホスト名を名前にする */
  add(name: string, rawUrl: string, jumpIndex = true): { ok: true; place: DavPlace } | { ok: false; reason: string } {
    const c = checkUrl(rawUrl);
    if (!c.ok) return c;
    const place: DavPlace = { id: newId(), name: name.trim() || hostOf(c.url), url: c.url, ...indexSetting(jumpIndex ? undefined : false) };
    this.save([...this.list, place]);
    return { ok: true, place };
  }

  /** 検索設定の null は既定に戻す。省略した場合、URL が同じなら前の設定を保つ */
  update(id: string, name: string, rawUrl: string, jumpIndex?: boolean | null): { ok: true; place: DavPlace } | { ok: false; reason: string } {
    const old = this.get(id);
    if (!old) return { ok: false, reason: 'ドライブが見つかりません' };
    const c = checkUrl(rawUrl);
    if (!c.ok) return c;
    const place: DavPlace = { id, name: name.trim() || hostOf(c.url), url: c.url, ...indexSetting(jumpIndex === undefined && old.url === c.url ? old.jumpIndex : jumpIndex) };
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
