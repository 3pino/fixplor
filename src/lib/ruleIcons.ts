import { BRAND_ALIASES, BRAND_ICONS, brandCanonical } from '@3pino/ui-kit-web/brandIcons';
import type { EntryIcon } from '@3pino/explorer-kit';
import { isLucideName, lucideCanonical, searchLucide } from './lucideIcons';

/** アプリのロゴの名前（保存済みの `logo`・`fixplor` も、この名前として読む） */
export const LOGO_ICON = 'fixplor-logo';
const OLD_LOGO = new Set(['logo', 'fixplor']);

export const DEFAULT_ICON = 'file';

/** 独自アイコンと lucide の別名は、今の名前にする */
export const iconName = (name: string): string => {
  if (OLD_LOGO.has(name)) return LOGO_ICON;
  const brand = brandCanonical(name);
  return brand in BRAND_ICONS ? brand : lucideCanonical(name);
};

export function iconOf(name: string | undefined): EntryIcon | undefined {
  if (!name) return undefined;
  const n = iconName(name);
  return n in BRAND_ICONS || isLucideName(n) ? { iconName: n } : undefined;
}

const BRAND_NAMES = Object.keys(BRAND_ICONS).sort();

export function searchIcons(query: string): string[] {
  const terms = query.toLowerCase().split(/[\s-]+/).filter(Boolean);
  const has = (n: string): boolean => terms.every((t) => n.includes(t) || n.replace(/-/g, '').includes(t));
  const brand = BRAND_NAMES.filter((n) => has(n) || Object.entries(BRAND_ALIASES).some(([a, c]) => c === n && has(a)));
  return [...brand, ...searchLucide(query)];
}
