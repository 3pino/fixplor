import { mount, unmount } from 'svelte';
import FileExplorer from '@3pino/explorer-kit/FileExplorer.svelte';
import { createExplorer, type Explorer } from '@3pino/explorer-kit';
import { createFilesApi } from './files-api';
import { createHost } from './host';
import { createRules } from './rules';
import { createViewStore } from './store.svelte';
import { createUrls } from './urls';
import type { HostGlobal, HostPluginBase, HostView } from './sdk';

export type Shelf = {
  current: Explorer | null;
  /** 次に開く画面が、最初に出すフォルダ（開いたら 1 度だけ使う） */
  pendingDir: string | null;
};

export function createShelf(): Shelf {
  return { current: null, pendingDir: null };
}

export type PluginDeps = { plugin: HostPluginBase; disnans: HostGlobal; shelf?: Shelf };

/**
 * 共有フォルダのエクスプローラー（本体のパネルの中身）。画面と決まりは共有の部品（@3pino/explorer-kit）。
 * ここは、その 2 つのインターフェースへ本体の実装（`this.files`・`disnans.ui`）を渡して、`containerEl` に載せるだけ。
 */
export function createExplorerView({ plugin, disnans, shelf = createShelf() }: PluginDeps): HostView & { explorer: Explorer | null } {
  const persisted = createViewStore(plugin, () => plugin.legacyData);
  let component: ReturnType<typeof mount> | null = null;
  let off: (() => void) | null = null;
  let generation = 0;
  const view: HostView & { explorer: Explorer | null } = {
    title: 'Fixplor',
    icon: 'folder',
    explorer: null,
    async onOpen(containerEl) {
      await persisted.load();
      const files = plugin.files;
      const caps = files.caps();
      const listeners = new Set<() => void>();
      // 接続先が変わったら、旧サーバーの場所を開いたままにしない（key を変えて、部品へ通知する）
      const offServer = disnans.session?.onServerChange(() => {
        generation++;
        for (const cb of [...listeners]) cb();
      });
      const urls = createUrls(files);
      const explorer = createExplorer({
        api: createFilesApi(files),
        urls,
        rules: createRules(caps.attachmentsDir),
        labels: { root: '共有フォルダ', upload: 'アップロード', scope: 'サーバー' },
        host: createHost(disnans, { platform: plugin.app.platform, files }),
        caps: { trash: caps.trash, restore: caps.restore },
        scope: {
          key: () => String(generation),
          onChange(cb) {
            listeners.add(cb);
            return () => listeners.delete(cb);
          },
        },
        viewStore: persisted.store,
      });
      if (shelf.pendingDir !== null) {
        explorer.nav.dir = shelf.pendingDir;
        shelf.pendingDir = null;
      }
      const offChange = files.onChange((ev) => explorer.index.invalidate(ev.path));
      view.explorer = explorer;
      shelf.current = explorer;
      // 全画面の view（`layout: 'full'`）。上端の安全域（ノッチ・ステータスバー）は本体が空ける。ここでは何もしない（自分の行を足さない）
      component = mount(FileExplorer, { target: containerEl, props: { explorer } });
      off = () => {
        offChange();
        offServer?.();
      };
    },
    onClose() {
      off?.();
      off = null;
      if (component) void unmount(component);
      component = null;
      if (shelf.current === view.explorer) shelf.current = null;
      view.explorer = null;
      void persisted.flush().catch(() => {});
    },
  };
  return view;
}
