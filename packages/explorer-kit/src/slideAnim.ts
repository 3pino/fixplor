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
const SLIDE_PX = 24;

export type SlideSnapshot = {
  ghost: HTMLElement;
  left: number;
  top: number;
  width: number;
  height: number;
};

const activeCleanups = new WeakMap<HTMLElement, () => void>();

/** 更新前の対象要素を複製し、ホストの可視領域基準の位置を記録する */
export function captureSlideSnapshot(host: HTMLElement | undefined, target: HTMLElement | null | undefined): SlideSnapshot | null {
  if (!host || !target) return null;
  const ghost = target.cloneNode(true) as HTMLElement;
  ghost.removeAttribute('id');
  for (const el of ghost.querySelectorAll('[id]')) el.removeAttribute('id');
  const hr = host.getBoundingClientRect();
  const tr = target.getBoundingClientRect();
  return {
    ghost,
    left: tr.left - (hr.left + host.clientLeft),
    top: tr.top - (hr.top + host.clientTop),
    width: tr.width,
    height: tr.height,
  };
}

/**
 * 階層の上下移動時に、古い一覧の複製を可視領域内で横へ避けつつ、新しい一覧の要素だけを反対側から滑り込ませる。
 * ホスト自体（スクロールバー・余白・枠）は動かさず、実際の DOM も即座に切り替えるためフォーカスや操作を邪魔しない。
 */
export function runSlideTransition(
  host: HTMLElement | undefined,
  target: HTMLElement | null | undefined,
  snapshot: SlideSnapshot | null,
  dir: -1 | 0 | 1,
): void {
  if (!host || !target || dir === 0 || reducedMotion()) return;
  if (typeof target.animate !== 'function') return;

  activeCleanups.get(host)?.();

  const prevPos = host.style.position;
  const prevOverflowX = host.style.overflowX;
  const prevOverflowY = host.style.overflowY;
  const changedPos = getComputedStyle(host).position === 'static';
  // 一覧の translateX やサブピクセル丸めによる一時的なスクロールバー出現（終了時のガタつき）を防ぐ
  const lockX = host.scrollWidth <= host.clientWidth;
  const lockY = host.scrollHeight <= host.clientHeight;
  if (changedPos) host.style.position = 'relative';
  if (lockX) host.style.overflowX = 'hidden';
  if (lockY) host.style.overflowY = 'hidden';

  let overlay: HTMLDivElement | null = null;
  let ghostAnim: Animation | undefined;
  let targetAnim: Animation | undefined;
  let remaining = 0;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (activeCleanups.get(host) === cleanup) activeCleanups.delete(host);
    if (ghostAnim) {
      ghostAnim.onfinish = null;
      ghostAnim.oncancel = null;
      ghostAnim.cancel?.();
    }
    if (targetAnim) {
      targetAnim.onfinish = null;
      targetAnim.oncancel = null;
      targetAnim.cancel?.();
    }
    overlay?.remove();
    overlay = null;
    if (changedPos) host.style.position = prevPos;
    if (lockX) host.style.overflowX = prevOverflowX;
    if (lockY) host.style.overflowY = prevOverflowY;
  };
  const finishAnim = () => {
    remaining -= 1;
    if (remaining <= 0) cleanup();
  };
  activeCleanups.set(host, cleanup);

  if (snapshot) {
    overlay = document.createElement('div');
    overlay.setAttribute('aria-hidden', 'true');
    const leftCss = host.scrollLeft === 0 ? 'left:0;width:100%;' : `left:${host.scrollLeft}px;width:${Math.min(host.clientWidth, Math.max(0, host.scrollWidth - host.scrollLeft))}px;`;
    const topCss = host.scrollTop === 0 ? 'top:0;height:100%;' : `top:${host.scrollTop}px;height:${Math.min(host.clientHeight, Math.max(0, host.scrollHeight - host.scrollTop))}px;`;
    overlay.style.cssText = `position:absolute;${topCss}${leftCss}pointer-events:none;overflow:hidden;z-index:2;`;
    const g = snapshot.ghost;
    g.style.position = 'absolute';
    g.style.left = `${snapshot.left}px`;
    g.style.top = `${snapshot.top}px`;
    g.style.margin = '0';
    g.style.pointerEvents = 'none';
    if (snapshot.width > 0) g.style.width = `${snapshot.width}px`;
    if (snapshot.height > 0) g.style.height = `${snapshot.height}px`;
    overlay.appendChild(g);
    host.appendChild(overlay);
    ghostAnim = g.animate(
      [
        { transform: 'translateX(0)', opacity: 1 },
        { transform: `translateX(${-dir * SLIDE_PX}px)`, opacity: 0 },
      ],
      { duration: SLIDE_MS, easing: 'ease-out', fill: 'forwards' },
    );
    remaining += 1;
    ghostAnim.onfinish = finishAnim;
    ghostAnim.oncancel = finishAnim;
  }

  targetAnim = target.animate(
    [
      { transform: `translateX(${dir * SLIDE_PX}px)`, opacity: 0.45 },
      { transform: 'translateX(0)', opacity: 1 },
    ],
    { duration: SLIDE_MS, easing: 'ease-out' },
  );
  remaining += 1;
  targetAnim.onfinish = finishAnim;
  targetAnim.oncancel = finishAnim;
}
