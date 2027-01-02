// Pinohub Share のゴミ箱。ファイルは SMB で扱い、ゴミ箱の操作だけサーバーの API を使う（Rust の share_trash）。
// SMB のパスは共有の直下から（`public/…`・`disnans-attachments/…`）、サーバーのパスは `public/` からで、添付は `attachments/…`。
// ゴミ箱は、部品の仮想のフォルダ `.trash/`（Rules.trashDir）として、共有の直下に見せる。
import type { Entry, ExplorerApi, TrashEntry } from '@3pino/explorer-kit';
import { runner, tauriCall, type Call } from './fs/call';
import { FsError } from './fs/types';
import type { DavFs } from './fs/webdav';

const TRASH = '.trash';
const ROOT: Entry = { name: TRASH, path: TRASH, kind: 'dir', size: 0, modified: 0, mime: null, trash: { kind: 'root' } };
const CLOSED = 'ゴミ箱の中のファイルは開けません。元に戻してから開いてください';

const inTrash = (path: string): boolean => path === TRASH || path.startsWith(TRASH + '/');
/** 利用者が変えられる項目（`public/` の中） */
const writable = (path: string): boolean => path.startsWith('public/');

export const toServer = (path: string): string => (writable(path) ? path.slice('public/'.length) : path.replace(/^disnans-attachments(?=\/|$)/, 'attachments'));
const fromServer = (path: string): string => (/^attachments(\/|$)/.test(path) ? `disnans-${path}` : `public/${path}`);

/** サーバーの `SharedEntry`（使う分） */
type Raw = Pick<Entry, 'name' | 'path' | 'kind' | 'size' | 'modified' | 'mime' | 'trash'>;

const trashed = (t: TrashEntry): TrashEntry => ({ ...t, original_path: fromServer(t.original_path) });
const entry = ({ name, path, kind, size, modified, mime, trash }: Raw): Entry => ({
  name, path, kind, size, modified, mime,
  ...(trash ? { trash: trash.kind === 'item' ? { kind: 'item' as const, entry: trashed(trash.entry) } : trash } : {}),
});

/** `server` はサーバーの `/disnans` の URL */
export function withShareTrash(fs: DavFs, server: string, call: Call = tauriCall): DavFs {
  const run = runner(call);
  const send = <T>(op: Record<string, string>): Promise<T> => run<T>('share_trash', { server, call: op });
  const base = fs.api;
  const listTrash = async (path: string): Promise<Entry[]> => (await send<{ entries: Raw[] }>({ op: 'list', path })).entries.map(entry);
  const refuse = (...paths: string[]): void => {
    if (paths.some(inTrash)) throw new FsError('unsupported', 'ゴミ箱の項目は「元に戻す」で戻してください');
  };

  const api: ExplorerApi = {
    ...base,
    list: async (path) => {
      if (inTrash(path)) return listTrash(path);
      const entries = await base.list(path);
      return path === '' ? [...entries, ROOT] : entries;
    },
    listAll: async (path) => (inTrash(path) ? listTrash(path) : base.listAll!(path)),
    stat: async (path) => {
      if (path === TRASH) return ROOT;
      if (!inTrash(path)) return base.stat!(path);
      const found = (await listTrash(path.slice(0, path.lastIndexOf('/')))).find((e) => e.path === path);
      if (!found) throw new FsError('not_found', '見つかりません');
      return found;
    },
    trashable: writable,
    async trash(path) {
      const item = trashed(await send<TrashEntry>({ op: 'trash', path: toServer(path) }));
      fs.forget(path);
      return item;
    },
    async restore(id) {
      const raw = await send<Raw>({ op: 'restore', id });
      return { ...entry(raw), path: fromServer(raw.path) };
    },
    async purge(id) {
      await send({ op: 'purge', id });
    },
    // 完全に削除する（Shift+Delete）。SMB で消すとゴミ箱に残るので、ゴミ箱に入れてから消す
    async remove(path) {
      if (!writable(path)) return base.remove!(path);
      await api.purge((await api.trash(path)).id);
    },
    move: async (from, to, overwrite, ...rest) => {
      refuse(from, to);
      return base.move(from, to, overwrite, ...rest);
    },
    copy: async (from, to, overwrite, ...rest) => {
      refuse(from, to);
      return base.copy(from, to, overwrite, ...rest);
    },
    ...(base.getNative ? {
      getNative: async (path, ...rest) => {
        if (inTrash(path)) throw new FsError('unsupported', CLOSED);
        return base.getNative!(path, ...rest);
      },
    } satisfies Partial<ExplorerApi> : {}),
    ...(base.serverRef ? {
      serverRef: (path) => (inTrash(path) ? null : base.serverRef!(path)),
    } satisfies Partial<ExplorerApi> : {}),
    ...(base.openWith ? {
      openWith: {
        list: base.openWith.list,
        run: async (path, app) => {
          if (inTrash(path)) throw new FsError('unsupported', CLOSED);
          return base.openWith!.run(path, app);
        },
      },
    } satisfies Partial<ExplorerApi> : {}),
  };

  return {
    ...fs,
    api,
    rules: { ...fs.rules, trashDir: TRASH },
    urls: {
      ...fs.urls,
      thumbUrl: (e, side) => (e.trash ? null : fs.urls.thumbUrl(e, side)),
      pdfSource: (e) => (e.trash ? null : fs.urls.pdfSource!(e)),
    },
    async downloadFile(path) {
      if (inTrash(path)) throw new FsError('unsupported', CLOSED);
      return fs.downloadFile(path);
    },
    async dragRemote(items, opts) {
      if (items.some((item) => inTrash(item.path))) throw new FsError('unsupported', CLOSED);
      return fs.dragRemote(items, opts);
    },
    async open(path) {
      if (inTrash(path)) throw new FsError('unsupported', CLOSED);
      return fs.open(path);
    },
  };
}
