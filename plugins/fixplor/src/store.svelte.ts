import type { ViewStore } from '@3pino/explorer-kit';

type Saved = { explorerDirs?: unknown };

export type Persist = {
  loadData(): Promise<unknown>;
  saveData(data: unknown): Promise<void>;
};

export const SAVE_DELAY_MS = 400;

/** ViewStore は同期で読み書きされるので、開くときに一度だけ読み（load）、書きは手元を先に更新してあとで保存する */
export function createViewStore(persist: Persist, legacy?: () => unknown) {
  // 画面が読むので、リアクティブにする（書いたら、表示がすぐ変わる）
  let value = $state.raw<unknown>(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;

  async function flush(): Promise<void> {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!dirty) return;
    dirty = false;
    await persist.saveData({ explorerDirs: value } satisfies Saved);
  }

  const store: ViewStore = {
    read: () => value,
    write(map) {
      value = map;
      dirty = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => void flush().catch(() => {}), SAVE_DELAY_MS);
    },
  };

  async function load(): Promise<void> {
    const data = (await persist.loadData()) as Saved | null | undefined;
    // 古い保存先は、読むのを開くときまで待つ（本体が、最初の saveData まで渡すもの）
    value = data?.explorerDirs ?? legacy?.();
  }

  return { store, load, flush };
}
