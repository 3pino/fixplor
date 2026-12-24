/**
 * Shared drag animation controller for both Android and desktop (Windows / Linux).
 * Reads every visual metric, duration, and easing live from drag.css custom properties.
 * Handles:
 *  - grab (selected rows / attachments fly into the card; card pops in)
 *  - prepareDragImage (offscreen real DOM card for HTML5 dataTransfer.setDragImage)
 *  - dropInto (card flies into target folder icon; icon bounces & row flashes)
 *  - dropBack (card dissolves; flyers return to original rects)
 *  - collapseRows (held collapsed until releaseCollapses() after listing reload)
 *  - per-drag dimming tokens so an older transfer finishing never un-dims a newer drag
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
  borderW: number;
  stackOffset: number;
  iconBox: number;
  iconRadius: number;
  iconSize: number;
  shadowPad: number;
  shadowSpread: number;
  shadowY: number;
  scaleStart: number;
  scalePop: number;
  grabRatio: number;
  grabStartStop: number;
  grabPopStop: number;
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
   * When true (Android native DragShadowBuilder or PC setDragImage/OS drag handles the visible card),
   * WebView hides .ghost-card during grab/drag and only animates the .flyer clones
   * so there is never a double card.
   */
  nativeCard?: boolean;
};

export type DragImageHandle = {
  element: HTMLElement;
  offsetX: number;
  offsetY: number;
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
  borderW: 1,
  stackOffset: 4,
  iconBox: 30,
  iconRadius: 8,
  iconSize: 18,
  shadowPad: 16,
  shadowSpread: 5,
  shadowY: 4,
  scaleStart: 0.92,
  scalePop: 1.05,
  grabRatio: 1.25,
  grabStartStop: 0.45,
  grabPopStop: 0.8,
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
    borderW: parseNum(v('--ghost-border-w'), DEFAULT_TOKENS.borderW),
    stackOffset: parseNum(v('--ghost-stack-offset'), DEFAULT_TOKENS.stackOffset),
    iconBox: parseNum(v('--ghost-icon-box'), DEFAULT_TOKENS.iconBox),
    iconRadius: parseNum(v('--ghost-icon-radius'), DEFAULT_TOKENS.iconRadius),
    iconSize: parseNum(v('--ghost-icon-size'), DEFAULT_TOKENS.iconSize),
    shadowPad: parseNum(v('--ghost-shadow-pad'), DEFAULT_TOKENS.shadowPad),
    shadowSpread: parseNum(v('--ghost-shadow-spread'), DEFAULT_TOKENS.shadowSpread),
    shadowY: parseNum(v('--ghost-shadow-y'), DEFAULT_TOKENS.shadowY),
    scaleStart: parseNum(v('--ghost-scale-start'), DEFAULT_TOKENS.scaleStart),
    scalePop: parseNum(v('--ghost-scale-pop'), DEFAULT_TOKENS.scalePop),
    grabRatio: parseNum(v('--ghost-grab-ratio'), DEFAULT_TOKENS.grabRatio),
    grabStartStop: parseNum(v('--ghost-grab-start-stop'), DEFAULT_TOKENS.grabStartStop),
    grabPopStop: parseNum(v('--ghost-grab-pop-stop'), DEFAULT_TOKENS.grabPopStop),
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
type DimmedGroup = { els: HTMLElement[]; cls: string };
type CollapsedEntry = { el: HTMLElement; anim: Animation; prevOverflow: string; token: number | null };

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
  private imageWrap: HTMLDivElement | null = null;
  private imageCard: HTMLDivElement | null = null;
  private imageIconEl: HTMLSpanElement | null = null;
  private imageLabelEl: HTMLSpanElement | null = null;
  private flyers: HTMLElement[] = [];
  private activeAnims: Animation[] = [];
  private savedSources: SavedSource[] = [];
  private dragTokenSeq = 0;
  private activeToken: number | null = null;
  private dimmedByToken = new Map<number, DimmedGroup>();
  private collapsingAnims: CollapsedEntry[] = [];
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

  private ensureImageDom(): void {
    if (this.imageWrap?.isConnected || typeof document === 'undefined') return;
    const wrap = document.createElement('div');
    wrap.className = 'ghost-image-wrap';
    wrap.setAttribute('aria-hidden', 'true');

    const card = document.createElement('div');
    card.className = 'ghost-card';

    const icon = document.createElement('span');
    icon.className = 'ghost-icon';

    const label = document.createElement('span');
    label.className = 'ghost-label';

    card.append(icon, label);
    wrap.append(card);
    document.body.append(wrap);

    this.imageWrap = wrap;
    this.imageCard = card;
    this.imageIconEl = icon;
    this.imageLabelEl = label;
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

  private isStillDimmedByOther(el: HTMLElement, cls: string, excludeToken: number): boolean {
    for (const [tok, group] of this.dimmedByToken) {
      if (tok === excludeToken || group.cls !== cls) continue;
      if (group.els.includes(el)) return true;
    }
    return false;
  }

  private clearTokenDimming(token: number | null): void {
    if (token === null) return;
    const group = this.dimmedByToken.get(token);
    if (!group) return;
    this.dimmedByToken.delete(token);
    for (const el of group.els) {
      if (!this.isStillDimmedByOther(el, group.cls, token)) {
        el.classList.remove(group.cls);
      }
    }
  }

  private clearAllDimming(): void {
    for (const [, group] of this.dimmedByToken) {
      for (const el of group.els) {
        el.classList.remove(group.cls);
      }
    }
    this.dimmedByToken.clear();
  }

  private cancelCollapses(token?: number): void {
    const keep: CollapsedEntry[] = [];
    for (const c of this.collapsingAnims) {
      if (token !== undefined && c.token !== token) {
        keep.push(c);
        continue;
      }
      try {
        c.anim.cancel();
      } catch {}
      c.el.style.overflow = c.prevOverflow;
    }
    this.collapsingAnims = keep;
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

  get currentToken(): number | null {
    return this.activeToken;
  }

  get lastPosition(): { x: number; y: number } {
    return { ...this.at };
  }

  get flyerCount(): number {
    return this.flyers.length;
  }

  /**
   * Populate an attached offscreen DOM card for HTML5 dataTransfer.setDragImage().
   * Both Chromium and WebKitGTK render it inside and outside the window without
   * breaking dragstart (unlike detached canvases) or doubling with an in-DOM card.
   */
  prepareDragImage(opts: {
    iconHtml: string;
    labelHtml: string;
    many: boolean;
    x?: number;
    y?: number;
  }): DragImageHandle | null {
    if (typeof document === 'undefined') return null;
    this.ensureImageDom();
    if (!this.imageWrap || !this.imageCard || !this.imageIconEl || !this.imageLabelEl) return null;
    const tokens = readDragDesignTokens();
    this.imageCard.classList.toggle('ghost-many', opts.many);
    this.imageIconEl.innerHTML = opts.iconHtml;
    this.imageLabelEl.innerHTML = opts.labelHtml;
    // L3: Never flip the OS drag image above the cursor based on initial grab y,
    // because the OS drag bitmap stays fixed for the whole drag and renders above .drop-hint.
    return {
      element: this.imageWrap,
      offsetX: tokens.shadowPad - tokens.ghostXMouse,
      offsetY: tokens.shadowPad - tokens.ghostYMouse,
    };
  }

  /** Start dragging: animate visible source clones flying into the card. Returns the drag token. */
  grab(opts: DragGrabOptions): number {
    // Only reset visuals & any previously active (non-detached) drag; preserve held dimmed rows
    // belonging to an earlier transfer that is still awaiting completion.
    this.seq++;
    this.active = false;
    this.hideGhostOnly();
    this.clearTokenDimming(this.activeToken);
    this.activeToken = null;
    this.savedSources = [];

    this.ensureDom();
    if (!this.ghost || !this.card || !this.iconEl || !this.labelEl) return 0;

    const mySeq = ++this.seq;
    const myToken = ++this.dragTokenSeq;
    const tokens = readDragDesignTokens();
    this.mode = opts.mode;
    this.nativeCard = !!opts.nativeCard;
    this.draggingClass = opts.draggingClass ?? 'is-dragging';
    this.activeToken = myToken;
    this.active = true;

    this.card.classList.toggle('ghost-many', opts.many);
    this.ghost.classList.toggle('ghost-pointer', opts.mode === 'mouse');
    this.iconEl.innerHTML = opts.iconHtml;
    this.labelEl.innerHTML = opts.labelHtml;

    const visible = selectVisibleFlyerSources(opts.sources, MAX_DRAG_FLYERS);
    this.savedSources = visible.map((el) => ({ el, rect: el.getBoundingClientRect() }));

    this.positionGhost(opts.x, opts.y, tokens);
    this.ghost.hidden = false;
    // When OS DragShadowBuilder or HTML5 setDragImage renders the card, hide WebView's card.
    this.card.hidden = this.nativeCard;

    const dimmedEls: HTMLElement[] = [];
    for (const el of opts.sources) {
      el.classList.add(this.draggingClass);
      dimmedEls.push(el);
    }
    this.dimmedByToken.set(myToken, { els: dimmedEls, cls: this.draggingClass });

    if (prefersReducedMotion()) {
      this.clearFlyers();
      if (this.nativeCard) this.ghost.hidden = true;
      return myToken;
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
      const startScale = tokens.scaleStart;
      const popScale = tokens.scalePop;
      const startStop = Math.max(0.05, Math.min(0.9, tokens.grabStartStop));
      const popStop = Math.max(startStop + 0.05, Math.min(0.98, tokens.grabPopStop));
      const cardAnim = runAnim(
        this.card,
        [
          { opacity: 0, transform: `scale(${startScale})` },
          { opacity: 0, transform: `scale(${startScale})`, offset: startStop },
          { opacity: 1, transform: `scale(${popScale})`, offset: popStop },
          { opacity: 1, transform: 'none' },
        ],
        { duration: tokens.grabMs * Math.max(0.1, tokens.grabRatio) },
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
    return myToken;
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
   * When keepDimmed is true, original rows stay dimmed under their drag token until
   * collapseRows(els, token) or restoreRows(token) is called.
   */
  async dropInto(
    targetEl: HTMLElement | null,
    pos?: { x: number; y: number } | null,
    opts?: { keepDimmed?: boolean },
  ): Promise<void> {
    if (!this.active && !this.ghost) return;
    const mySeq = ++this.seq;
    const dropToken = this.activeToken;
    this.cancelAnims();
    this.clearFlyers();
    this.ensureDom();
    const tokens = readDragDesignTokens();
    const dropPos = pos ?? this.at;

    // Detach activeToken so a subsequent drag starting while transfer runs won't clear these rows.
    this.activeToken = null;
    if (!opts?.keepDimmed) {
      this.clearTokenDimming(dropToken);
    }

    if (prefersReducedMotion() || !this.ghost || !this.card) {
      this.hideGhostOnly();
      this.active = false;
      return;
    }

    // Take over card rendering in WebView as the OS drag image / shadow disappears on drop.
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
    const dropToken = this.activeToken;
    this.cancelAnims();
    this.clearFlyers();
    this.ensureDom();
    const tokens = readDragDesignTokens();
    const dropPos = pos ?? this.at;

    if (prefersReducedMotion() || !this.ghost || !this.card) {
      this.active = false;
      this.nativeCard = false;
      this.hideGhostOnly();
      this.clearTokenDimming(dropToken);
      if (this.activeToken === dropToken) this.activeToken = null;
      this.savedSources = [];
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
    this.active = false;
    this.nativeCard = false;
    this.hideGhostOnly();
    this.clearTokenDimming(dropToken);
    if (this.activeToken === dropToken) this.activeToken = null;
    this.savedSources = [];
  }

  /**
   * Collapse original rows smoothly after a move succeeded.
   * Rows stay collapsed (fill: 'both') until releaseCollapses() is called after
   * the directory listing finishes reloading, preventing rows from popping back
   * to full height on slow network / shared folders.
   */
  async collapseRows(els: readonly HTMLElement[], token?: number | null): Promise<void> {
    if (token !== undefined && token !== null) {
      this.clearTokenDimming(token);
    } else if (this.activeToken !== null) {
      this.clearTokenDimming(this.activeToken);
      this.activeToken = null;
    }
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
        { duration: 220, easing: 'ease-out', fill: 'both' },
      );
      if (anim) {
        this.collapsingAnims.push({ el, anim, prevOverflow, token: token ?? null });
        anims.push(anim);
      } else {
        el.style.overflow = prevOverflow;
      }
    }
    await waitAnims(anims);
  }

  /** Release collapsed rows once the directory listing has finished reloading. */
  releaseCollapses(token?: number): void {
    this.cancelCollapses(token);
  }

  /**
   * Restore dimmed/collapsing source rows immediately (fail, overwrite confirm, cancel, copy).
   * When a drag `token` is provided, only rows dimmed/collapsed by that drag are restored
   * so a newer active drag stays dimmed.
   */
  restoreRows(token?: number | null): void {
    if (token !== undefined && token !== null) {
      this.cancelCollapses(token);
      this.clearTokenDimming(token);
      if (this.activeToken === token) this.activeToken = null;
      return;
    }
    this.cancelCollapses();
    this.clearTokenDimming(this.activeToken);
    this.activeToken = null;
  }

  private hideGhostOnly(): void {
    this.clearFlyers();
    this.cancelAnims();
    if (this.ghost) this.ghost.hidden = true;
    if (this.card) this.card.hidden = false;
  }

  /** Hard reset: remove all flyers, cancel all animations, restore all rows, hide ghost. */
  reset(): void {
    this.seq++;
    this.active = false;
    this.nativeCard = false;
    this.activeToken = null;
    this.hideGhostOnly();
    this.cancelCollapses();
    this.clearAllDimming();
    this.savedSources = [];
  }

  /** Unmount DOM overlays completely (onDestroy). */
  destroy(): void {
    this.reset();
    this.ghost?.remove();
    this.ghost = null;
    this.card = null;
    this.iconEl = null;
    this.labelEl = null;
    this.imageWrap?.remove();
    this.imageWrap = null;
    this.imageCard = null;
    this.imageIconEl = null;
    this.imageLabelEl = null;
  }
}
