// 名前・パスの表示。UTF-8 でない名前は、置き場所が、読めないバイト（Windows は対になっていないサロゲート）を 1 つずつ
// 私用領域の文字にして渡す（Fixplor の Rust の `fs/name.rs` の形）。**操作（パス・名前の比較・保存）には、その文字列をそのまま使い**、
// 画面に出すときだけ、ここで読める形にする。UTF-8 の名前は、何も変えない。

/** U+10FE00 + byte: a byte of a name that is not UTF-8 */
const BYTE_BASE = 0x10fe00;
const MARK = /[\u{10E800}-\u{10EFFF}\u{10FE00}-\u{10FEFF}]/u;
const MARKS = /[\u{10E800}-\u{10EFFF}\u{10FE00}-\u{10FEFF}]+/gu;

/** How a name that is not UTF-8 was read. `文字化け`: it could not be read */
export type NameEncoding = 'Shift_JIS' | 'EUC-JP' | '文字化け';

/** True when the name (or a part of the path) is not UTF-8 */
export const isEscaped = (text: string): boolean => MARK.test(text);

type Read = { text: string; encoding: NameEncoding };

/** Half-width katakana: what Japanese text in the other encoding mostly turns into */
const HALF_KANA = /[\uFF61-\uFF9F]/g;
/** Control characters and private use: not a reading */
const NOT_TEXT = /[\u0000-\u001f\u007f-\u009f\uE000-\uF8FF]/;

let decoders: [NameEncoding, TextDecoder][] | null = null;
function japaneseDecoders(): [NameEncoding, TextDecoder][] {
  if (decoders) return decoders;
  decoders = [];
  for (const encoding of ['EUC-JP', 'Shift_JIS'] as const) {
    try {
      decoders.push([encoding, new TextDecoder(encoding.toLowerCase(), { fatal: true })]);
    } catch {
      // This WebView cannot read the encoding: the name is shown as unreadable
    }
  }
  return decoders;
}

/** The bytes of one name. Null when it has a mark that is not a byte (Windows) */
function bytesOf(name: string): Uint8Array | null {
  const out: number[] = [];
  const utf8 = new TextEncoder();
  for (const c of name) {
    const code = c.codePointAt(0)!;
    if (code >= BYTE_BASE && code < BYTE_BASE + 0x100) out.push(code - BYTE_BASE);
    else if (MARK.test(c)) return null;
    else out.push(...utf8.encode(c));
  }
  return Uint8Array.from(out);
}

const cache = new Map<string, Read>();

function readName(name: string): Read {
  const known = cache.get(name);
  if (known) return known;
  const bytes = bytesOf(name);
  let best: Read | null = null;
  let bestScore = Infinity;
  for (const [encoding, decoder] of bytes ? japaneseDecoders() : []) {
    let text: string;
    try {
      text = decoder.decode(bytes!);
    } catch {
      continue;
    }
    const score = text.match(HALF_KANA)?.length ?? 0;
    if (!NOT_TEXT.test(text) && score < bestScore) {
      best = { text, encoding };
      bestScore = score;
    }
  }
  const read = best ?? { text: name.replace(MARKS, (run) => '\uFFFD'.repeat([...run].length)), encoding: '文字化け' as const };
  if (cache.size >= 5000) cache.clear();
  cache.set(name, read);
  return read;
}

/** The text to show for a name or a path (`/` separated). Never use it to operate on a file */
export function shownName(text: string): string {
  if (!isEscaped(text)) return text;
  return text
    .split('/')
    .map((part) => (isEscaped(part) ? readName(part).text : part))
    .join('/');
}

/** The last name of a path, as shown (for messages) */
export const shownBase = (path: string): string => shownName(path.slice(path.lastIndexOf('/') + 1));

/** How the last name of the path was read. Null for a UTF-8 name */
export function nameEncoding(path: string): NameEncoding | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return isEscaped(name) ? readName(name).encoding : null;
}

/**
 * A path typed into the path field, which showed `current` with `shownName`: the leading folders that still read as
 * those of `current` keep their real names
 */
export function typedRealPath(typed: string, current: string): string {
  if (!isEscaped(current)) return typed;
  const parts = typed.split('/');
  const real = current.split('/');
  for (let i = 0; i < parts.length && i < real.length && parts[i] === shownName(real[i]); i++) parts[i] = real[i];
  return parts.join('/');
}
