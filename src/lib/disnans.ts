import type { Creds } from './fs/creds';
import type { DavPlace } from './places.svelte';

// Pinohub Share（サーバー機の共有フォルダ。SMB）を、ネットワークの場所として自動で足す。
// 接続先は、pinohub が持つサーバーの `/disnans`（Android も PC も、`plugin:pinohub|server`）。PC で pinohub に無ければ、前の disnans のアプリが保存したサーバーの URL（Rust の disnans_server）。共有フォルダは、その URL と同じホストの `smb://<ホスト>/pinohub-share/`。資格情報は共有のアカウントで、初めて開くときに利用者が入れる。
// 前の URL（WebDAV・`disnans` 共有）で保存した場所は、id を変えずにこの URL に書き換える。
// 足した場所の id と、そのときのサーバーの URL を保存しておく。
// - disnans の接続先が変わったら（サーバーの移行など）、足した場所の URL も変える
// - 利用者が足した場所を外したら、もう足さない

export const DISNANS_KEY = 'fixplor.disnans';
export const SHARE_NAME = 'Pinohub Share';
export const SHARE_HUE = 170;
/** 前に自動で付けていた名前（自動で足した場所がこの名前のままなら、付け直す） */
const OLD_SHARE_NAMES = ['disnans', 'Disnans'];

type Record = { id: string; server: string };

/** pinohub が答えるサーバー（tauri-plugin-pinohub の `plugin:pinohub|server`。使うのはこれだけ） */
export type PinohubServer = { installed: boolean; url: string };

/** 保存してある Pinohub Share の場所の id（無ければ null） */
export function readDisnansId(store: { read(key: string): string | null }): string | null {
  return parse(store.read(DISNANS_KEY))?.id ?? null;
}

/** pinohub のサーバーから、disnans のサーバーの URL（`<サーバー>/disnans`）。pinohub が無い・サーバーが未設定なら null */
export function disnansUrlOf(server: PinohubServer | null | undefined): string | null {
  const url = server?.installed ? server.url.trim().replace(/\/+$/, '') : '';
  return url ? `${url}/disnans` : null;
}

/** サーバーの URL から、共有フォルダの URL（`smb://<ホスト>/pinohub-share/`）を作る。ホストが読めなければ null */
export function shareUrlOf(server: string | null | undefined): string | null {
  const root = smbUrlOf(server);
  return root ? `${root}pinohub-share/` : null;
}

/**
 * 同じホストの共有の名前が変わったら、入れた資格情報を新しい URL に移す（同じアカウント）。
 * 移せなければ、開いたときに認証の案内が出る
 */
export async function keepShareCred(creds: Pick<Creds, 'all' | 'set'>, place: { id: string; url: string }, before: string): Promise<void> {
  if (before === place.url || !before.startsWith('smb://') || smbUrlOf(before) !== smbUrlOf(place.url)) return;
  try {
    const [c] = await creds.all([place.id]);
    if (c && c.base === before) await creds.set(place.id, place.url, c.user, c.password, c.key);
  } catch {
    // 保管先が使えないときは、開いたときに案内が出る
  }
}

function parse(raw: string | null): Record | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as Partial<Record> | null;
    return r && typeof r.id === 'string' && typeof r.server === 'string' ? { id: r.id, server: r.server } : null;
  } catch {
    return null;
  }
}

export type PlaceList = {
  list: readonly DavPlace[];
  get(id: string): DavPlace | undefined;
  add(name: string, url: string): { ok: true; place: DavPlace } | { ok: false; reason: string };
  update(id: string, name: string, url: string, jumpIndex?: boolean): { ok: true; place: DavPlace } | { ok: false; reason: string };
};

/**
 * Pinohub Share を、ネットワークの場所に揃える。足した（または前から足してある）場所の id を返す。
 * アプリ側で固定して管理するため、消えていても接続先があれば付け直す。接続先が無いときは null
 */
export function syncDisnansPlace(server: string | null, places: PlaceList, store: { read(key: string): string | null; write(key: string, value: string): void }): string | null {
  const url = shareUrlOf(server);
  if (!url || !server) return null;
  const rec = parse(store.read(DISNANS_KEY));
  if (rec) {
    const p = places.get(rec.id);
    if (p) {
      const name = OLD_SHARE_NAMES.includes(p.name) ? SHARE_NAME : p.name;
      if (rec.server !== server || name !== p.name || p.url !== url) {
        if (!places.update(p.id, name, url, p.jumpIndex).ok) return null;
        store.write(DISNANS_KEY, JSON.stringify({ id: p.id, server }));
      }
      return p.id;
    }
  }
  // 利用者が同じ URL を先に足していれば、それを使う
  const same = places.list.find((p) => p.url === url);
  const id = same?.id ?? (() => {
    const r = places.add(SHARE_NAME, url);
    return r.ok ? r.place.id : null;
  })();
  if (id) store.write(DISNANS_KEY, JSON.stringify({ id, server }));
  return id;
}

// 3pino Works のサーバー機の SMB（ファイルサーバー）を、ネットワークの場所として足す。
// 巨大なファイルや大量のファイルは、Pinohub Share ではなく、同じ機械の他の共有に置く。
// 接続先は、サーバーの URL と同じホストの `smb://<ホスト>/`（共有の一覧が開く）。資格情報は共有のアカウント 1 組で、初めて開くときに利用者が入れる。
// 足した場所の id と、そのときのサーバーを保存しておく。
// - サーバーのホストが変わったら（サーバーの移行など）、足した場所の URL も変える
// - 利用者が足した場所を外したら、もう足さない（Pinohub Share の場所と違い、固定にはしない）

export const FILE_SERVER_KEY = 'fixplor.fileserver';
export const FILE_SERVER_NAME = 'ファイルサーバー';

/** サーバーの URL から、SMB の接続先（`smb://<ホスト>/`）。ホストが読めなければ null */
export function smbUrlOf(server: string | null | undefined): string | null {
  if (!server) return null;
  try {
    const host = new URL(server.trim()).hostname;
    return host ? `smb://${host}/` : null;
  } catch {
    return null;
  }
}

/** 保存してあるファイルサーバーの場所の id（無ければ null） */
export function readFileServerId(store: { read(key: string): string | null }): string | null {
  return parse(store.read(FILE_SERVER_KEY))?.id ?? null;
}

/**
 * サーバー機の SMB を、ネットワークの場所に揃える。足した（または前から足してある）場所の id を返す。
 * 初めてだけ足し、利用者が外したあとは足さない。接続先が無いときは null
 */
export function syncFileServerPlace(server: string | null, places: PlaceList, store: { read(key: string): string | null; write(key: string, value: string): void }): string | null {
  const url = smbUrlOf(server);
  if (!url || !server) return null;
  const rec = parse(store.read(FILE_SERVER_KEY));
  if (rec) {
    const p = places.get(rec.id);
    if (!p) return null;
    if (rec.server !== server) {
      if (p.url !== url) places.update(p.id, p.name, url);
      store.write(FILE_SERVER_KEY, JSON.stringify({ id: p.id, server }));
    }
    return p.id;
  }
  // 利用者が同じ URL を先に足していれば、それを使う
  const same = places.list.find((p) => p.url === url);
  const id = same?.id ?? (() => {
    const r = places.add(FILE_SERVER_NAME, url);
    return r.ok ? r.place.id : null;
  })();
  if (id) store.write(FILE_SERVER_KEY, JSON.stringify({ id, server }));
  return id;
}
