// Keeps the folders on screen up to date with changes made outside the app. Rust watches them where the place can
// tell (src-tauri/src/watch.rs); every place is also read again when a folder comes into view and when the app comes
// back to the front
import type { DirIndexLike } from '@3pino/explorer-kit';

/** What Rust is asked to watch. It answers with `key` */
export type WatchItem = { key: string } & ({ path: string } | { place: string; base: string; path: string });

export type ShownFolder = { key: string; dir: string; index: DirIndexLike; item: WatchItem | null };

/** null where no change notices come: WebDAV, SFTP, FTP, and folders that are not a real one (the trash, the drive list) */
export function watchItem(key: string, dir: string, from: { id: string; local?: { osPath(path: string): string }; dav?: { base: string } }): WatchItem | null {
  if (from.local) {
    const path = from.local.osPath(dir);
    return path === '' ? null : { key, path };
  }
  return from.dav?.base.startsWith('smb:') ? { key, place: from.id, base: from.dav.base, path: dir } : null;
}

/** Hands the folders to watch to Rust, in the order asked. One channel for the window: Rust answers every watch through it */
export function rustWatch(changed: (key: string) => void): (items: WatchItem[]) => void {
  let opened: Promise<{ call: (items: WatchItem[]) => Promise<unknown> }> | undefined;
  return (items) => {
    opened ??= import('@tauri-apps/api/core').then(({ Channel, invoke }) => {
      const onChange = new Channel<string>();
      onChange.onmessage = changed;
      return { call: (list) => invoke('fs_watch', { items: list, onChange }) };
    });
    // Without the watch, folders are still read again as they come into view
    void opened.then(({ call }) => call(items)).catch(() => {});
  };
}

export function createFolderWatch(send: (items: WatchItem[]) => void) {
  let shown: readonly ShownFolder[] = [];
  let away = false;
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
      for (const s of next) if (!before.has(s.key)) readKept(s);
    },
    /** The window is out of sight: nothing is watched, so nothing is held open */
    hidden(): void {
      away = true;
      send(items());
    },
    /** Also starts again the watches that ended (a lost connection, a folder let go for a rename) */
    front(): void {
      away = false;
      send(items());
      for (const s of shown) readKept(s);
    },
    changed(key: string): void {
      const s = shown.find((x) => x.key === key);
      s?.index.refresh?.(s.dir);
    },
  };
}
