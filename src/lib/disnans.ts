import { blockedView, causeView, type ConnectionView, type PinohubServer } from '@3pino/app-kit-web/pinohub';
import type { DirState } from '@3pino/explorer-kit';
import type { Creds } from './fs/creds';
import type { DavPlace } from './places.svelte';
import { toServer } from './shareTrash';

// Pinohub Share（サーバー機の共有フォルダ。SMB）を、ネットワークの場所として自動で足す。
// 接続先は、Pinohub が持つサーバーの `/disnans`（Android も PC も `plugin:pinohub|server`）。共有フォルダは、その URL と同じホストの `smb://<ホスト>/pinohub-share/`。アカウントは決まっている（ユーザー名とパスワードが `pinohub`）ので、Fixplor が入れる。
// 足した場所の id と、そのときのサーバーの URL を保存しておく。
// - このデバイスの disnans の接続先が変わったら（サーバーの移行など）、足した場所の URL も変える
// - 場所の一覧は他のデバイスとそろう（Pinohub の「アプリの設定」）。同じサーバーを別の書き方で持つデバイスが足した場所は、
//   書き換えずに使う（書き換えると、互いに書き換え続ける）
// - 利用者が足した場所を外したら、もう足さない

export const DISNANS_KEY = 'fixplor.disnans';
export const SHARE_NAME = 'Pinohub Share';
export const SHARE_HUE = 170;
/** Pinohub Share のアカウント（秘密ではない。接続できるアドレスはサーバーが限る） */
export const SHARE_USER = 'pinohub';
export const SHARE_PASSWORD = 'pinohub';
/** 決まっているアカウントを入れた URL */
export const SHARE_CRED_KEY = 'fixplor.sharecred';

type Record = { id: string; server: string };

export function readDisnansId(store: { read(key: string): string | null }): string | null {
  return parse(store.read(DISNANS_KEY))?.id ?? null;
}

/** The server's URL as last received from Pinohub: the trash API uses it from the start, also while Pinohub does not answer */
export function readShareServer(store: { read(key: string): string | null }): string | null {
  return parse(store.read(DISNANS_KEY))?.server ?? null;
}

/** `<サーバー>/disnans`。Pinohub が無い・サーバーが未設定なら null */
export function disnansUrlOf(server: Pick<PinohubServer, 'installed' | 'url'> | null | undefined): string | null {
  const url = server?.installed ? server.url.trim().replace(/\/+$/, '') : '';
  return url ? `${url}/disnans` : null;
}

/** `smb://<ホスト>/pinohub-share/`。ホストが読めなければ null */
export function shareUrlOf(server: string | null | undefined): string | null {
  const root = smbUrlOf(server);
  return root ? `${root}pinohub-share/` : null;
}

/** A place on Pinohub Share: its folder there (empty at the top). `roots` are the addresses of the share. null: elsewhere */
export function shareFolderOf(url: string, roots: readonly (string | null | undefined)[]): string | null {
  const root = roots.find((r): r is string => !!r && url.startsWith(r));
  if (!root) return null;
  const decode = (part: string): string => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  };
  return url.slice(root.length).split('/').filter(Boolean).map(decode).join('/');
}

/**
 * Where the server gives the thumbnail of a file of Pinohub Share (`path` under the place at `base`), so that the file
 * is not read over SMB; null for a file elsewhere. `server` is the server's `/disnans` URL, `roots` the addresses of
 * the share
 */
export function shareThumbUrl(server: string | null, roots: readonly (string | null | undefined)[], base: string, path: string): string | null {
  if (!server) return null;
  let inShare = shareFolderOf(base, roots);
  if (inShare !== null) {
    inShare = inShare ? `${inShare}/${path}` : path;
  } else {
    // `base` may list the shares of the host (the file server's place), with this share as one of its folders
    const [share, ...rest] = path.split('/');
    if (!roots.includes(`${base}${share}/`)) return null;
    inShare = rest.join('/');
  }
  // The two folders which the server knows. To it, `attachments` and `.trash` are not folders of `public/`
  const [top, second] = inShare.split('/');
  const inPublic = top === 'public' && second !== undefined && second !== 'attachments' && second.toLowerCase() !== '.trash';
  if (!inPublic && top !== 'disnans-attachments') return null;
  return `${server}/api/shared/${toServer(inShare).split('/').map(encodeURIComponent).join('/')}?thumb=1`;
}

/**
 * Pinohub Share に、決まっているアカウントを入れる。前に入れたアカウントは一度だけ置き換え、そのあと利用者が入れ直したものは変えない。
 * URL が変わったときと、消されているときは入れ直す
 */
export async function ensureShareCred(
  creds: Pick<Creds, 'info' | 'set'>,
  place: { id: string; url: string },
  store: { read(key: string): string | null; write(key: string, value: string): void },
): Promise<void> {
  try {
    if (store.read(SHARE_CRED_KEY) === place.url && (await creds.info(place.id))) return;
    await creds.set(place.id, place.url, SHARE_USER, SHARE_PASSWORD);
    store.write(SHARE_CRED_KEY, place.url);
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

/** A Pinohub Share of some server, in the form it is added now */
function isShareUrl(url: string): boolean {
  return /^smb:\/\/[^/]+\/pinohub-share\/$/.test(url);
}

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
      // The address is written again only when this device's server changed
      if (rec.server !== server) {
        if (!places.update(p.id, p.name, url, p.jumpIndex).ok) return null;
        store.write(DISNANS_KEY, JSON.stringify({ id: p.id, server }));
      }
      return p.id;
    }
  }
  // 利用者が同じ URL を先に足していれば、それを使う。他のデバイスが足したものも使う
  const same = places.list.find((p) => p.url === url) ?? places.list.find((p) => p.name === SHARE_NAME && isShareUrl(p.url));
  const id = same?.id ?? (() => {
    const r = places.add(SHARE_NAME, url);
    return r.ok ? r.place.id : null;
  })();
  if (id) store.write(DISNANS_KEY, JSON.stringify({ id, server }));
  return id;
}

/**
 * What stands in place of the listing of one of the two places added from Pinohub (null: the listing). What was read
 * stays. Before Pinohub's first answer nothing is in the way, so a place that can be reached is never held back
 */
export function pinohubCover(server: PinohubServer | null, listing: DirState | undefined, android?: boolean): ConnectionView | null {
  if (!server || listing?.kind === 'ok') return null;
  // A failed read says why only when Pinohub knows the cause
  return blockedView(server, android) ?? (listing?.kind === 'error' ? causeView(server, android) : null);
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

/** The saved file server place: its id, and the address it was given (null without one) */
export function readFileServer(store: { read(key: string): string | null }): { id: string; url: string | null } | null {
  const rec = parse(store.read(FILE_SERVER_KEY));
  return rec && { id: rec.id, url: smbUrlOf(rec.server) };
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
    // The same address under another id: the list was taken from the settings file (after a reinstall)
    const p = places.get(rec.id) ?? places.list.find((x) => x.url === smbUrlOf(rec.server));
    if (!p) return null;
    if (rec.server !== server || p.id !== rec.id) {
      if (p.url !== url) places.update(p.id, p.name, url, p.jumpIndex);
      store.write(FILE_SERVER_KEY, JSON.stringify({ id: p.id, server }));
    }
    return p.id;
  }
  // 利用者が同じ URL を先に足していれば、それを使う。他のデバイスが足したものも使う
  const same = places.list.find((p) => p.url === url) ?? places.list.find((p) => p.name === FILE_SERVER_NAME && /^smb:\/\/[^/]+\/$/.test(p.url));
  const id = same?.id ?? (() => {
    const r = places.add(FILE_SERVER_NAME, url);
    return r.ok ? r.place.id : null;
  })();
  if (id) store.write(FILE_SERVER_KEY, JSON.stringify({ id, server }));
  return id;
}
