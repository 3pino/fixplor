import { loadPdfjs } from '@3pino/viewer-kit-web/viewers/pdfjs';
import type { DocumentInitParameters } from 'pdfjs-dist/types/src/display/api';

/**
 * pdf.js の読み込み設定。
 * 日本語などの CJK フォント（埋め込み無し）を表示するための CMap・標準フォント・システムフォント指定を必ず付ける。
 */
export function pdfDocOptions(url: string): DocumentInitParameters {
  const base = import.meta.env?.BASE_URL ?? '/';
  const prefix = base.endsWith('/') ? base : `${base}/`;
  return {
    url,
    isEvalSupported: false,
    disableAutoFetch: true,
    disableStream: true,
    cMapUrl: `${prefix}pdfjs/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${prefix}pdfjs/standard_fonts/`,
    useSystemFonts: true,
  };
}

/** プロパティに出す、ページ数と題名（要る分のみ読む。signal で止める） */
export async function fixplorPdfInfo(url: string, signal: AbortSignal): Promise<{ pages: number; title?: string }> {
  const pdfjs = await loadPdfjs();
  if (signal.aborted) throw new Error('aborted');
  const task = pdfjs.getDocument(pdfDocOptions(url));
  const stop = (): void => void task.destroy();
  signal.addEventListener('abort', stop, { once: true });
  // パスワードの要る PDF は、聞かずに諦める（待ち続けない）
  task.onPassword = stop;
  try {
    const doc = await task.promise;
    const info = (await doc.getMetadata().catch(() => null))?.info as { Title?: unknown } | undefined;
    const title = typeof info?.Title === 'string' ? info.Title.trim().slice(0, 500) : '';
    return { pages: doc.numPages, ...(title ? { title } : {}) };
  } finally {
    signal.removeEventListener('abort', stop);
    await task.destroy();
  }
}

const PARALLEL = 2;
const CACHE_MAX = 200;
const cache = new Map<string, Promise<string | null>>();
let running = 0;
const waiting: (() => void)[] = [];

function limited<T>(fn: () => Promise<T>): Promise<T> {
  return (async () => {
    if (running >= PARALLEL) await new Promise<void>((r) => waiting.push(r));
    running++;
    try {
      return await fn();
    } finally {
      running--;
      waiting.shift()?.();
    }
  })();
}

/** PDF の 1 ページ目を、長い辺が px の画像にする（object URL）。日本語 CMap 対応版 */
export function fixplorPdfThumb(url: string, key: string, px: number): Promise<string | null> {
  const k = `${key}@${px}`;
  const hit = cache.get(k);
  if (hit) return hit;
  const made = limited(() => renderThumb(url, px)).catch(() => null);
  cache.set(k, made);
  if (cache.size > CACHE_MAX) {
    const [oldKey, old] = cache.entries().next().value!;
    cache.delete(oldKey);
    void old.then((u) => u && URL.revokeObjectURL(u));
  }
  return made;
}

async function renderThumb(url: string, px: number): Promise<string | null> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument(pdfDocOptions(url));
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: px / Math.max(base.width, base.height) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const toBlob = (type: string) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, 0.85));
    const blob = (await toBlob('image/webp')) ?? (await toBlob('image/png'));
    return blob ? URL.createObjectURL(blob) : null;
  } finally {
    await task.destroy();
  }
}
