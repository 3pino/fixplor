import { subscribeConfigFile } from '@3pino/app-kit-web/core/configFile';
import { isAndroid } from '@3pino/app-kit-web/core/platform';
import { parseMenuLayouts } from '@3pino/explorer-kit';
import { invoke } from '@tauri-apps/api/core';
import { bookmarks, type Bookmark } from './bookmarks.svelte';
import { hotkeys } from './hotkeys.svelte';
import { indexIgnore } from './indexIgnore.svelte';
import { formatSettingsJsonc } from './jsonc';
import { places, type DavPlace } from './places.svelte';
import { defaultRules } from './rules';
import { onConfigWrite, parseColumns, parseDefaultView, read, settings, withoutConfigSync, write } from './settings.svelte';
import { parseViews } from './views';

// settings.jsonc is the source of truth for the synced entries; localStorage is this device's copy, read
// before the file. A window writes only the entries it changed (comments and the others stay in the file)
// and takes what another window or an edit by hand changed. A broken file is never written over.
// Android also keeps a copy in the shared storage (`.3pino-works/fixplor/settings.jsonc`, tauri-kit's
// shared-settings): at the start, on the way back to the app and after a write, the two are brought together.

/** localStorage keys kept in settings.jsonc, and their entry names there */
const FIELD_OF_KEY = {
  'fixplor.showHidden': 'showHidden',
  'fixplor.foldersFirst': 'foldersFirst',
  'fixplor.dirs': 'dirs',
  'fixplor.defaultView': 'defaultView',
  'fixplor.columns': 'columns',
  'fixplor.menus': 'menus',
  'fixplor.rules': 'rules',
  'fixplor.views': 'views',
  'fixplor.haptics': 'haptics',
  'fixplor.hotkeys': 'hotkeys',
  'fixplor.bookmarks': 'bookmarks',
  'fixplor.places': 'places',
  'fixplor.indexIgnore': 'indexIgnore',
} as const;

export type SettingsField = (typeof FIELD_OF_KEY)[keyof typeof FIELD_OF_KEY];
const FIELDS: readonly SettingsField[] = Object.values(FIELD_OF_KEY);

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

/** The file before anything is changed */
export function defaultConfigDocument(): SettingsDocument {
  return {
    version: 1,
    showHidden: false,
    foldersFirst: {},
    haptics: true,
    defaultView: parseDefaultView(null),
    views: parseViews(null),
    columns: parseColumns(null),
    menus: parseMenuLayouts(null),
    rules: defaultRules(),
    hotkeys: {},
    bookmarks: [],
    places: [],
    indexIgnore: null,
    dirs: {},
  };
}

/** How each entry is put together when the app has no record of the shared copy (the first time, after a reinstall) */
const SHARED_ITEMS: { path: SettingsField; combine?: 'map' | 'list'; identity?: string[]; nullable?: boolean }[] = [
  { path: 'showHidden' },
  { path: 'foldersFirst', combine: 'map' },
  { path: 'haptics' },
  { path: 'defaultView' },
  { path: 'views', combine: 'map' },
  { path: 'columns', combine: 'map' },
  { path: 'menus', combine: 'map' },
  { path: 'rules', combine: 'list' },
  { path: 'hotkeys', combine: 'map' },
  { path: 'bookmarks', combine: 'list', identity: ['id', 'place+dir'] },
  { path: 'places', combine: 'list', identity: ['id', 'url'] },
  { path: 'indexIgnore', nullable: true },
  { path: 'dirs', combine: 'map' },
];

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

/** What a stored string is in the file */
function fileValue(field: SettingsField, raw: string): unknown {
  if (field === 'showHidden' || field === 'haptics') return raw === '1';
  if (field === 'defaultView') return parseDefaultView(raw);
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** What the screen showed before a change from the file was applied */
export type Shown = { places: readonly DavPlace[]; showHidden: boolean };

export type ConfigHooks = {
  /** Entries another window or an edit by hand changed, already applied */
  onChanged?: (changed: ReadonlySet<SettingsField>, before: Shown) => void;
  /** The file cannot be read (broken). It is left as it is */
  onError?: (message: string) => void;
  /** Android: the copy in the shared storage holds something that cannot be read. The app keeps its settings */
  onSharedUnreadable?: () => void;
};

type Loaded = { value: unknown; revision: number };

/** What the file holds, as far as this window knows */
let base: Record<string, unknown> = {};
/** Entries changed here and not written yet */
const dirty = new Map<SettingsField, unknown>();
/** The number of the newest content taken from the file */
let revision = 0;
let hooks: ConfigHooks = {};
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let stopWriteWatch: (() => void) | null = null;
let writing: Promise<void> = Promise.resolve();
/** The shared copy could not be read the last time (said once) */
let sharedUnreadable = false;

const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;
const messageOf = (e: unknown): string => {
  const message = (e as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : String(e);
};

/** Write settings.jsonc with everything; does nothing when there is one */
async function createFile(): Promise<SettingsDocument> {
  const doc = exportConfigDocument();
  await invoke('config_create', { content: formatSettingsJsonc(doc) });
  return doc;
}

async function writeChanges(): Promise<void> {
  if (dirty.size === 0) return;
  const sending = new Map(dirty);
  const before = new Map([...sending.keys()].map((field) => [field, base[field]]));
  // Counted as the file's from now on, so that the report of this write does not undo a newer change
  for (const [field, value] of sending) base[field] = value;
  try {
    if (!(await invoke<boolean>('config_update', { fields: Object.fromEntries(sending) }))) base = { ...(await createFile()) };
    for (const [field, value] of sending) if (dirty.get(field) === value) dirty.delete(field);
  } catch {
    // A broken file (reported when it broke) or no Tauri: the entries are written with the next change
    for (const [field, value] of sending) if (base[field] === value) base[field] = before.get(field);
  }
}

/** Android: bring settings.jsonc and the copy in the shared storage together. `true`: settings.jsonc changed */
async function share(): Promise<boolean> {
  if (!isAndroid()) return false;
  try {
    const file = await invoke<string | null>('config_path');
    if (!file) return false;
    const report = await invoke<{ imported: string[]; unreadable: boolean } | null>('plugin:shared-settings|sync', {
      app: 'fixplor',
      file,
      defaults: JSON.stringify(defaultConfigDocument()),
      items: SHARED_ITEMS,
    });
    if (!report) return false;
    if (report.unreadable && !sharedUnreadable) hooks.onSharedUnreadable?.();
    sharedUnreadable = report.unreadable;
    return report.imported.length > 0;
  } catch {
    // Without the plugin (an older app, tests) there is only settings.jsonc
    return false;
  }
}

async function writeAndShare(): Promise<void> {
  if (dirty.size === 0) return;
  await writeChanges();
  if (await share()) await load();
}

/** 現在の変更を、すぐに `settings.jsonc` へ書き出す */
export function saveConfigFileNow(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  writing = writing.then(writeAndShare);
  return writing;
}

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveConfigFileNow(), 250);
}

/** Take what the file holds. An entry that did not change there keeps what is waiting to be written here */
function receive(loaded: Loaded): void {
  const value = loaded.value;
  if (loaded.revision <= revision || typeof value !== 'object' || value === null || Array.isArray(value)) return;
  revision = loaded.revision;
  const doc = value as Record<string, unknown>;
  const changed = new Set<SettingsField>();
  const apply: Record<string, unknown> = {};
  for (const field of FIELDS) {
    if (!(field in doc) || same(doc[field], base[field])) continue;
    dirty.delete(field);
    apply[field] = doc[field];
    changed.add(field);
  }
  base = { ...doc };
  if (changed.size > 0) {
    const before = { places: places.list, showHidden: settings.showHidden };
    applyConfigDocument(apply);
    hooks.onChanged?.(changed, before);
  }
  if (dirty.size > 0) scheduleSave();
}

async function load(): Promise<void> {
  try {
    const loaded = await invoke<Loaded | null>('config_load');
    if (loaded) receive(loaded);
    else base = { ...(await createFile()) };
  } catch (e) {
    // A broken file stays as it is; outside Tauri (tests), only localStorage is used
    if (codeOf(e) === 'invalid') hooks.onError?.(messageOf(e));
  }
}

/** Read the file, and again when the shared copy changed it */
async function refresh(): Promise<void> {
  await load();
  if (await share()) await load();
}

/** Android: take in what the shared copy holds (after all-files access was given) */
export function refreshConfigFile(): Promise<void> {
  writing = writing.then(refresh);
  return writing;
}

/**
 * 起動時の JSONC 設定ファイル同期を開始する。
 * ファイルが存在すれば読み込み、無ければ現在の設定で初回作成する。以後、変えた項目を自動保存し、ファイルの変更を反映する。
 * 戻り値で停止する。
 */
export async function initConfigPersistence(next: ConfigHooks = {}): Promise<() => void> {
  hooks = next;
  base = {};
  revision = 0;
  dirty.clear();
  sharedUnreadable = false;
  stopWriteWatch ??= onConfigWrite((key, raw) => {
    const field: SettingsField | undefined = FIELD_OF_KEY[key as keyof typeof FIELD_OF_KEY];
    if (!field) return;
    const value = fileValue(field, raw);
    if (value === undefined) return;
    dirty.set(field, value);
    scheduleSave();
  });
  const stops: (() => void)[] = [];
  try {
    const path = await invoke<string | null>('config_path');
    if (path) {
      stops.push(await subscribeConfigFile<unknown>({ path, onChange: (value, payload) => receive({ value, revision: payload.revision }), onError: (message) => hooks.onError?.(message) }));
    }
  } catch {
    // Outside Tauri there are no events
  }
  // Reads and writes take turns: changes made while loading are written after it
  await refreshConfigFile();
  // Android has no watcher: read again when the app comes back to the front
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') void refreshConfigFile();
  };
  const onHide = (): void => void saveConfigFileNow();
  if (isAndroid()) document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pagehide', onHide);
  return () => {
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('pagehide', onHide);
    for (const stop of stops) stop();
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    stopWriteWatch?.();
    stopWriteWatch = null;
  };
}

/** `settings.jsonc` を既定のエディタで開く */
export async function openConfigFile(): Promise<void> {
  try {
    await saveConfigFileNow();
    await createFile();
    await invoke('config_open');
  } catch (e) {
    throw new Error(messageOf(e));
  }
}

/** ディスク上の `settings.jsonc` を再読み込みして反映する（ファイルの内容を優先する） */
export async function reloadConfigFile(): Promise<boolean> {
  let loaded: Loaded | null;
  // Android: what changed in the shared copy first
  writing = writing.then(async () => void (await share()));
  await writing;
  try {
    loaded = await invoke<Loaded | null>('config_load');
  } catch (e) {
    throw new Error(messageOf(e));
  }
  if (!loaded) return false;
  base = {};
  dirty.clear();
  receive(loaded);
  return true;
}
