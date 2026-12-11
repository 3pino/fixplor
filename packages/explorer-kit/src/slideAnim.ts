/** 上下の階層への移動方向（+1: 子へ潜る・左へ避ける / -1: 親へ上がる・右へ避ける / 0: 関係ない移動） */
export function dirSlideDirection(from: string, to: string): -1 | 0 | 1 {
  if (from === to) return 0;
  if (from === '' || to.startsWith(from + '/')) return 1;
  if (to === '' || from.startsWith(to + '/')) return -1;
  return 0;
}

export function reducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

const SLIDE_MS = 180;
const SLIDE_PX = 32;

/**
 * 階層の上下移動時に、古い表示のゴーストを横へ避けつつ新しい表示を反対側から滑り込ませる。
 * 実際の DOM は即座に切り替わるため、フォーカスやテスト・要素検索を邪魔しない。
 */
export function runSlideTransition(
  host: HTMLElement | undefined,
  ghostHtml: string | null,
  dir: -1 | 0 | 1,
): void {
  if (!host || dir === 0 || reducedMotion()) return;
  if (typeof host.animate !== 'function') return;

  if (ghostHtml) {
    const overlay = document.createElement('div');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:2;';
    overlay.innerHTML = ghostHtml;
    const prevPos = host.style.position;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.appendChild(overlay);
    const anim = overlay.animate(
      [
        { transform: 'translateX(0)', opacity: 1 },
        { transform: `translateX(${-dir * SLIDE_PX}px)`, opacity: 0 },
      ],
      { duration: SLIDE_MS, easing: 'ease-out', fill: 'forwards' },
    );
    const cleanup = () => {
      overlay.remove();
      if (prevPos === '') host.style.position = '';
    };
    anim.onfinish = cleanup;
    anim.oncancel = cleanup;
  }

  host.animate(
    [
      { transform: `translateX(${dir * SLIDE_PX}px)`, opacity: 0.25 },
      { transform: 'translateX(0)', opacity: 1 },
    ],
    { duration: SLIDE_MS, easing: 'ease-out' },
  );
}
