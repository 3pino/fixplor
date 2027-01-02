import type { Entry, EntryStyle } from '@3pino/explorer-kit';
import { DIM_OPACITY, hueColor, lookOf, type AppearanceRule, type RuleHome } from './rules';
import { iconOf } from './ruleIcons';

/** ゴミ箱の仮想の項目と、ルールが当たらない項目は null */
export function entryStyleOf(e: Entry, rules: readonly AppearanceRule[], home: RuleHome = null): EntryStyle | null {
  if (rules.length === 0 || e.trash) return null;
  const look = lookOf(e, rules, home);
  if (!look) return null;
  const icon = iconOf(look.icon);
  const color = look.color ?? (look.hue !== undefined ? hueColor(look.hue) : undefined);
  const opacity = look.opacity ? DIM_OPACITY : undefined;
  if (icon === undefined && color === undefined && opacity === undefined) return null;
  return { icon, color, opacity };
}
