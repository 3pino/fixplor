import { parentOf } from '@3pino/explorer-kit';
import { createExplorerView, createShelf } from './view';
import { hostGlobal, type HostPluginBase } from './sdk';

const disnans = hostGlobal();

export const ID = 'fixplor';
/** ナビの項目の id（本体の中で一意にするため、プラグイン ID を前に付ける） */
export const NAV_ID = `${ID}:files`;

export default class FixplorPlugin extends disnans.Plugin {
  onload(): void {
    const shelf = createShelf();
    const self = this as unknown as HostPluginBase;
    // 共有フォルダは誰のものでもないので、セッションを持たない view にする（カードも作らない）。全画面で開く（上端の安全域は本体が空けるので、view は扱わない）
    this.registerView(ID, () => createExplorerView({ plugin: self, disnans, shelf }), { layout: 'full' });
    const nav = disnans.ui.navItem({ id: NAV_ID, label: 'Fixplor', icon: 'folder', view: ID });
    this.register(() => nav.close());
    const off = disnans.chat?.registerLinkOpener((path) => void openAt(self, shelf, path));
    if (off) this.register(off);
  }
}

/** パスのフォルダを、画面に出す（開いている画面があれば、そこで開く。無ければ、開く画面が最初に出す） */
export async function openAt(plugin: HostPluginBase, shelf: ReturnType<typeof createShelf>, path: string): Promise<void> {
  let dir = parentOf(path);
  try {
    if ((await plugin.files.stat(path)).kind === 'dir') dir = path;
  } catch {
    // 無くなっていても、親のフォルダまでは開く
  }
  if (shelf.current) shelf.current.nav.open(dir);
  else shelf.pendingDir = dir;
  plugin.openView(ID);
}
