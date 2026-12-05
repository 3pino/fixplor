import { createHaptics } from '@3pino/app-kit-web/core/haptics';
import { setHaptics } from '@3pino/ui-kit-web/haptics';
import { settings } from './settings.svelte';

// 長押しで出すメニューの合図の短い振動。設定の「長押しで振動」を切ると振動しない（共通部品の並べ替えの長押しも同じ）。
// 仕組みは土台（@3pino/app-kit-web/core/haptics）と、tauri-kit の haptics プラグイン（Android ではネイティブで鳴らし、サイレント・集中モードでも止める）。
// 振動できない環境（デスクトップなど）では何も起きない。

const haptics = createHaptics({
  isEnabled: () => settings.haptics,
  // 設定が変わるたびに、ネイティブへ送る（$effect は、読んだ値が変わるたびに走る）
  subscribe: (notify) =>
    $effect.root(() => {
      $effect(() => {
        void settings.haptics;
        notify();
      });
    }),
});

let started = false;

/** 共通部品の振動を、この振動にし、設定をネイティブへ送り始める（1 回だけ） */
export function startHaptics(): void {
  if (started) return;
  started = true;
  setHaptics(haptics.vibrate);
  haptics.start();
}

/** 長押しのメニューが出たときの合図 */
export function menuHaptic(): void {
  startHaptics();
  haptics.vibrate(15);
}
