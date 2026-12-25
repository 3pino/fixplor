import { bookmarks, type Bookmark } from './bookmarks.svelte';
import { hotkeys } from './hotkeys.svelte';
import { indexIgnore } from './indexIgnore.svelte';
import { formatSettingsJsonc, parseJsonc } from './jsonc';
import { places, type DavPlace } from './places.svelte';
import { onConfigWrite, parseDefaultView, read, settings, withoutConfigSync, write } from './settings.svelte';

/** settings.jsonc に同期して永続化する localStorage キー群 */
const SYNCED_KEYS = new Set<string>([
  'fixplor.showHidden',
  'fixplor.foldersFirst',
  'fixplor.dirs',
  'fixplor.defaultView',
  'fixplor.columns',
  'fixplor.menus',
  'fixplor.rules',
  'fixplor.views',
  'fixplor.haptics',
  'fixplor.hotkeys',
  'fixplor.bookmarks',
  'fixplor.places',
  'fixplor.indexIgnore',
]);

export type SettingsDocument = {
  version: 1;
  showHidden: boolean;
  foldersFirst: Record<string, boolean>;
  haptics: boolean;
  defaultView: typeof settings.defaultView;
  views: typeof settings.views;
  columns: typeof settings.columns;
  menus: typeof settings.menus;
  rules: typeof settings.rules;
  hotkeys: Record<string, string[]>;
  bookmarks: Bookmark[];
  places: DavPlace[];
  indexIgnore: string[] | null;
  dirs: Record<string, unknown>;
};

function readJsonOr<T>(key: string, fallback: T): T {
  const raw = read(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 現在のすべての設定を JSONC ドキュメント形として書き出す */
export function exportConfigDocument(): SettingsDocument {
  return {
    version: 1,
    showHidden: settings.showHidden,
    foldersFirst: readJsonOr<Record<string, boolean>>('fixplor.foldersFirst', {}),
    haptics: settings.haptics,
    // from storage: another window of the app may have changed it since this one read it
    defaultView: parseDefaultView(read('fixplor.defaultView')),
    views: settings.views,
    columns: settings.columns,
    menus: settings.menus,
    rules: settings.rules,
    hotkeys: readJsonOr<Record<string, string[]>>('fixplor.hotkeys', {}),
    bookmarks: bookmarks.list,
    places: places.list,
    indexIgnore: indexIgnore.custom,
    dirs: readJsonOr<Record<string, unknown>>('fixplor.dirs', {}),
  };
}

/** JSONC ドキュメントの各項目をストレージへ反映し、リアクティブストアを再読み込みする */
export function applyConfigDocument(doc: unknown): void {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return;
  const d = doc as Record<string, unknown>;
  withoutConfigSync(() => {
    if (typeof d.showHidden === 'boolean') write('fixplor.showHidden', d.showHidden ? '1' : '0');
    if (typeof d.haptics === 'boolean') write('fixplor.haptics', d.haptics ? '1' : '0');
    if (typeof d.foldersFirst === 'object' && d.foldersFirst !== null && !Array.isArray(d.foldersFirst)) {
      write('fixplor.foldersFirst', JSON.stringify(d.foldersFirst));
    }
    if (typeof d.defaultView === 'string') write('fixplor.defaultView', d.defaultView);
    if (typeof d.views === 'object' && d.views !== null && !Array.isArray(d.views)) {
      write('fixplor.views', JSON.stringify(d.views));
    }
    if (typeof d.columns === 'object' && d.columns !== null && !Array.isArray(d.columns)) {
      write('fixplor.columns', JSON.stringify(d.columns));
    }
    if (typeof d.menus === 'object' && d.menus !== null && !Array.isArray(d.menus)) {
      write('fixplor.menus', JSON.stringify(d.menus));
    }
    if (Array.isArray(d.rules)) {
      write('fixplor.rules', JSON.stringify(d.rules));
    }
    if (typeof d.hotkeys === 'object' && d.hotkeys !== null && !Array.isArray(d.hotkeys)) {
      write('fixplor.hotkeys', JSON.stringify(d.hotkeys));
    }
    if (Array.isArray(d.bookmarks)) {
      write('fixplor.bookmarks', JSON.stringify(d.bookmarks));
    }
    if (Array.isArray(d.places)) {
      write('fixplor.places', JSON.stringify(d.places));
    }
    if (d.indexIgnore === null || Array.isArray(d.indexIgnore)) {
      write('fixplor.indexIgnore', d.indexIgnore === null ? 'null' : JSON.stringify(d.indexIgnore));
    }
    if (typeof d.dirs === 'object' && d.dirs !== null && !Array.isArray(d.dirs)) {
      write('fixplor.dirs', JSON.stringify(d.dirs));
    }
  });

  settings.reload();
  hotkeys.reload();
  bookmarks.reload();
  places.reload();
  indexIgnore.reload();
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let stopWriteWatch: (() => void) | null = null;

/** 現在の設定を即座に `settings.jsonc` へ書き出す */
export async function saveConfigFileNow(): Promise<void> {
  try {
    const content = formatSettingsJsonc(exportConfigDocument());
    await tauriInvoke<void>('config_save', { content });
  } catch {
    // テスト環境や非 Tauri 環境では無視
  }
}

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saveConfigFileNow();
  }, 250);
}

/**
 * 起動時の JSONC 設定ファイル同期を開始する。
 * ファイルが存在すれば読み込み、無ければ現在の設定で初回作成する。以後、変更を自動保存する。
 */
export async function initConfigPersistence(): Promise<void> {
  if (!stopWriteWatch) {
    stopWriteWatch = onConfigWrite((key) => {
      if (SYNCED_KEYS.has(key)) scheduleSave();
    });
  }
  try {
    const raw = await tauriInvoke<string | null>('config_load');
    if (raw !== null && raw.trim() !== '') {
      applyConfigDocument(parseJsonc(raw));
    } else if (raw === null) {
      await saveConfigFileNow();
    }
  } catch {
    // 非 Tauri 環境やテスト時は localStorage のみで動かす
  }
}

/** `settings.jsonc` を既定のエディタで開く */
export async function openConfigFile(): Promise<void> {
  await saveConfigFileNow();
  await tauriInvoke<void>('config_open');
}

/** ディスク上の `settings.jsonc` を再読み込みして反映する */
export async function reloadConfigFile(): Promise<boolean> {
  const raw = await tauriInvoke<string | null>('config_load');
  if (raw === null || raw.trim() === '') return false;
  applyConfigDocument(parseJsonc(raw));
  return true;
}
