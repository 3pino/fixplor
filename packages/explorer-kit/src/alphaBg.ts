export type CheckerTone = 'light' | 'dark';

const toneCache = new Map<string, CheckerTone>();
const CACHE_LIMIT = 200;

function rememberTone(key: string, tone: CheckerTone): CheckerTone {
  if (!key) return tone;
  if (toneCache.size >= CACHE_LIMIT) {
    const oldest = toneCache.keys().next().value;
    if (oldest !== undefined) toneCache.delete(oldest);
  }
  toneCache.set(key, tone);
  return tone;
}

export function cachedAlphaTone(src: string): CheckerTone | undefined {
  return src ? toneCache.get(src) : undefined;
}

export function classifyAlphaPixels(rgba: ArrayLike<number>): CheckerTone {
  let visible = 0;
  let bright = 0;
  let lumSum = 0;
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a < 24) continue;
    visible++;
    const lum = (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255;
    lumSum += lum;
    if (lum >= 0.78) bright++;
  }
  if (visible === 0) return 'light';
  return bright / visible >= 0.5 || lumSum / visible >= 0.75 ? 'dark' : 'light';
}

const SAMPLE_SIZE = 32;

/** canvas 非対応・汚染時は `'light'` */
export function probeImgTone(img: HTMLImageElement): CheckerTone {
  const key = img.currentSrc || img.src;
  const cached = toneCache.get(key);
  if (cached) return cached;
  if (typeof document === 'undefined' || img.naturalWidth === 0 || img.naturalHeight === 0) return 'light';
  try {
    const w = Math.min(SAMPLE_SIZE, Math.max(1, img.naturalWidth));
    const h = Math.min(SAMPLE_SIZE, Math.max(1, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return 'light';
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    return rememberTone(key, classifyAlphaPixels(data));
  } catch {
    return 'light';
  }
}

export function probeAlphaUrlTone(src: string, onTone: (tone: CheckerTone) => void): () => void {
  const cached = toneCache.get(src);
  if (cached) {
    onTone(cached);
    return () => {};
  }
  if (typeof Image === 'undefined') return () => {};
  let alive = true;
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (!alive) return;
    onTone(probeImgTone(img));
  };
  img.onerror = () => {
    if (alive) onTone('light');
  };
  img.src = src;
  return () => {
    alive = false;
  };
}
