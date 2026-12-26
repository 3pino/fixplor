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

/** A small kana where Japanese puts one (シャ・ファ) */
const SMALL_KANA = /[ｷｼﾁﾆﾋﾐﾘ][ｬｭｮ]|[ﾌﾃ][ｧｨｪｫ]/;
/**
 * Sound marks and the long vowel mark. One alone says nothing: its byte is also the second byte of common kanji in
 * EUC-JP (図面 reads as ｿﾞﾌﾌ)
 */
const KANA_MARKS = /[ﾞﾟｰ]/g;

/** Katakana words show themselves: two marks, or a small kana */
const looksKana = (text: string): boolean => (text.match(KANA_MARKS)?.length ?? 0) >= 2 || SMALL_KANA.test(text);

/**
 * The text beside ASCII is half-width katakana written as words are: marks and small kana only where they can stand.
 * Japanese in Shift_JIS written this way often reads as kanji in EUC-JP too, so the count of half-width kana does not
 * tell which it is
 */
function isKanaName(text: string): boolean {
  let prev = ' ';
  let kana = false;
  for (const c of text) {
    if (c > '\u007f') {
      if (c < '\uFF66' || c > '\uFF9F') return false;
      if (c === 'ﾞ' && !'ｳｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾊﾋﾌﾍﾎﾜｦ'.includes(prev)) return false;
      if (c === 'ﾟ' && !'ﾊﾋﾌﾍﾎ'.includes(prev)) return false;
      if ('ｧｨｩｪｫｬｭｮｯｰ'.includes(c) && !(prev >= '\uFF66' && prev <= '\uFF9F')) return false;
      // No word lengthens a long vowel, a small tsu or an n
      if (c === 'ｰ' && 'ｰｯﾝ'.includes(prev)) return false;
      if ('ｬｭｮ'.includes(c) && !'ｷｼﾁﾆﾋﾐﾘﾞﾟﾌﾃ'.includes(prev)) return false;
      kana = true;
    }
    prev = c;
  }
  return kana;
}

/** The bytes, read as EUC-JP, have a kanji of the second level (rarely used in names) */
function hasRareKanji(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; ) {
    if (bytes[i] < 0x80) i += 1;
    else if (bytes[i] === 0x8f) i += 3;
    else if (bytes[i] >= 0xd0) return true;
    else i += 2;
  }
  return false;
}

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
/** More than the names of any folder that is shown: a smaller one is cleared again and again while sorting */
const CACHE_LIMIT = 100_000;

function readName(name: string): Read {
  const known = cache.get(name);
  if (known) return known;
  const bytes = bytesOf(name);
  const reads: Read[] = [];
  for (const [encoding, decoder] of bytes ? japaneseDecoders() : []) {
    let text: string;
    try {
      text = decoder.decode(bytes!);
    } catch {
      continue;
    }
    if (!NOT_TEXT.test(text)) reads.push({ text, encoding });
  }
  // Shift_JIS kana when it can only be that; otherwise the reading with fewer half-width kana
  const kana = reads.find((r) => r.encoding === 'Shift_JIS' && isKanaName(r.text) && (looksKana(r.text) || hasRareKanji(bytes!)));
  const halfKana = (r: Read): number => r.text.match(HALF_KANA)?.length ?? 0;
  const best: Read | undefined = kana ?? reads.sort((a, b) => halfKana(a) - halfKana(b))[0];
  const read = best ?? { text: name.replace(MARKS, (run) => '\uFFFD'.repeat([...run].length)), encoding: '文字化け' as const };
  if (cache.size >= CACHE_LIMIT) cache.clear();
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
