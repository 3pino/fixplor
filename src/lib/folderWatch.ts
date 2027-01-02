// Keeps the folders on screen up to date with changes made outside the app. Rust watches them where the place can
// tell (src-tauri/src/watch.rs); where it cannot, they are read again and again while they are in sight. Every place
// is also read again when a folder comes into view and when the app comes back to the front
import type { DirIndexLike } from '@3pino/explorer-kit';

/** What Rust is asked to watch. It answers with `key` */
export type WatchItem = { key: string } & ({ path: string } | { place: string; base: string; path: string });

/** `silent`: the place tells of no change at all */
export type ShownFolder = { key: string; dir: string; index: DirIndexLike; item: WatchItem | null; silent: boolean };

/** Servers which have no way to tell of a change: all but SMB */
export function tellsNothing(from: { dav?: { base: string } }): boolean {
  return from.dav !== undefined && !from.dav.base.startsWith('smb:');
}

/** null where no change notices come: WebDAV, SFTP, FTP, and folders that are not a real one (the trash, the drive list) */
export function watchItem(key: string, dir: string, from: { id: string; local?: { osPath(path: string): string }; dav?: { base: string } }): WatchItem | null {
  if (from.local) {
    const path = from.local.osPath(dir);
    return path === '' ? null : { key, path };
  }
  return from.dav?.base.startsWith('smb:') ? { key, place: from.id, base: from.dav.base, path: dir } : null;
}

/** Hands the folders to watch to Rust, in the order asked */
export function rustWatch(changed: (key: string) => void): (items: WatchItem[]) => void {
  let core: Promise<typeof import('@tauri-apps/api/core')> | undefined;
  return (items) => {
    core ??= import('@tauri-apps/api/core');
    // Without the watch, folders are still read again as they come into view
    void core
      .then(({ Channel, invoke }) => {
        // A channel for each call: Rust keeps the latest one and closes the one before, which ends it here too
        const onChange = new Channel<string>();
        onChange.onmessage = changed;
        return invoke('fs_watch', { items, onChange });
      })
      .catch(() => {});
  };
}

/** Whether a folder of this device is a network one whose changes made elsewhere no watch hears of */
export async function rustUnnoticed(path: string): Promise<boolean> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<boolean>('fs_unnoticed', { path });
}

export function createFolderWatch(send: (items: WatchItem[]) => void, unnoticed: (path: string) => Promise<boolean> = async () => false) {
  let shown: readonly ShownFolder[] = [];
  let away = false;
  /** Shown folders of this device whose watch misses others' changes, by key */
  const deaf = new Set<string>();
  let following = new Set<DirIndexLike>();
  /** Tells each list which of its folders to keep reading: none while out of sight */
  const follow = (): void => {
    const dirs = new Map<DirIndexLike, string[]>([...following].map((index) => [index, []]));
    if (!away) for (const s of shown) if (s.silent || deaf.has(s.key)) dirs.set(s.index, [...(dirs.get(s.index) ?? []), s.dir]);
    following = new Set([...dirs].filter(([, d]) => d.length > 0).map(([index]) => index));
    for (const [index, d] of dirs) index.follow?.(d);
  };
  const ask = (s: ShownFolder): void => {
    if (!s.item || !('path' in s.item)) return;
    void unnoticed(s.item.path).then(
      (yes) => {
        if (yes === deaf.has(s.key)) return;
        if (yes) deaf.add(s.key);
        else deaf.delete(s.key);
        follow();
      },
      () => {},
    );
  };
  const items = (): WatchItem[] => (away ? [] : shown.flatMap((s) => (s.item ? [s.item] : [])));
  /** For a listing kept from before. One not read yet, or about to be read, shows what is there anyway */
  const readKept = (s: ShownFolder): void => {
    const st = s.index.state(s.dir);
    if (st && st.kind !== 'loading' && !(st.kind === 'ok' && st.stale)) s.index.refresh?.(s.dir);
  };
  return {
    show(next: readonly ShownFolder[]): void {
      const before = new Set(shown.map((s) => s.key));
      shown = next;
      send(items());
      for (const s of next) {
        if (before.has(s.key)) continue;
        readKept(s);
        ask(s);
      }
      follow();
    },
    /** The window is out of sight: nothing is watched, so nothing is held open */
    hidden(): void {
      away = true;
      send(items());
      follow();
    },
    /** Also starts again the watches that ended (a lost connection, a folder let go for a rename) */
    front(): void {
      away = false;
      send(items());
      for (const s of shown) {
        readKept(s);
        ask(s);
      }
      follow();
    },
    changed(key: string): void {
      const s = shown.find((x) => x.key === key);
      s?.index.refresh?.(s.dir);
    },
  };
}
