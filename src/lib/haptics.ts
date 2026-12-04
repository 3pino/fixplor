import { setHaptics, vibrate } from '@3pino/ui-kit-web/haptics';
import { settings } from './settings.svelte';

// 長押しで出すメニューの合図の短い振動。設定の「長押しで振動」を切ると振動しない（共通部品の並べ替えの長押しも同じ）。
// 振動できない環境（デスクトップなど）では何も起きない。

let started = false;

/** 共通部品の振動を、設定に従わせる（1 回だけ） */
export function startHaptics(): void {
  if (started) return;
  started = true;
  const base = setHaptics(null);
  setHaptics((ms) => {
    if (settings.haptics) base(ms);
  });
}

/** 長押しのメニューが出たときの合図 */
export function menuHaptic(): void {
  startHaptics();
  vibrate(15);
}
