import { getItem, setItem } from '@3pino/app-kit-web/core/storage';
import { DEFAULT_DIR_VIEW, parseMenuLayouts, parseView, type ColumnWidths, type MenuLayouts, type SortKey, type ViewMode } from '@3pino/explorer-kit';
import { wslPath } from './fs/mapping';
import type { NetworkRebuild } from './networkJumpIndex';
import { defaultRules, parseRules, withAddedDefaults, type AppearanceRule } from './rules';
import { parseViews, type ViewSettings } from './views';

/** 見た目のルール。保存したものが無ければ、初めから入っているルール（全部消したときは「[]」を保存するので、空のまま） */
const initialRules = (raw: string | null): AppearanceRule[] => (raw === null ? defaultRules() : withAddedDefaults(parseRules(raw)));

/** Reads the stored default view (details when there is none, or for a value it does not know) */
export const parseDefaultView = (raw: string | null): ViewMode => parseView(raw) ?? DEFAULT_DIR_VIEW.view;

/** ネットワークの場所のインデックスの再作成（無ければする） */
export const parseNetworkRebuild = (raw: string | null): NetworkRebuild => (raw === 'battery' || raw === 'off' ? raw : 'on');

// 各デバイスに保存する設定（localStorage）。隠しファイルを出すか・フォルダごとの表示方法と並び順。
// 使うキーは localKeys.ts に登録する（試験が止める）。

const KEYS = { showHidden: 'fixplor.showHidden', foldersFirst: 'fixplor.foldersFirst', dirs: 'fixplor.dirs', defaultView: 'fixplor.defaultView', columns: 'fixplor.columns', menus: 'fixplor.menus', rules: 'fixplor.rules', views: 'fixplor.views', haptics: 'fixplor.haptics', appIcons: 'fixplor.appIcons', networkRebuild: 'fixplor.networkRebuild' } as const;

/** 読む・書く（localStorage を直接は使わず、土台のストレージを通す。使えない環境や容量不足でも落ちない） */
const writeListeners = new Set<(key: string, value: string) => void>();
let syncSuspended = 0;

/** 設定の書き込み通知を購読する（JSONC ファイルへの自動保存用）。戻り値で解除 */
export function onConfigWrite(listener: (key: string, value: string) => void): () => void {
  writeListeners.add(listener);
  return () => writeListeners.delete(listener);
}

/** ファイルからの読み込み中など、自動保存を発火させずに localStorage を更新する */
export function withoutConfigSync<T>(fn: () => T): T {
  syncSuspended++;
  try {
    return fn();
  } finally {
    syncSuspended--;
  }
}

export const read = (key: string): string | null => getItem(key);
export const write = (key: string, value: string): void => {
  setItem(key, value);
  if (syncSuspended === 0) {
    for (const cb of [...writeListeners]) cb(key, value);
  }
};

function parse(raw: string | null): unknown {
  if (raw === null) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** 保存した列の幅を読む（知らない列・数でない値・範囲の外は捨てる） */
export function parseColumns(raw: string | null): ColumnWidths {
  const v = parse(raw);
  const out: ColumnWidths = {};
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return out;
  for (const k of ['name', 'kind', 'size', 'modified', 'created'] as const) {
    const w = (v as Record<string, unknown>)[k];
    if (typeof w === 'number' && Number.isFinite(w) && w >= 24 && w <= 1000) out[k] = Math.round(w);
  }
  return out;
}

export const SORT_KEYS: readonly SortKey[] = ['name', 'kind', 'modified', 'created', 'size'];

/** フォルダを先に並べるか。決めた並び替えの項目だけ持つ（形の違う値は捨てる） */
export function parseFoldersFirst(raw: string | null): Partial<Record<SortKey, boolean>> {
  const v = parse(raw);
  const out: Partial<Record<SortKey, boolean>> = {};
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return out;
  for (const k of SORT_KEYS) {
    const b = (v as Record<string, unknown>)[k];
    if (typeof b === 'boolean') out[k] = b;
  }
  return out;
}

/** Folder views that an earlier version saved under `\\wsl.localhost\…` move to the `\\wsl$\…` key. The later, more recent, entry wins */
function savedDirViews(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const out = new Map<string, unknown>();
  for (const [dir, view] of Object.entries(raw)) {
    const key = wslPath(dir);
    out.delete(key);
    out.set(key, view);
  }
  return Object.fromEntries(out);
}

class Settings {
  #foldersFirst = $state.raw<Partial<Record<SortKey, boolean>>>(parseFoldersFirst(read(KEYS.foldersFirst)));
  #showHidden = $state(read(KEYS.showHidden) === '1');
  /** フォルダごとの表示（形は共有の部品が確認する。壊れた値は既定になる） */
  #dirs = $state.raw<unknown>(savedDirViews(parse(read(KEYS.dirs))));
  #defaultView = $state<ViewMode>(parseDefaultView(read(KEYS.defaultView)));

  #columns = $state.raw<ColumnWidths>(parseColumns(read(KEYS.columns)));
  #menus = $state.raw<MenuLayouts>(parseMenuLayouts(read(KEYS.menus)));
  #rules = $state.raw<AppearanceRule[]>(initialRules(read(KEYS.rules)));
  #views = $state.raw<ViewSettings>(parseViews(read(KEYS.views)));
  #haptics = $state(read(KEYS.haptics) !== '0');
  #appIcons = $state(read(KEYS.appIcons) !== '0');
  #networkRebuild = $state<NetworkRebuild>(parseNetworkRebuild(read(KEYS.networkRebuild)));

  get showHidden(): boolean {
    return this.#showHidden;
  }
  set showHidden(on: boolean) {
    this.#showHidden = on;
    write(KEYS.showHidden, on ? '1' : '0');
  }

  /** この並び替えの項目で、フォルダを先に並べるか（決めていなければ、名前の順のときだけ先） */
  foldersFirst(key: SortKey): boolean {
    return this.#foldersFirst[key] ?? key === 'name';
  }
  setFoldersFirst(key: SortKey, on: boolean): void {
    this.#foldersFirst = { ...this.#foldersFirst, [key]: on };
    write(KEYS.foldersFirst, JSON.stringify(this.#foldersFirst));
  }

  get columns(): ColumnWidths {
    return this.#columns;
  }
  set columns(widths: ColumnWidths) {
    this.#columns = widths;
    write(KEYS.columns, JSON.stringify(widths));
  }

  get menus(): MenuLayouts {
    return this.#menus;
  }
  set menus(layouts: MenuLayouts) {
    this.#menus = layouts;
    write(KEYS.menus, JSON.stringify(layouts));
  }

  /** 見た目のルール（上のものほど優先） */
  get rules(): AppearanceRule[] {
    return this.#rules;
  }
  set rules(list: AppearanceRule[]) {
    this.#rules = list;
    write(KEYS.rules, JSON.stringify(list));
  }

  /** 長押しでメニューを出すときに振動するか（Android。既定はする） */
  get haptics(): boolean {
    return this.#haptics;
  }
  set haptics(on: boolean) {
    this.#haptics = on;
    write(KEYS.haptics, on ? '1' : '0');
  }

  /** アプリのファイル（exe・apk など）を、ファイルごとのアイコンで表示するか（既定はする） */
  get appIcons(): boolean {
    return this.#appIcons;
  }
  set appIcons(on: boolean) {
    this.#appIcons = on;
    write(KEYS.appIcons, on ? '1' : '0');
  }

  /** このデバイスでネットワークの場所のインデックスを再作成するか（他のデバイスとはそろえないので、settings.jsonc には入れない） */
  get networkRebuild(): NetworkRebuild {
    return this.#networkRebuild;
  }
  set networkRebuild(value: NetworkRebuild) {
    this.#networkRebuild = value;
    write(KEYS.networkRebuild, value);
  }

  get views(): ViewSettings {
    return this.#views;
  }
  set views(v: ViewSettings) {
    this.#views = v;
    write(KEYS.views, JSON.stringify(v));
  }

  get dirs(): unknown {
    return this.#dirs;
  }
  set dirs(map: unknown) {
    this.#dirs = map;
    write(KEYS.dirs, JSON.stringify(map));
  }

  /** The view of a folder where none was chosen */
  get defaultView(): ViewMode {
    return this.#defaultView;
  }
  set defaultView(view: ViewMode) {
    this.#defaultView = view;
    write(KEYS.defaultView, view);
  }

  /** 保存した値（JSONC 設定ファイル読み込み後など）を読み直す */
  reload(): void {
    this.#foldersFirst = parseFoldersFirst(read(KEYS.foldersFirst));
    this.#showHidden = read(KEYS.showHidden) === '1';
    this.#dirs = savedDirViews(parse(read(KEYS.dirs)));
    this.#defaultView = parseDefaultView(read(KEYS.defaultView));
    this.#columns = parseColumns(read(KEYS.columns));
    this.#menus = parseMenuLayouts(read(KEYS.menus));
    this.#rules = initialRules(read(KEYS.rules));
    this.#views = parseViews(read(KEYS.views));
    this.#haptics = read(KEYS.haptics) !== '0';
    this.#appIcons = read(KEYS.appIcons) !== '0';
    this.#networkRebuild = parseNetworkRebuild(read(KEYS.networkRebuild));
  }
}

export const settings = new Settings();
