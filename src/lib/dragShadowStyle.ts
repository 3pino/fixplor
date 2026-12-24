/**
 * Reads live @3pino/design-system and drag.css custom properties and converts them into
 * Android-friendly hex colors and dp/ms metrics for FileCardDragShadowBuilder.
 * Keeps visual styling derived from the single CSS token source of truth.
 */
export type DragShadowStylePayload = {
  bg?: string;
  surface2?: string;
  border?: string;
  text?: string;
  textMuted?: string;
  accent?: string;
  accentSoft?: string;
  shadow?: string;
  widthDp?: number;
  heightDp?: number;
  offsetYDp?: number;
  radiusDp?: number;
  padXDp?: number;
  gapDp?: number;
  textSizeDp?: number;
  borderWidthDp?: number;
  stackOffsetDp?: number;
  iconTileSizeDp?: number;
  iconTileRadiusDp?: number;
  iconSizeDp?: number;
  shadowPadDp?: number;
  shadowSpreadDp?: number;
  shadowOffsetYDp?: number;
  grabMs?: number;
  animStartScale?: number;
  animPopScale?: number;
  animTotalRatio?: number;
  animStartStop?: number;
  animPopStop?: number;
};

function byteHex(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
}

/** Convert rgb()/rgba() text into #RRGGBB or #AARRGGBB. */
export function rgbStringToHex(raw: string): string | null {
  const m = raw
    .trim()
    .match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i);
  if (!m) return null;
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  if (![r, g, b].every(Number.isFinite)) return null;
  let a = 1;
  if (m[4] !== undefined) {
    a = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
    if (!Number.isFinite(a)) return null;
  }
  const rgb = `${byteHex(r)}${byteHex(g)}${byteHex(b)}`;
  return a >= 0.999 ? `#${rgb}` : `#${byteHex(a * 255)}${rgb}`;
}

function cssColorToHex(value: string, root: HTMLElement): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed.toUpperCase();
  const direct = rgbStringToHex(trimmed);
  if (direct) return direct;

  // Rasterize oklch() / color-mix() through computed style or a 1x1 canvas in WebView.
  if (typeof document === 'undefined') return null;
  const probe = document.createElement('span');
  probe.style.color = trimmed;
  root.appendChild(probe);
  let resolved = '';
  try {
    resolved = getComputedStyle(probe).color;
  } finally {
    probe.remove();
  }
  const fromComputed = rgbStringToHex(resolved);
  if (fromComputed) return fromComputed;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = resolved || trimmed;
    ctx.fillRect(0, 0, 1, 1);
    const data = ctx.getImageData(0, 0, 1, 1).data;
    const rgb = `${byteHex(data[0])}${byteHex(data[1])}${byteHex(data[2])}`;
    return data[3] >= 255 ? `#${rgb}` : `#${byteHex(data[3])}${rgb}`;
  } catch {
    return null;
  }
}

function parsePx(raw: string): number | undefined {
  const m = raw.trim().match(/^(-?[\d.]+)px$/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function parseNum(raw: string): number | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

function parseDurationMs(raw: string): number | undefined {
  const m = raw.trim().match(/^([\d.]+)(ms|s)$/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  const ms = m[2].toLowerCase() === 's' ? n * 1000 : n;
  return Math.round(Math.max(0, Math.min(1000, ms)));
}

/**
 * Snapshot computed CSS tokens (including drag.css drag-design variables)
 * for Android's custom drag shadow card.
 * Returns undefined outside a DOM environment so Kotlin falls back to matching defaults.
 */
export function readDragShadowStyle(): DragShadowStylePayload | undefined {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return undefined;
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const out: DragShadowStylePayload = {};

  const assignColor = (key: keyof DragShadowStylePayload, token: string) => {
    const raw = css.getPropertyValue(token);
    const hex = cssColorToHex(raw, root);
    if (hex) (out as Record<string, string | number>)[key] = hex;
  };
  assignColor('bg', '--surface');
  assignColor('surface2', '--surface-2');
  assignColor('border', '--border');
  assignColor('text', '--text');
  assignColor('textMuted', '--text-muted');
  assignColor('accent', '--accent');
  assignColor('accentSoft', '--accent-soft');
  assignColor('shadow', '--ghost-shadow-color');

  const assignPx = (key: keyof DragShadowStylePayload, token: string) => {
    const n = parsePx(css.getPropertyValue(token));
    if (n !== undefined) (out as Record<string, string | number>)[key] = n;
  };
  assignPx('widthDp', '--ghost-w');
  assignPx('heightDp', '--ghost-h');
  assignPx('offsetYDp', '--ghost-y');
  assignPx('radiusDp', '--radius-lg');
  assignPx('padXDp', '--space-6');
  assignPx('gapDp', '--space-5');
  assignPx('textSizeDp', '--fs-base');
  assignPx('borderWidthDp', '--ghost-border-w');
  assignPx('stackOffsetDp', '--ghost-stack-offset');
  assignPx('iconTileSizeDp', '--ghost-icon-box');
  assignPx('iconTileRadiusDp', '--ghost-icon-radius');
  assignPx('iconSizeDp', '--ghost-icon-size');
  assignPx('shadowPadDp', '--ghost-shadow-pad');
  assignPx('shadowSpreadDp', '--ghost-shadow-spread');
  assignPx('shadowOffsetYDp', '--ghost-shadow-y');

  const grabMs = parseDurationMs(css.getPropertyValue('--grab-ms'));
  if (grabMs !== undefined) out.grabMs = grabMs;

  const assignNum = (key: keyof DragShadowStylePayload, token: string) => {
    const n = parseNum(css.getPropertyValue(token));
    if (n !== undefined) (out as Record<string, string | number>)[key] = n;
  };
  assignNum('animStartScale', '--ghost-scale-start');
  assignNum('animPopScale', '--ghost-scale-pop');
  assignNum('animTotalRatio', '--ghost-grab-ratio');
  assignNum('animStartStop', '--ghost-grab-start-stop');
  assignNum('animPopStop', '--ghost-grab-pop-stop');

  return Object.keys(out).length > 0 ? out : undefined;
}
