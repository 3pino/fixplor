// 右クリックのメニューの並びと表示（利用者が決める）。見た目は持たない。
// 項目は、ID で呼ぶ。出す条件（選んだ数・書けるか・貼れるか など）は、部品が決める。ここで決めるのは、順番と「出さない」だけ。

/** 出すとき（上端の行）。normal: 選んでいないときだけ / selected: 選んでいるときだけ。決めていなければ、いつも */
export type ShowWhen = 'normal' | 'selected';

export type MenuLayout = {
  /** 並べた順の ID（ここに無い項目は、既定の順で、最後に続く） */
  order?: readonly string[];
  hidden?: readonly string[];
  /** 選んでいるかどうかで出し分ける項目（上端の行だけ） */
  when?: Readonly<Record<string, ShowWhen>>;
};

export type MenuLayouts = { entry?: MenuLayout; space?: MenuLayout; header?: MenuLayout; popup?: MenuLayout };

export type MenuItemDef = { id: string; label: string };

/** 項目の右クリックのメニューにある項目（既定の順）。`app` は、本体が足す項目（entryMenu）のまとまり */
export const ENTRY_MENU_ITEMS: readonly MenuItemDef[] = [
  { id: 'copy', label: 'コピー' },
  { id: 'cut', label: '切り取り' },
  { id: 'pasteInto', label: 'フォルダへ貼り付け' },
  { id: 'rename', label: '名前の変更' },
  { id: 'restore', label: '元へ戻す' },
  { id: 'delete', label: '削除' },
  { id: 'openWith', label: 'アプリを選択して開く' },
  { id: 'extract', label: 'ここに解凍' },
  { id: 'compressZip', label: 'zip 圧縮' },
  { id: 'compress7z', label: '7z 圧縮' },
  { id: 'compress', label: '圧縮…' },
  { id: 'shortcut', label: 'ショートカットを作成' },
  { id: 'properties', label: 'プロパティ' },
  { id: 'app', label: 'ブックマークなど' },
];

/** 既定の項目右クリックメニューでは `compressZip` / `compress7z` は出さず、`compress`（「圧縮…」）のみ出す */
export const ENTRY_DEFAULT_HIDDEN: readonly string[] = ['compressZip', 'compress7z'];

export const entryLayout = (layout?: MenuLayout): MenuLayout => layout ?? { order: [], hidden: [...ENTRY_DEFAULT_HIDDEN] };

/** 右端の ≡ のメニューにある項目（既定の順）。上端の行とほぼ同じ。戻る・進む・上へ・隠しファイルは、本体が足す（`menu`） */
export const POPUP_MENU_ITEMS: readonly MenuItemDef[] = [
  { id: 'hidden', label: '隠しファイルの表示' },
  { id: 'newFile', label: '新しいファイル' },
  { id: 'newFolder', label: '新しいフォルダ' },
  { id: 'view', label: '表示' },
  { id: 'sort', label: '並び替え' },
  { id: 'back', label: '戻る' },
  { id: 'forward', label: '進む' },
  { id: 'up', label: '上のフォルダへ' },
  { id: 'reload', label: '再読み込み' },
  { id: 'selectAll', label: 'すべて選ぶ' },
  { id: 'copy', label: 'コピー' },
  { id: 'cut', label: '切り取り' },
  { id: 'paste', label: '貼り付け' },
  { id: 'delete', label: '削除' },
  { id: 'search', label: '検索' },
];

export const POPUP_DEFAULT_HIDDEN: readonly string[] = ['back', 'forward', 'up', 'reload', 'selectAll', 'copy', 'cut', 'paste', 'delete', 'search'];

export const popupLayout = (layout?: MenuLayout): MenuLayout => layout ?? { order: [], hidden: [...POPUP_DEFAULT_HIDDEN] };

export const SPACE_MENU_ITEMS: readonly MenuItemDef[] = [
  { id: 'upload', label: 'アップロード' },
  { id: 'newFile', label: '新しいファイル' },
  { id: 'paste', label: '貼り付け' },
];

/**
 * 上端の行にある部品（既定の順）。戻る・進む・上へ・隠しファイルは、本体が足す（`headerItem`）。
 * パスは、残りの幅を使う。右端の ≡（メニュー）は、いつも出す
 */
export const HEADER_ITEMS: readonly MenuItemDef[] = [
  { id: 'back', label: '戻る' },
  { id: 'forward', label: '進む' },
  { id: 'up', label: '上のフォルダへ' },
  { id: 'reload', label: '再読み込み' },
  { id: 'path', label: 'パス' },
  { id: 'selectAll', label: 'すべて選ぶ' },
  { id: 'copy', label: 'コピー' },
  { id: 'cut', label: '切り取り' },
  { id: 'paste', label: '貼り付け' },
  { id: 'delete', label: '削除' },
  { id: 'search', label: '検索' },
  { id: 'sort', label: '並び替え' },
  { id: 'hidden', label: '隠しファイルの表示' },
  { id: 'newFile', label: '新しいファイル' },
  { id: 'newFolder', label: '新しいフォルダ' },
];

export const HEADER_DEFAULT_HIDDEN: readonly string[] = ['hidden', 'newFile', 'newFolder'];

/** タッチの画面（Android）の既定: 移動とパスは選んでいないときだけ、選んだ項目の操作は選んでいるときだけ */
export const HEADER_TOUCH_WHEN: Readonly<Record<string, ShowWhen>> = {
  back: 'normal',
  forward: 'normal',
  up: 'normal',
  reload: 'normal',
  path: 'normal',
  sort: 'normal',
  selectAll: 'selected',
  copy: 'selected',
  cut: 'selected',
  paste: 'selected',
  delete: 'selected',
};

/** 上端の行の並び。決めていなければ既定（touch は、タッチの画面の既定） */
export const headerLayout = (layout?: MenuLayout, touch = false): MenuLayout =>
  layout ?? { order: [], hidden: [...HEADER_DEFAULT_HIDDEN], ...(touch ? { when: { ...HEADER_TOUCH_WHEN } } : {}) };

/** いま出す項目（並んだ順）。selecting は、選んでいるとき */
export function headerShown(defaults: readonly string[], layout: MenuLayout, selecting: boolean): string[] {
  const when = layout.when ?? {};
  return applyMenuLayout(defaults, layout).filter((id) => when[id] === undefined || (when[id] === 'selected') === selecting);
}

/** 項目 1 つの出し方を変える（hidden: 出さない / normal: 選んでいないとき / selected: 選んでいるとき / always: いつも） */
export function setShowMode(layout: MenuLayout | undefined, id: string, mode: 'hidden' | ShowWhen | 'always'): MenuLayout {
  const { order, hidden } = setMenuHidden(layout, id, mode === 'hidden');
  const { [id]: _gone, ...rest } = layout?.when ?? {};
  const when = mode === 'normal' || mode === 'selected' ? { ...rest, [id]: mode } : rest;
  return { order, hidden, ...(Object.keys(when).length > 0 ? { when } : {}) };
}

/** 項目 1 つの出し方 */
export function showModeOf(layout: MenuLayout | undefined, id: string): 'hidden' | ShowWhen | 'always' {
  if (layout?.hidden?.includes(id)) return 'hidden';
  return layout?.when?.[id] ?? 'always';
}

/** 表示の順（出さない項目も含む）。知らない ID は捨て、並べていない項目は、既定の順で後ろに続く */
export function menuOrder(defaults: readonly string[], layout?: MenuLayout): string[] {
  const known = new Set(defaults);
  const out: string[] = [];
  for (const id of layout?.order ?? []) if (known.has(id) && !out.includes(id)) out.push(id);
  for (const id of defaults) if (!out.includes(id)) out.push(id);
  return out;
}

export function applyMenuLayout(defaults: readonly string[], layout?: MenuLayout): string[] {
  const hidden = new Set(layout?.hidden ?? []);
  return menuOrder(defaults, layout).filter((id) => !hidden.has(id));
}

export function reorderMenu(defaults: readonly string[], layout: MenuLayout | undefined, id: string, toIndex: number): MenuLayout {
  const order = menuOrder(defaults, layout).filter((x) => x !== id);
  order.splice(Math.max(0, Math.min(order.length, toIndex)), 0, id);
  return { order, hidden: [...(layout?.hidden ?? [])], ...(layout?.when ? { when: { ...layout.when } } : {}) };
}

export function setMenuHidden(layout: MenuLayout | undefined, id: string, hidden: boolean): MenuLayout {
  const rest = (layout?.hidden ?? []).filter((x) => x !== id);
  return { order: [...(layout?.order ?? [])], hidden: hidden ? [...rest, id] : rest, ...(layout?.when ? { when: { ...layout.when } } : {}) };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** 保存した文字から読む（壊れていれば空） */
export function parseMenuLayouts(raw: string | null): MenuLayouts {
  if (raw === null) return {};
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (!v || typeof v !== 'object') return {};
    const one = (x: unknown): MenuLayout | undefined => {
      if (!x || typeof x !== 'object') return undefined;
      const o = x as Record<string, unknown>;
      const when: Record<string, ShowWhen> = {};
      if (o.when && typeof o.when === 'object') for (const [k, v] of Object.entries(o.when)) if (v === 'normal' || v === 'selected') when[k] = v;
      return { order: strings(o.order), hidden: strings(o.hidden), ...(Object.keys(when).length > 0 ? { when } : {}) };
    };
    return { entry: one(v.entry), space: one(v.space), header: one(v.header), popup: one(v.popup) };
  } catch {
    return {};
  }
}
