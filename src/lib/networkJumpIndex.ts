import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { JumpAnchor } from './jump';
import type { Mount } from './mounts';

// ネットワークの場所のインデックスの作成・受け取り・保存・探索は、Rust（src-tauri/src/netindex/）がする。

/** `held`: つながらないと分かっている間（認証・証明書・Pinohub）。走査しない。`share`: Pinohub Share の中の場所の、そのフォルダ */
export type NetworkJumpTarget = { id: string; url: string; held: boolean; share: string | null };
/** このデバイスでインデックスを再作成するか: する・省電力時はしない・常にしない */
export type NetworkRebuild = 'on' | 'battery' | 'off';
export type NetworkIndexConfig = { server: string | null; rebuild: NetworkRebuild };
export type NetworkSearch = {
  words: readonly string[];
  dirsOnly: boolean;
  anchors: JumpAnchor[];
  places: { id: string; label: string }[];
  /** すでに候補にあるフォルダ（置き場所とフォルダ） */
  exclude: [string, string][];
  limit: number;
};
/** `path` は場所の中のパス */
export type NetworkHit = { place: string; path: string; file: boolean; score: number };
export type NetworkFound = { hits: NetworkHit[]; more: boolean };
/** `building`: まだ何も持っていない場所のインデックスを、作成しているか受け取っている。`partial`: 一部がインデックスに入っていない場所の id */
export type NetworkStatus = { building: boolean; partial: string[] };

export function createNetworkJumpIndex() {
  let status: NetworkStatus = { building: false, partial: [] };
  const listeners = new Set<() => void>();
  function notify(next: NetworkStatus): void {
    status = next;
    for (const listener of listeners) listener();
  }

  // 1 つずつ順に送る（場所を捨てる依頼を、そのあとの一覧が追い越さない）
  let queue: Promise<unknown> = Promise.resolve();
  function send<T>(command: string, args: Record<string, unknown>): Promise<T | null> {
    const sent = queue.then(() => invoke<T>(command, args)).catch(() => null);
    queue = sent;
    return sent;
  }

  let stopped = false;
  let unlisten: (() => void) | undefined;
  void listen<NetworkStatus>('network-index', (ev) => notify(ev.payload)).then(
    (off) => {
      if (stopped) off();
      else unlisten = off;
    },
    () => {},
  );

  return {
    /** 割り当てドライブとネットワークのマウント（PC。Android は無い） */
    mounts: (): Promise<Mount[]> => invoke<Mount[]>('network_mounts').then((found) => found ?? [], () => []),
    sync(targets: NetworkJumpTarget[], config: NetworkIndexConfig): void {
      void send<NetworkStatus>('network_index_sync', { targets, config }).then((next) => {
        if (next && !stopped) notify(next);
      });
    },
    /** 見直す時期の場所を見直す（`place` があれば、その場所だけ） */
    refresh(place?: string): void {
      void send('network_index_refresh', { place: place ?? null });
    },
    /** つながらなかった: 少しの間、走査しない */
    suspend(id: string): void {
      void send('network_index_suspend', { place: id });
    },
    /** このデバイスが持っている分を捨てる */
    forget(id: string): void {
      void send('network_index_forget', { place: id });
    },
    /** サーバーに置いた分も消す */
    unshare(url: string): void {
      void send('network_index_unshare', { url });
    },
    search(req: NetworkSearch, job: string): Promise<NetworkFound> {
      return queue.then(() => invoke<NetworkFound>('network_jump_search', { job, req }));
    },
    building: (): boolean => status.building,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop(): void {
      stopped = true;
      unlisten?.();
      listeners.clear();
    },
  };
}
