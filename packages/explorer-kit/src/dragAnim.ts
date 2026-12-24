/**
 * Shared drag animation controller for both Android and desktop (Windows / Linux).
 * Reads every visual metric, duration, and easing live from drag.css custom properties.
 * Handles:
 *  - grab (selected rows / attachments fly into the card; card pops in)
 *  - dropInto (card flies into target folder icon; icon bounces & row flashes)
 *  - dropBack (card dissolves; flyers return to original rects)
 *  - collapseRows (only after a successful move) & restoreRows (fail/confirm/cancel/copy)
 *  - strict cleanup on cancel, external drop, resize, refresh, or unmount
 */

export type DragAnimMode = 'touch' | 'mouse';

export type DragDesignTokens = {
  ghostW: number;
  ghostH: number;
  ghostY: number;
  ghostXMouse: number;
  ghostYMouse: number;
  hintGap: number;
  hintGapMouse: number;
  grabMs: number;
  intoMs: number;
  backMs: number;
  staggerMs: number;
  easeGrab: string;
  easeInto: string;
  easeBack: string;
};

export type DragGrabOptions = {
  x: number;
  y: number;
  mode: DragAnimMode;
  /** Source DOM elements (selected rows or chat attachment element). */
  sources: readonly HTMLElement[];
  /** Optional class to add to original elements while dragging (defaults to 'is-dragging'). */
  draggingClass?: string;
  /** Optional SVG markup / HTML string for the card icon box. */
  iconHtml: string;
  /** Optional HTML string for the card label (already escaped/formatted). */
  labelHtml: string;
  /** True when dragging multiple items (renders stacked back card). */
  many: boolean;
  /**
   * When true (Android native DragShadowBuilder handles the visible card),
   * WebView hides .ghost-card during grab/drag and only animates the .flyer clones
   * so there is never a double card.
   */
  nativeCard?: boolean;
};

export const MAX_DRAG_FLYERS = 6;

const DEFAULT_TOKENS: DragDesignTokens = {
  ghostW: 240,
  ghostH: 46,
  ghostY: 0,
  ghostXMouse: 18,
  ghostYMouse: 18,
  hintGap: 48,
  hintGapMouse: 14,
  grabMs: 260,
  intoMs: 260,
  backMs: 300,
  staggerMs: 25,
  easeGrab: 'cubic-bezier(.3, 0, .1, 1)',
  easeInto: 'cubic-bezier(.5, 0, .8, .4)',
  easeBack: 'cubic-bezier(.2, .8, .2, 1)',
};

function parseNum(raw: string, fallback: number): number {
  const n = parseFloat(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

function parseMs(raw: string, fallback: number): number {
  const t = raw.trim().toLowerCase();
  if (!t) return fallback;
  const n = parseFloat(t);
  if (!Number.isFinite(n)) return fallback;
  return t.endsWith('ms') ? n : t.endsWith('s') ? n * 1000 : n;
}

/** Read current drag design CSS custom properties from :root. */
export function readDragDesignTokens(): DragDesignTokens {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return { ...DEFAULT_TOKENS };
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return {
    ghostW: parseNum(v('--ghost-w'), DEFAULT_TOKENS.ghostW),
    ghostH: parseNum(v('--ghost-h'), DEFAULT_TOKENS.ghostH),
    ghostY: parseNum(v('--ghost-y'), DEFAULT_TOKENS.ghostY),
    ghostXMouse: parseNum(v('--ghost-x-mouse'), DEFAULT_TOKENS.ghostXMouse),
    ghostYMouse: parseNum(v('--ghost-y-mouse'), DEFAULT_TOKENS.ghostYMouse),
    hintGap: parseNum(v('--hint-gap'), DEFAULT_TOKENS.hintGap),
    hintGapMouse: parseNum(v('--hint-gap-mouse'), DEFAULT_TOKENS.hintGapMouse),
    grabMs: parseMs(v('--grab-ms'), DEFAULT_TOKENS.grabMs),
    intoMs: parseMs(v('--into-ms'), DEFAULT_TOKENS.intoMs),
    backMs: parseMs(v('--back-ms'), DEFAULT_TOKENS.backMs),
    staggerMs: parseMs(v('--stagger-ms'), DEFAULT_TOKENS.staggerMs),
    easeGrab: v('--ease-grab') || DEFAULT_TOKENS.easeGrab,
    easeInto: v('--ease-into') || DEFAULT_TOKENS.easeInto,
    easeBack: v('--ease-back') || DEFAULT_TOKENS.easeBack,
  };
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function isRectVisibleInViewport(r: DOMRect, vw: number, vh: number): boolean {
  if (r.width <= 0 || r.height <= 0) return false;
  return r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
}

/**
 * Filter source elements to those currently visible in the viewport, capped at `limit`.
 * Prevents DOM/animation jank when hundreds of rows are selected.
 */
export function selectVisibleFlyerSources(
  sources: readonly HTMLElement[],
  limit = MAX_DRAG_FLYERS,
  vw = typeof window !== 'undefined' ? window.innerWidth : 1024,
  vh = typeof window !== 'undefined' ? window.innerHeight : 768,
): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const el of sources) {
    if (!el.isConnected) continue;
    const r = el.getBoundingClientRect();
    if (!isRectVisibleInViewport(r, vw, vh)) continue;
    out.push(el);
    if (out.length >= limit) break;
  }
  return out;
}

type SavedSource = { el: HTMLElement; rect: DOMRect };

function runAnim(
  el: Element,
  keyframes: Keyframe[],
  opts: KeyframeAnimationOptions,
): Animation | null {
  if (typeof el.animate !== 'function') return null;
  try {
    return el.animate(keyframes, { fill: 'both', ...opts });
  } catch {
    return null;
  }
}

async function waitAnims(anims: readonly (Animation | null)[]): Promise<void> {
  const live = anims.filter((a): a is Animation => a !== null);
  if (live.length === 0) return;
  await Promise.all(
    live.map((a) =>
      a.finished.catch(() => {
        // Cancelled animations resolve cleanly as aborted.
      }),
    ),
  );
}

/**
 * Compute card offset relative to cursor/finger position in CSS px.
 * In mouse mode, flips if the card would overflow the right or bottom viewport edge.
 */
export function computeCardOffset(
  x: number,
  y: number,
  mode: DragAnimMode,
  tokens: DragDesignTokens,
  vw = typeof window !== 'undefined' ? window.innerWidth : 1024,
  vh = typeof window !== 'undefined' ? window.innerHeight : 768,
): { left: number; top: number } {
  if (mode === 'touch') {
    return { left: -tokens.ghostW / 2, top: tokens.ghostY - tokens.ghostH / 2 };
  }
  let left = tokens.ghostXMouse;
  let top = tokens.ghostYMouse;
  if (x + left + tokens.ghostW > vw - 8) left = -(tokens.ghostXMouse + tokens.ghostW);
  if (y + top + tokens.ghostH > vh - 8) top = -(tokens.ghostYMouse + tokens.ghostH);
  return { left, top };
}

export class DragAnimator {
  private ghost: HTMLDivElement | null = null;
  private card: HTMLDivElement | null = null;
  private iconEl: HTMLSpanElement | null = null;
  private labelEl: HTMLSpanElement | null = null;
  private flyers: HTMLElement[] = [];
  private activeAnims: Animation[] = [];
  private savedSources: SavedSource[] = [];
  private draggingEls: HTMLElement[] = [];
  private collapsingAnims: { el: HTMLElement; anim: Animation; prevOverflow: string }[] = [];
  private draggingClass = 'is-dragging';
  private at = { x: 0, y: 0 };
  private mode: DragAnimMode = 'touch';
  private nativeCard = false;
  private active = false;
  private seq = 0;

  private ensureDom(): void {
    if (this.ghost?.isConnected || typeof document === 'undefined') return;
    const ghost = document.createElement('div');
    ghost.className = 'ghost';
    ghost.hidden = true;
    ghost.setAttribute('aria-hidden', 'true');

    const card = document.createElement('div');
    card.className = 'ghost-card';

    const icon = document.createElement('span');
    icon.className = 'ghost-icon';

    const label = document.createElement('span');
    label.className = 'ghost-label';

    card.append(icon, label);
    ghost.append(card);
    document.body.append(ghost);

    this.ghost = ghost;
    this.card = card;
    this.iconEl = icon;
    this.labelEl = label;
  }

  private clearFlyers(): void {
    for (const f of this.flyers) f.remove();
    this.flyers = [];
  }

  private cancelAnims(): void {
    for (const a of this.activeAnims) {
      try {
        a.cancel();
      } catch {}
    }
    this.activeAnims = [];
    if (this.card) {
      try {
        for (const a of this.card.getAnimations?.() ?? []) a.cancel();
      } catch {}
    }
  }

  private clearDraggingClasses(): void {
    for (const el of this.draggingEls) {
      el.classList.remove(this.draggingClass);
    }
    this.draggingEls = [];
  }

  private cancelCollapses(): void {
    for (const c of this.collapsingAnims) {
      try {
        c.anim.cancel();
      } catch {}
      c.el.style.overflow = c.prevOverflow;
    }
    this.collapsingAnims = [];
  }

  private positionGhost(x: number, y: number, tokens: DragDesignTokens): void {
    this.at = { x, y };
    if (!this.ghost || !this.card) return;
    this.ghost.style.left = `${x}px`;
    this.ghost.style.top = `${y}px`;
    if (this.mode === 'mouse') {
      const off = computeCardOffset(x, y, 'mouse', tokens);
      this.card.style.left = `${off.left}px`;
      this.card.style.top = `${off.top}px`;
      this.card.style.translate = '0 0';
    } else {
      this.card.style.left = '';
      this.card.style.top = '';
      this.card.style.translate = '';
    }
  }

  private buildFlyers(
    sources: readonly SavedSource[],
    tokens: DragDesignTokens,
  ): { el: HTMLElement; row: Keyframe; card: Keyframe }[] {
    this.clearFlyers();
    if (!this.ghost || !this.card) return [];
    const off = computeCardOffset(this.at.x, this.at.y, this.mode, tokens);
    const cardBox: Keyframe = {
      left: `${off.left}px`,
      top: `${off.top}px`,
      width: `${tokens.ghostW}px`,
      height: `${tokens.ghostH}px`,
    };
    return sources.map(({ el, rect }) => {
      const clone = el.cloneNode(true) as HTMLElement;
      clone.classList.remove(this.draggingClass, 'is-drag-armed', 'file-explorer-item-drag-armed', 'file-explorer-item-dragging', 'file-explorer-item-drag-target');
      if (clone.dataset?.dragState) delete clone.dataset.dragState;
      clone.removeAttribute('id');
      clone.querySelectorAll?.('[id]').forEach((n) => n.removeAttribute('id'));
      clone.classList.add('flyer');
      this.ghost!.insertBefore(clone, this.card);
      this.flyers.push(clone);
      return {
        el: clone,
        row: {
          left: `${rect.left - this.at.x}px`,
          top: `${rect.top - this.at.y}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        },
        card: cardBox,
      };
    });
  }

  get isActive(): boolean {
    return this.active;
  }

  get lastPosition(): { x: number; y: number } {
    return { ...this.at };
  }

  get flyerCount(): number {
    return this.flyers.length;
  }

  /** Start dragging: animate visible source clones flying into the card. */
  grab(opts: DragGrabOptions): void {
    this.reset();
    this.ensureDom();
    if (!this.ghost || !this.card || !this.iconEl || !this.labelEl) return;

    const mySeq = ++this.seq;
    const tokens = readDragDesignTokens();
    this.mode = opts.mode;
    this.nativeCard = !!opts.nativeCard;
    this.draggingClass = opts.draggingClass ?? 'is-dragging';
    this.active = true;

    this.card.classList.toggle('ghost-many', opts.many);
    this.ghost.classList.toggle('ghost-pointer', opts.mode === 'mouse');
    this.iconEl.innerHTML = opts.iconHtml;
    this.labelEl.innerHTML = opts.labelHtml;

    const visible = selectVisibleFlyerSources(opts.sources, MAX_DRAG_FLYERS);
    this.savedSources = visible.map((el) => ({ el, rect: el.getBoundingClientRect() }));

    this.positionGhost(opts.x, opts.y, tokens);
    this.ghost.hidden = false;
    // On Android native drag, the OS DragShadowBuilder renders the card itself.
    this.card.hidden = this.nativeCard;

    for (const el of opts.sources) {
      el.classList.add(this.draggingClass);
      this.draggingEls.push(el);
    }

    if (prefersReducedMotion()) {
      this.clearFlyers();
      return;
    }

    const built = this.buildFlyers(this.savedSources, tokens);
    const anims: Animation[] = [];
    for (let i = 0; i < built.length; i++) {
      const f = built[i];
      const a = runAnim(
        f.el,
        [{ ...f.row, opacity: 1 }, { opacity: 1, offset: 0.7 }, { ...f.card, opacity: 0 }],
        { duration: tokens.grabMs, delay: i * tokens.staggerMs, easing: tokens.easeGrab },
      );
      if (a) anims.push(a);
    }

    if (!this.nativeCard) {
      const cardAnim = runAnim(
        this.card,
        [
          { opacity: 0, transform: 'scale(.92)' },
          { opacity: 0, transform: 'scale(.92)', offset: 0.45 },
          { opacity: 1, transform: 'scale(1.05)', offset: 0.8 },
          { opacity: 1, transform: 'none' },
        ],
        { duration: tokens.grabMs * 1.25 },
      );
      if (cardAnim) anims.push(cardAnim);
    }

    this.activeAnims = anims;
    void waitAnims(anims).then(() => {
      if (this.seq !== mySeq) return;
      this.clearFlyers();
      this.activeAnims = [];
      if (this.nativeCard && this.ghost) this.ghost.hidden = true;
    });
  }

  /** Follow the finger or cursor. */
  move(x: number, y: number): void {
    if (!this.active || !this.ghost) return;
    if (this.nativeCard && this.flyers.length === 0) {
      this.at = { x, y };
      return;
    }
    this.positionGhost(x, y, readDragDesignTokens());
  }

  /**
   * Drop into a folder/target: suck the card into the target icon, bounce the icon,
   * and flash the folder row. Does NOT block the actual move/copy transfer.
   * Original rows stay dimmed until collapseRows() (move success) or restoreRows() (fail/cancel/copy).
   */
  async dropInto(
    targetEl: HTMLElement | null,
    pos?: { x: number; y: number } | null,
    opts?: { keepDimmed?: boolean },
  ): Promise<void> {
    if (!this.active && !this.ghost) return;
    const mySeq = ++this.seq;
    this.cancelAnims();
    this.clearFlyers();
    this.ensureDom();
    const tokens = readDragDesignTokens();
    const dropPos = pos ?? this.at;

    if (!opts?.keepDimmed) {
      this.clearDraggingClasses();
    }

    if (prefersReducedMotion() || !this.ghost || !this.card) {
      this.hideGhostOnly();
      this.active = false;
      return;
    }

    // Take over card rendering in WebView (on Android the OS shadow just vanished on ACTION_DROP).
    this.nativeCard = false;
    this.positionGhost(dropPos.x, dropPos.y, tokens);
    this.ghost.hidden = false;
    this.card.hidden = false;

    const off = computeCardOffset(dropPos.x, dropPos.y, this.mode, tokens);
    const cardCenterX = dropPos.x + off.left + tokens.ghostW / 2;
    const cardCenterY = dropPos.y + off.top + tokens.ghostH / 2;
    const iconEl = targetEl?.querySelector<HTMLElement>('.file-explorer-icon, .file-explorer-thumb, svg') ?? targetEl;
    const targetRect = iconEl?.getBoundingClientRect();
    const dx = targetRect ? targetRect.left + targetRect.width / 2 - cardCenterX : 0;
    const dy = targetRect ? targetRect.top + targetRect.height / 2 - cardCenterY : 0;

    const cardAnim = runAnim(
      this.card,
      targetRect
        ? [
            { transform: 'none', opacity: 1 },
            { opacity: 1, offset: 0.75 },
            { transform: `translate(${dx}px, ${dy}px) scale(.1)`, opacity: 0 },
          ]
        : [
            { transform: 'none', opacity: 1 },
            { transform: 'scale(.85)', opacity: 0 },
          ],
      { duration: tokens.intoMs, easing: tokens.easeInto },
    );
    if (cardAnim) this.activeAnims = [cardAnim];
    await waitAnims([cardAnim]);
    if (this.seq !== mySeq) return;
    this.hideGhostOnly();
    this.active = false;

    if (iconEl && iconEl.isConnected) {
      runAnim(
        iconEl,
        [
          { transform: 'none' },
          { transform: 'scale(1.45)', color: 'var(--accent)', offset: 0.35 },
          { transform: 'none' },
        ],
        { duration: 320, easing: 'ease-out', fill: 'none' },
      );
    }
    if (targetEl && targetEl.isConnected) {
      runAnim(
        targetEl,
        [{ background: 'var(--accent-soft)' }, { background: 'transparent' }],
        { duration: 450, easing: 'ease-out', fill: 'none' },
      );
    }
  }

  /**
   * Drop on blank space / no-op / cancel / Escape: dissolve the card and fly
   * clones back to their original row / attachment rects.
   */
  async dropBack(pos?: { x: number; y: number } | null): Promise<void> {
    if (!this.active && !this.ghost) return;
    const mySeq = ++this.seq;
    this.cancelAnims();
    this.clearFlyers();
    this.ensureDom();
    const tokens = readDragDesignTokens();
    const dropPos = pos ?? this.at;

    if (prefersReducedMotion() || !this.ghost || !this.card) {
      this.reset();
      return;
    }

    // Refresh target rects if rows are still mounted in the DOM.
    const liveSources: SavedSource[] = this.savedSources
      .filter((s) => s.el.isConnected)
      .map((s) => ({ el: s.el, rect: s.el.getBoundingClientRect() }));
    const targets = liveSources.length > 0 ? liveSources : this.savedSources;

    this.nativeCard = false;
    this.positionGhost(dropPos.x, dropPos.y, tokens);
    this.ghost.hidden = false;
    this.card.hidden = false;

    const anims: Animation[] = [];
    const cardAnim = runAnim(
      this.card,
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: Math.max(80, tokens.backMs * 0.35) },
    );
    if (cardAnim) anims.push(cardAnim);

    const built = this.buildFlyers(targets, tokens);
    for (let i = 0; i < built.length; i++) {
      const f = built[i];
      const a = runAnim(
        f.el,
        [{ ...f.card, opacity: 0 }, { opacity: 1, offset: 0.2 }, { ...f.row, opacity: 1 }],
        { duration: tokens.backMs, delay: i * tokens.staggerMs, easing: tokens.easeBack },
      );
      if (a) anims.push(a);
    }

    this.activeAnims = anims;
    await waitAnims(anims);
    if (this.seq !== mySeq) return;
    this.reset();
  }

  /**
   * Collapse original rows smoothly after a move succeeded.
   * Rows whose move failed, needed confirmation, was cancelled, or was a copy
   * should call restoreRows() instead.
   */
  async collapseRows(els: readonly HTMLElement[]): Promise<void> {
    this.clearDraggingClasses();
    if (prefersReducedMotion()) return;
    const anims: (Animation | null)[] = [];
    for (const el of els) {
      if (!el.isConnected) continue;
      const h = el.offsetHeight;
      if (h <= 0) continue;
      const prevOverflow = el.style.overflow;
      el.style.overflow = 'hidden';
      const anim = runAnim(
        el,
        [{ height: `${h}px`, opacity: 0.4 }, { height: '0px', opacity: 0 }],
        { duration: 220, easing: 'ease-out' },
      );
      if (anim) {
        this.collapsingAnims.push({ el, anim, prevOverflow });
        anims.push(anim);
      } else {
        el.style.overflow = prevOverflow;
      }
    }
    await waitAnims(anims);
    this.cancelCollapses();
  }

  /** Restore dimmed/collapsing source rows immediately (fail, overwrite confirm, cancel, copy). */
  restoreRows(): void {
    this.cancelCollapses();
    this.clearDraggingClasses();
  }

  private hideGhostOnly(): void {
    this.clearFlyers();
    this.cancelAnims();
    if (this.ghost) this.ghost.hidden = true;
    if (this.card) this.card.hidden = false;
  }

  /** Hard reset: remove all flyers, cancel all animations, restore rows, hide ghost. */
  reset(): void {
    this.seq++;
    this.active = false;
    this.nativeCard = false;
    this.hideGhostOnly();
    this.cancelCollapses();
    this.clearDraggingClasses();
    this.savedSources = [];
  }

  /** Unmount DOM overlay completely (onDestroy). */
  destroy(): void {
    this.reset();
    this.ghost?.remove();
    this.ghost = null;
    this.card = null;
    this.iconEl = null;
    this.labelEl = null;
  }
}
