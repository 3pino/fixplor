import type { CrossSource } from '../crossPlace';
import { baseName, parentOf } from '../path';
import type { Entry, ExplorerApi } from '../types';

// A place in memory that behaves like a real one: folders, modification times, and an optional trash.
// It refuses to replace items, like the real places do, and records what was done (`log`).

type Node = { kind: 'dir'; modified: number } | { kind: 'file'; body: string; modified: number };

const fail = (code: string, message: string = code): Error => Object.assign(new Error(message), { code });

export type MemoryPlace = {
  nodes: Map<string, Node>;
  bin: Map<string, [string, Node][]>;
  log: string[];
  /** Runs before each call (`remove`, `trash`, `upload`…). Throw to make it fail */
  before: (op: string, path: string) => void | Promise<void>;
  api: ExplorerApi;
  source: CrossSource;
  read: (url: string) => Promise<Blob>;
  put(path: string, body?: string): void;
  /** Everything as `path` → contents (folders end with `/`) */
  dump(): Record<string, string>;
};

let clock = 1000;
let places = 0;
const all = new Map<string, MemoryPlace>();

/** Reads a file of any memory place by the URL its `readUrl` gives. */
export async function readMemory(url: string): Promise<Blob> {
  const [id, ...rest] = url.split(':');
  return all.get(id)!.read(rest.join(':'));
}

export function memoryPlace(initial: Record<string, string> = {}, opts: { trash?: boolean; stat?: boolean; remove?: boolean; mtime?: boolean } = {}): MemoryPlace {
  const id = `m${++places}`;
  const nodes = new Map<string, Node>();
  const bin: MemoryPlace['bin'] = new Map();
  const log: string[] = [];
  let seq = 0;
  const put = (path: string, body?: string): void => {
    const dir = parentOf(path);
    if (dir !== '' && !nodes.has(dir)) put(dir);
    nodes.set(path, body === undefined ? { kind: 'dir', modified: ++clock } : { kind: 'file', body, modified: ++clock });
  };
  for (const [path, body] of Object.entries(initial)) put(path.replace(/\/$/, ''), path.endsWith('/') ? undefined : body);
  const entryOf = (path: string): Entry => {
    const n = nodes.get(path)!;
    return { name: baseName(path), path, kind: n.kind, size: n.kind === 'file' ? n.body.length : 0, modified: opts.mtime === false ? 0 : n.modified, mime: null };
  };
  const under = (path: string): string[] => [...nodes.keys()].filter((p) => p === path || p.startsWith(`${path}/`));
  const need = (path: string): void => {
    if (!nodes.has(path)) throw fail('not_found');
  };
  const free = (path: string): void => {
    if (nodes.has(path)) throw fail('exists');
    if (parentOf(path) !== '' && !nodes.has(parentOf(path))) throw fail('parent_missing');
  };
  const call = async (op: string, path: string): Promise<void> => {
    await place.before(op, path);
  };
  const list = async (dir: string): Promise<Entry[]> => {
    await call('list', dir);
    if (dir !== '') need(dir);
    return [...nodes.keys()].filter((p) => parentOf(p) === dir).map(entryOf);
  };
  const api = {
    list,
    async mkdir(path: string) {
      await call('mkdir', path);
      free(path);
      put(path);
      log.push(`mkdir ${path}`);
      return entryOf(path);
    },
    async write(path: string, body: string) {
      put(path, body);
      log.push(`write ${path}`);
      return entryOf(path);
    },
    upload(path: string, file: Blob) {
      let aborted = false;
      const promise = (async () => {
        const body = await file.text();
        await call('upload', path);
        if (aborted) throw fail('aborted');
        free(path);
        put(path, body);
        log.push(`upload ${path}`);
        return entryOf(path);
      })();
      return { promise, abort: () => void (aborted = true) };
    },
    async trash(path: string) {
      await call('trash', path);
      need(path);
      const key = `t${++seq}`;
      bin.set(key, under(path).map((p) => [p, nodes.get(p)!]));
      for (const p of under(path)) nodes.delete(p);
      log.push(`trash ${path}`);
      return { id: key, original_path: path, kind: 'file' as const, size: 0, deleted_at: 0 };
    },
    async restore(key: string) {
      const items = bin.get(key);
      if (!items) throw fail('not_found');
      free(items[0][0]);
      for (const [p, n] of items) nodes.set(p, n);
      bin.delete(key);
      log.push(`restore ${items[0][0]}`);
      return entryOf(items[0][0]);
    },
    async purge(key: string) {
      bin.delete(key);
      log.push(`purge ${key}`);
    },
    async move(from: string, to: string) {
      await call('move', from);
      need(from);
      free(to);
      for (const p of under(from)) {
        nodes.set(to + p.slice(from.length), nodes.get(p)!);
        nodes.delete(p);
      }
      log.push(`move ${from} -> ${to}`);
      return entryOf(to);
    },
    async copy(from: string, to: string) {
      await call('copy', from);
      need(from);
      free(to);
      for (const p of under(from)) nodes.set(to + p.slice(from.length), { ...nodes.get(p)!, modified: ++clock });
      log.push(`copy ${from} -> ${to}`);
      return entryOf(to);
    },
    ...(opts.stat
      ? {
          async stat(path: string) {
            await call('stat', path);
            need(path);
            return entryOf(path);
          },
        }
      : {}),
    ...(opts.remove === false
      ? {}
      : {
          async remove(path: string) {
            await call('remove', path);
            need(path);
            for (const p of under(path)) nodes.delete(p);
            log.push(`remove ${path}`);
          },
          async removeEmpty(path: string, kind: 'file' | 'dir') {
            await call('remove', path);
            need(path);
            const n = nodes.get(path)!;
            if (kind === 'dir') {
              if (n.kind !== 'dir') throw fail('not_dir');
              if ([...nodes.keys()].some((p) => parentOf(p) === path)) throw fail('not_empty');
            } else if (n.kind === 'dir') {
              throw fail('is_dir');
            }
            nodes.delete(path);
            log.push(`remove ${path}`);
          },
        }),
  } as unknown as ExplorerApi;
  const place: MemoryPlace = {
    nodes,
    bin,
    log,
    before: () => {},
    api,
    source: {
      api,
      urls: { href: (e) => e.path, readUrl: (e) => `${id}:${e.path}`, thumbUrl: () => null, pdfSource: () => null },
      index: { state: () => undefined, ensure: () => {}, invalidate: () => {} },
      trash: opts.trash ?? true,
    },
    read: async (path) => {
      await call('read', path);
      const n = nodes.get(path);
      if (n?.kind !== 'file') throw fail('not_found');
      return new Blob([n.body]);
    },
    put,
    dump: () => Object.fromEntries([...nodes].map(([p, n]) => (n.kind === 'dir' ? [`${p}/`, ''] : [p, n.body])).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  all.set(id, place);
  return place;
}
