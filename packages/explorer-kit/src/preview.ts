// プレビュー（右のビュー）で、テキストの先頭を読む。ネットワークの先でも、必要な分だけで切り上げる。

export const PREVIEW_MAX_BYTES = 64 * 1024;
export const PREVIEW_MAX_LINES = 100;

/** 中身が文字か（NUL を含む・UTF-8 として読めない文字が多いものは、文字ではない。BOM 付き UTF-16 や Shift-JIS 等も許容） */
export function looksLikeText(bytes: Uint8Array): boolean {
  return decodeTextBytes(bytes) !== null;
}

function hasNullInSample(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

function utf8LooksValid(bytes: Uint8Array, more: boolean): string | null {
  const n = Math.min(bytes.length, 8192);
  const sample = new TextDecoder('utf-8').decode(bytes.subarray(0, n));
  if (sample.length === 0) return '';
  let bad = 0;
  for (const ch of sample) if (ch === '\uFFFD') bad++;
  if (bad === 0 || (bytes.length <= 8192 && bad <= 1 && sample.endsWith('\uFFFD')) || bad / sample.length < 0.02) {
    let text = new TextDecoder('utf-8').decode(bytes);
    if (more) text = text.replace(/\uFFFD$/, '');
    return text;
  }
  return null;
}

/** バイト列を UTF-8 / UTF-16(BOM) / Shift-JIS / EUC-JP としてデコードする。バイナリなら null */
export function decodeTextBytes(bytes: Uint8Array, more = false): string | null {
  if (bytes.length === 0) return '';
  // UTF-16 BOM
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  if (hasNullInSample(bytes)) return null;
  const utf8 = utf8LooksValid(bytes, more);
  if (utf8 !== null) return utf8;
  // Windows の Shift-JIS 等へのフォールバック（末尾の途切れを考慮して 1 バイト戻しても試す）
  for (const enc of ['shift_jis', 'euc-jp'] as const) {
    for (const trim of more ? [0, 1] : [0]) {
      if (trim >= bytes.length) continue;
      try {
        return new TextDecoder(enc, { fatal: true }).decode(trim === 0 ? bytes : bytes.subarray(0, bytes.length - trim));
      } catch {
        // 次の候補へ
      }
    }
  }
  return null;
}

export function headOf(text: string, bytesCut: boolean, maxLines = PREVIEW_MAX_LINES): { text: string; truncated: boolean } {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length <= maxLines) return { text: lines.join('\n'), truncated: bytesCut };
  return { text: lines.slice(0, maxLines).join('\n'), truncated: true };
}

export type HeadRead = { bytes: Uint8Array; more: boolean };

export async function readHead(url: string, signal: AbortSignal, max = PREVIEW_MAX_BYTES, fetcher: typeof fetch = fetch): Promise<HeadRead> {
  const res = await fetcher(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!res.body) {
    const all = new Uint8Array(await res.arrayBuffer());
    return { bytes: all.subarray(0, max), more: all.length > max };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let more = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
    if (total >= max) {
      more = true;
      void reader.cancel().catch(() => {});
      break;
    }
  }
  const out = new Uint8Array(Math.min(total, max));
  let at = 0;
  for (const c of chunks) {
    const take = Math.min(c.length, out.length - at);
    if (take <= 0) break;
    out.set(c.subarray(0, take), at);
    at += take;
  }
  return { bytes: out, more: more || total > max };
}
