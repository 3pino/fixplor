import { addPluginListener, invoke } from '@tauri-apps/api/core';
import type { DragEndEvent, ExplorerHost, NativeDropEvent, OsDropEntry, OsDropEvent, OwnDropEvent } from '@3pino/explorer-kit';

type AndroidHoverPayload = { type?: string; x?: number; y?: number; own?: boolean; dragId?: string };
type AndroidOwnDropPayload = { dragId?: string; x?: number; y?: number; moved?: boolean; rotated?: boolean };
type AndroidDragEndPayload = { dragId?: string; accepted?: boolean };
type AndroidDropPayload = { id?: number; error?: string; x?: number; y?: number };
type AndroidEntryPayload = { rel: string; size: number; stagedPath: string };

const PLUGIN = 'fixplor-storage';

/**
 * Bridge Android native drag-and-drop events from StoragePlugin into ExplorerHost['osDrop'].
 * Dropped files are staged natively in app cache and copied via nativePath so large files never enter JS memory.
 */
export function createAndroidOsDrop(): ExplorerHost['osDrop'] {
  const positionOf = (p: { x?: number; y?: number }): { x: number; y: number } | null =>
    typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y)
      ? { x: p.x, y: p.y }
      : null;

  return {
    nativePaths: true,
    async listenNative(handler: (ev: NativeDropEvent) => void): Promise<() => void> {
      const listener = await addPluginListener<AndroidHoverPayload>(PLUGIN, 'dnd-hover', (p) => {
        const type = p?.type === 'enter' || p?.type === 'over' || p?.type === 'leave' || p?.type === 'drop' ? p.type : null;
        if (!type) return;
        const ev: NativeDropEvent = { type, paths: [], position: positionOf(p) };
        if (p?.own === true) ev.own = true;
        if (typeof p?.dragId === 'string' && p.dragId) ev.dragId = p.dragId;
        handler(ev);
      });
      return () => {
        void listener.unregister().catch(() => {});
      };
    },

    async listen(handler: (ev: OsDropEvent) => void): Promise<() => void> {
      const listener = await addPluginListener<AndroidDropPayload>(PLUGIN, 'dnd-drop', (p) => {
        handler({
          id: typeof p?.id === 'number' ? p.id : null,
          error: typeof p?.error === 'string' ? p.error : null,
          position: p ? positionOf(p) : null,
        });
      });
      return () => {
        void listener.unregister().catch(() => {});
      };
    },

    async listenOwnDrop(handler: (ev: OwnDropEvent) => void): Promise<() => void> {
      const listener = await addPluginListener<AndroidOwnDropPayload>(PLUGIN, 'dnd-own-drop', (p) => {
        if (typeof p?.dragId !== 'string' || !p.dragId) return;
        const ev: OwnDropEvent = { dragId: p.dragId, position: positionOf(p) };
        if (typeof p.moved === 'boolean') ev.moved = p.moved;
        if (typeof p.rotated === 'boolean') ev.rotated = p.rotated;
        handler(ev);
      });
      return () => {
        void listener.unregister().catch(() => {});
      };
    },

    async listenDragEnd(handler: (ev: DragEndEvent) => void): Promise<() => void> {
      const listener = await addPluginListener<AndroidDragEndPayload>(PLUGIN, 'dnd-drag-ended', (p) => {
        handler({
          dragId: typeof p?.dragId === 'string' ? p.dragId : '',
          accepted: p?.accepted === true,
        });
      });
      return () => {
        void listener.unregister().catch(() => {});
      };
    },

    async entries(id: number): Promise<{ entries: OsDropEntry[]; skipped: string[] }> {
      const res = await invoke<{ entries: AndroidEntryPayload[]; skipped: string[] }>(`plugin:${PLUGIN}|dnd_entries`, { id });
      return {
        entries: (res.entries ?? []).map((e) => ({
          rel: e.rel,
          dir: false,
          size: e.size,
          nativePath: e.stagedPath,
          read: () => Promise.reject(new Error('Android のドロップはファイルとしてコピーしてください')),
        })),
        skipped: res.skipped ?? [],
      };
    },

    async release(id: number): Promise<void> {
      await invoke(`plugin:${PLUGIN}|dnd_release`, { id });
    },

    rootsOf: () => [],
    entriesFromRoots: async () => [],
  };
}
