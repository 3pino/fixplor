import { untrack } from 'svelte';
import { captureSlideSnapshot, dirSlideDirection, runSlideTransition, type SlideSnapshot } from './slideAnim';

const SLIDE_WINDOW_MS = 250;

/**
 * 親ビュー・プレビュー・メイン一覧で共有する、階層移動時の左右スライド制御。
 * フォルダが変わる直前にスナップショットを取り、移動先の一覧が描画できたタイミングでスライドする。
 */
export function watchDirSlide(opts: {
  dir: () => string;
  host: () => HTMLElement | undefined;
  target: () => HTMLElement | null | undefined;
  ready?: () => boolean;
  keepPending?: () => boolean;
  beforePlay?: () => void;
}): void {
  let lastDir = untrack(opts.dir);
  let pending: { dir: -1 | 0 | 1; snap: SlideSnapshot | null; at: number } = { dir: 0, snap: null, at: 0 };

  $effect.pre(() => {
    const cur = opts.dir();
    if (cur !== lastDir) {
      const d = dirSlideDirection(lastDir, cur);
      lastDir = cur;
      pending = d === 0 ? { dir: 0, snap: null, at: 0 } : { dir: d, snap: captureSlideSnapshot(opts.host(), opts.target()), at: Date.now() };
    }
  });

  $effect(() => {
    void opts.dir();
    const keep = opts.keepPending ? opts.keepPending() : true;
    const ready = opts.ready ? opts.ready() : true;
    const target = opts.target();
    if (pending.dir === 0) return;
    if (!keep) {
      pending = { dir: 0, snap: null, at: 0 };
      return;
    }
    if (!ready || !target) return;
    const s = pending;
    pending = { dir: 0, snap: null, at: 0 };
    if (Date.now() - s.at > SLIDE_WINDOW_MS) return;
    untrack(() => {
      opts.beforePlay?.();
      runSlideTransition(opts.host(), target, s.snap, s.dir);
    });
  });
}
