import { createHaptics } from '@3pino/app-kit-web/core/haptics';
import { setHaptics } from '@3pino/ui-kit-web/haptics';
import { settings } from './settings.svelte';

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

export function menuHaptic(): void {
  startHaptics();
  haptics.vibrate(15);
}
