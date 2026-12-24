/**
 * Renders the shared drag card directly to RGBA pixels using live CSS tokens
 * from drag.css and @3pino/design-system at the current devicePixelRatio.
 * Passed to desktop native drag APIs (Windows IDragSourceHelper / GTK drag_set_icon_surface)
 * so OS drags display the exact same crisp card at 100%, 125%, 150%, 200% scaling.
 */
import {
  computeCardLayout,
  readDragDesignTokens,
  type DragCardMetrics,
  type DragDesignTokens,
} from './dragAnim';

export type DragCardImagePayload = {
  width: number;
  height: number;
  hotX: number;
  hotY: number;
  scale: number;
  rgbaBase64: string;
};

export type RenderDragCardOptions = {
  /** Source row/tile element (used to copy thumbnail <img> or vector <svg> icon). */
  sourceEl?: HTMLElement;
  /** Display label text (single filename or "N件のファイル"). */
  label: string;
  /** True when dragging multiple items (draws stacked back card). */
  many: boolean;
  /** Measured list-row text/icon dimensions so the OS bitmap matches the row verbatim. */
  metrics?: DragCardMetrics;
  /** Optional override for devicePixelRatio (defaults to window.devicePixelRatio). */
  scale?: number;
};

const MAX_KEEP_EXT_LEN = 12;
const ELLIPSIS = '\u2026';

function cssColor(css: CSSStyleDeclaration, root: HTMLElement, name: string, fallback: string): string {
  const raw = css.getPropertyValue(name).trim();
  if (!raw) return fallback;
  // Let the browser resolve oklch()/color-mix()/var() via a temporary element.
  const probe = document.createElement('span');
  probe.style.color = raw;
  root.appendChild(probe);
  try {
    return getComputedStyle(probe).color || fallback;
  } catch {
    return fallback;
  } finally {
    probe.remove();
  }
}

function parsePx(raw: string, fallback: number): number {
  const n = parseFloat(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function middleTruncate(text: string, maxWidth: number, measure: (s: string) => number): string {
  if (!text || maxWidth <= 0) return '';
  if (measure(text) <= maxWidth) return text;
  const dot = text.lastIndexOf('.');
  const hasExt = dot > 0 && dot < text.length - 1 && text.length - dot <= MAX_KEEP_EXT_LEN;
  if (hasExt) {
    const stem = text.slice(0, dot);
    const ext = text.slice(dot);
    const tail = ELLIPSIS + ext;
    if (measure(tail) <= maxWidth) {
      let lo = 0;
      let hi = stem.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (measure(stem.slice(0, mid) + tail) <= maxWidth) lo = mid;
        else hi = mid - 1;
      }
      return stem.slice(0, lo) + tail;
    }
  }
  if (measure(ELLIPSIS) > maxWidth) return ELLIPSIS;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(text.slice(0, mid) + ELLIPSIS) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + ELLIPSIS;
}

function drawSvgPrimitives(
  ctx: CanvasRenderingContext2D,
  svg: SVGElement,
  cx: number,
  cy: number,
  iconSize: number,
  color: string,
): boolean {
  if (typeof Path2D !== 'function') return false;
  const vb = (svg.getAttribute('viewBox') || '0 0 24 24').trim().split(/[\s,]+/).map(Number);
  const vbX = Number.isFinite(vb[0]) ? vb[0] : 0;
  const vbY = Number.isFinite(vb[1]) ? vb[1] : 0;
  const vbW = Number.isFinite(vb[2]) && vb[2] > 0 ? vb[2] : 24;
  const vbH = Number.isFinite(vb[3]) && vb[3] > 0 ? vb[3] : 24;
  const s = iconSize / Math.max(vbW, vbH);
  const strokeW = parseFloat(svg.getAttribute('stroke-width') || '2') || 2;

  ctx.save();
  ctx.translate(cx - (vbW * s) / 2, cy - (vbH * s) / 2);
  ctx.scale(s, s);
  ctx.translate(-vbX, -vbY);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = strokeW;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  let drew = false;
  for (const child of Array.from(svg.querySelectorAll('path, rect, circle, ellipse, line, polyline, polygon'))) {
    const tag = child.tagName.toLowerCase();
    const fillAttr = child.getAttribute('fill');
    const strokeAttr = child.getAttribute('stroke');
    const shouldFill = fillAttr !== null && fillAttr !== 'none';
    const shouldStroke = strokeAttr !== 'none';

    ctx.beginPath();
    if (tag === 'path') {
      const d = child.getAttribute('d');
      if (!d) continue;
      const p = new Path2D(d);
      if (shouldFill) ctx.fill(p);
      if (shouldStroke) ctx.stroke(p);
      drew = true;
      continue;
    }
    if (tag === 'rect') {
      const x = parseFloat(child.getAttribute('x') || '0');
      const y = parseFloat(child.getAttribute('y') || '0');
      const w = parseFloat(child.getAttribute('width') || '0');
      const h = parseFloat(child.getAttribute('height') || '0');
      const rx = parseFloat(child.getAttribute('rx') || '0');
      roundRectPath(ctx, x, y, w, h, rx);
    } else if (tag === 'circle') {
      const x = parseFloat(child.getAttribute('cx') || '0');
      const y = parseFloat(child.getAttribute('cy') || '0');
      const r = parseFloat(child.getAttribute('r') || '0');
      ctx.arc(x, y, r, 0, Math.PI * 2);
    } else if (tag === 'ellipse') {
      const x = parseFloat(child.getAttribute('cx') || '0');
      const y = parseFloat(child.getAttribute('cy') || '0');
      const rx = parseFloat(child.getAttribute('rx') || '0');
      const ry = parseFloat(child.getAttribute('ry') || '0');
      ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    } else if (tag === 'line') {
      ctx.moveTo(parseFloat(child.getAttribute('x1') || '0'), parseFloat(child.getAttribute('y1') || '0'));
      ctx.lineTo(parseFloat(child.getAttribute('x2') || '0'), parseFloat(child.getAttribute('y2') || '0'));
    } else if (tag === 'polyline' || tag === 'polygon') {
      const pts = (child.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number);
      if (pts.length < 4) continue;
      ctx.moveTo(pts[0], pts[1]);
      for (let i = 2; i + 1 < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
      if (tag === 'polygon') ctx.closePath();
    }
    if (shouldFill) ctx.fill();
    if (shouldStroke) ctx.stroke();
    drew = true;
  }
  ctx.restore();
  return drew;
}

function drawDefaultFileIcon(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, color: string): void {
  const s = size / 24;
  ctx.save();
  ctx.translate(cx - size / 2, cy - size / 2);
  ctx.scale(s, s);
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(14.5, 2);
  ctx.lineTo(6, 2);
  ctx.quadraticCurveTo(4, 2, 4, 4);
  ctx.lineTo(4, 20);
  ctx.quadraticCurveTo(4, 22, 6, 22);
  ctx.lineTo(18, 22);
  ctx.quadraticCurveTo(20, 22, 20, 20);
  ctx.lineTo(20, 7.5);
  ctx.closePath();
  ctx.moveTo(14, 2);
  ctx.lineTo(14, 8);
  ctx.lineTo(20, 8);
  ctx.stroke();
  ctx.restore();
}

function encodeBase64(bytes: Uint8ClampedArray): string {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

/**
 * Pure geometry helper (exported for unit tests): guarantees a non-negative cursor
 * hotspot strictly inside the padded bitmap so Windows SHDRAGIMAGE never clamps it.
 */
export function computeDragCardBitmapGeometry(
  tokens: DragDesignTokens,
  scale: number,
  cardSize?: { width: number; height: number },
): {
  cssWidth: number;
  cssHeight: number;
  cardX: number;
  cardY: number;
  hotXCss: number;
  hotYCss: number;
  width: number;
  height: number;
  hotX: number;
  hotY: number;
  scale: number;
} {
  const safeScale = Math.min(3, Math.max(1, Number.isFinite(scale) && scale > 0 ? scale : 1));
  const cardW = cardSize?.width ?? tokens.ghostW;
  const cardH = cardSize?.height ?? tokens.ghostH;
  const pad = Math.max(0, tokens.shadowPad);
  const stack = Math.max(0, tokens.stackOffset);
  const originX = Math.min(0, tokens.ghostXMouse - pad);
  const originY = Math.min(0, tokens.ghostYMouse - pad);
  const cardX = tokens.ghostXMouse - originX;
  const cardY = tokens.ghostYMouse - originY;
  const cssWidth = cardX + cardW + stack + pad;
  const cssHeight = cardY + cardH + stack + pad;
  const hotXCss = -originX;
  const hotYCss = -originY;
  return {
    cssWidth,
    cssHeight,
    cardX,
    cardY,
    hotXCss,
    hotYCss,
    width: Math.max(1, Math.round(cssWidth * safeScale)),
    height: Math.max(1, Math.round(cssHeight * safeScale)),
    hotX: Math.max(0, Math.round(hotXCss * safeScale)),
    hotY: Math.max(0, Math.round(hotYCss * safeScale)),
    scale: safeScale,
  };
}

function isImageReadable(img: HTMLImageElement): boolean {
  try {
    const probe = document.createElement('canvas');
    probe.width = 1;
    probe.height = 1;
    const pctx = probe.getContext('2d');
    if (!pctx) return false;
    pctx.drawImage(img, 0, 0, 1, 1);
    pctx.getImageData(0, 0, 1, 1);
    return true;
  } catch {
    return false;
  }
}

/**
 * Render the drag card synchronously into a base64 RGBA bitmap for native desktop drags.
 * Returns undefined when canvas/DOM is unavailable or rendering fails (caller proceeds with OS drag).
 */
export function renderDragCardImage(opts: RenderDragCardOptions): DragCardImagePayload | undefined {
  if (typeof document === 'undefined' || typeof btoa !== 'function') return undefined;
  try {
    const tokens = readDragDesignTokens();
    const layout = computeCardLayout(tokens, opts.metrics);
    const root = document.documentElement;
    const css = getComputedStyle(root);
    const scale = opts.scale ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
    const safeScale = Math.min(3, Math.max(1, Number.isFinite(scale) && scale > 0 ? scale : 1));
    // Cap only card width (never text/icon size) if a huge scale would exceed backend 1024x512 limit.
    const maxCardW = Math.max(120, Math.floor(1024 / safeScale) - Math.max(tokens.ghostXMouse, tokens.shadowPad) - tokens.stackOffset - tokens.shadowPad);
    const effectiveW = Math.min(layout.width, maxCardW);
    const effectiveH = layout.height;
    const g = computeDragCardBitmapGeometry(tokens, safeScale, { width: effectiveW, height: effectiveH });
    // Keep bitmap safely inside backend validation bounds (1024x512).
    if (g.width > 1024 || g.height > 512) return undefined;

    const canvas = document.createElement('canvas');
    canvas.width = g.width;
    canvas.height = g.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.scale(g.scale, g.scale);

    const bg = cssColor(css, root, '--surface', '#191911');
    const surface2 = cssColor(css, root, '--surface-2', '#25241c');
    const border = cssColor(css, root, '--border', '#34332b');
    const text = cssColor(css, root, '--text', '#e9e9dd');
    const accent = cssColor(css, root, '--accent', '#b9ae40');
    const accentSoft = cssColor(css, root, '--accent-soft', 'rgba(185,174,64,0.14)');
    const shadowColor = cssColor(css, root, '--ghost-shadow-color', 'rgba(0,0,0,0.28)');
    const radius = parsePx(css.getPropertyValue('--radius-lg'), 14);
    const padX = layout.padX;
    const gap = layout.gap;
    const fontSize = layout.textSize;
    const bodyFont = document.body ? getComputedStyle(document.body).fontFamily : '';
    const fontFamily = layout.fontFamily || bodyFont || css.fontFamily || 'system-ui, sans-serif';
    const fontWeight = layout.fontWeight ? `${layout.fontWeight} ` : '';

    const { cardX, cardY } = g;
    const w = effectiveW;
    const h = effectiveH;
    const { borderW, stackOffset, shadowSpread, shadowY } = tokens;
    const { iconBox, iconRadius, iconSize } = layout;

    // Soft drop shadow matching drag.css
    ctx.save();
    ctx.shadowColor = shadowColor;
    ctx.shadowBlur = Math.max(0, shadowSpread * 2.5);
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = shadowY;
    roundRectPath(ctx, cardX, cardY, w, h, radius);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.restore();

    // Stacked back card for multiple items
    if (opts.many && stackOffset > 0) {
      roundRectPath(ctx, cardX + stackOffset, cardY + stackOffset, w, h, radius);
      ctx.fillStyle = surface2;
      ctx.fill();
      ctx.strokeStyle = border;
      ctx.lineWidth = borderW;
      ctx.stroke();
    }

    // Main card
    roundRectPath(ctx, cardX, cardY, w, h, radius);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.strokeStyle = border;
    ctx.lineWidth = borderW;
    ctx.stroke();

    // Icon tile
    const tileX = cardX + padX;
    const tileY = cardY + (h - iconBox) / 2;
    roundRectPath(ctx, tileX, tileY, iconBox, iconBox, iconRadius);
    ctx.fillStyle = accentSoft;
    ctx.fill();

    const cx = tileX + iconBox / 2;
    const cy = tileY + iconBox / 2;
    let iconDrawn = false;
    const iconRoot = opts.sourceEl?.querySelector('.file-explorer-icon, .file-explorer-thumb');
    const img = iconRoot?.querySelector('img');
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0 && isImageReadable(img)) {
      try {
        ctx.save();
        roundRectPath(ctx, tileX, tileY, iconBox, iconBox, iconRadius);
        ctx.clip();
        const cover = Math.max(iconBox / img.naturalWidth, iconBox / img.naturalHeight);
        const dw = img.naturalWidth * cover;
        const dh = img.naturalHeight * cover;
        ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
        ctx.restore();
        iconDrawn = true;
      } catch {
        // Fallback below if drawing unexpectedly fails.
        iconDrawn = false;
      }
    }
    if (!iconDrawn) {
      const svg = iconRoot?.querySelector('svg');
      if (svg) iconDrawn = drawSvgPrimitives(ctx, svg, cx, cy, iconSize, accent);
    }
    if (!iconDrawn) {
      drawDefaultFileIcon(ctx, cx, cy, iconSize, accent);
    }

    // Label
    ctx.fillStyle = text;
    ctx.font = `${fontWeight}${fontSize}px ${fontFamily}`;
    ctx.textBaseline = 'middle';
    const textX = tileX + iconBox + gap;
    const maxTextW = Math.max(16, cardX + w - padX - textX);
    const label = middleTruncate(opts.label, maxTextW, (s) => ctx.measureText(s).width);
    ctx.fillText(label, textX, cardY + h / 2);

    const data = ctx.getImageData(0, 0, g.width, g.height).data;
    return {
      width: g.width,
      height: g.height,
      hotX: g.hotX,
      hotY: g.hotY,
      scale: g.scale,
      rgbaBase64: encodeBase64(data),
    };
  } catch {
    return undefined;
  }
}
