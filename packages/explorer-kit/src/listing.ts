import { shownName } from './names';
import type { Entry } from './types';

/** 並べる key（名前・種類・更新日時・作成日時・サイズ）と向き。作成日時を持たない項目は、いちばん古い扱い */
export type SortKey = 'name' | 'kind' | 'modified' | 'created' | 'size';
export type SortOrder = 'asc' | 'desc';

// One collator for all: making one at every comparison (`localeCompare` with options) is most of the time of a large sort
const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });
const byName = (a: Entry, b: Entry) => collator.compare(shownName(a.name), shownName(b.name));

/**
 * 並び順: foldersFirst が真（既定）なら、フォルダは向きに関係なく先。同じ種類の中を key で並べる（向きは asc・desc）。偽なら、フォルダもファイルも分けずに key で並べる。
 * 同じ値のものは、向きに関係なく名前の順（大文字・小文字・数字の桁を区別しない）。
 * 種類（kind）で並べるときは、種類の文字を返す kindOf（一覧の「種類」の列と同じもの）を渡す（無ければ、名前の順）
 */
export function sortEntries(entries: Iterable<Entry>, key: SortKey = 'name', order: SortOrder = 'asc', kindOf?: (e: Entry) => string, foldersFirst = true): Entry[] {
  const dir = order === 'asc' ? 1 : -1;
  const list = [...entries];
  // asked once for each entry, not at every comparison
  const kinds = key === 'kind' && kindOf ? new Map(list.map((e) => [e, kindOf(e)])) : null;
  return list.sort((a, b) => {
    // フォルダへのショートカットも、フォルダの位置（ファイルより前）
    const aDir = a.kind === 'dir' || a.iconKind === 'dir';
    const bDir = b.kind === 'dir' || b.iconKind === 'dir';
    if (foldersFirst && aDir !== bDir) return aDir ? -1 : 1;
    if (key === 'name') return byName(a, b) * dir;
    const c =
      key === 'kind'
        ? kinds
          ? collator.compare(kinds.get(a)!, kinds.get(b)!)
          : 0
        : key === 'modified'
          ? a.modified - b.modified
          : key === 'created'
            ? (a.created ?? 0) - (b.created ?? 0)
            : a.size - b.size;
    return c !== 0 ? c * dir : byName(a, b);
  });
}

export function kindLabel(e: Entry, isImage: (name: string, mime?: string | null) => boolean): string {
  if (e.kind === 'dir') return 'フォルダ';
  if (e.shortcut) return e.iconKind === 'dir' ? 'フォルダ' : 'ファイル';
  if (isImage(e.name, e.mime)) return '画像';
  const dot = e.name.lastIndexOf('.');
  return dot > 0 && dot < e.name.length - 1 ? e.name.slice(dot + 1).toUpperCase() : 'ファイル';
}

/** 名前を、名前の本体と拡張子（ドット付き。`.txt`）に分ける。収まらないとき、拡張子は残して、本体を省略するために使う。拡張子が無い・長すぎる（10 文字より長い）ときは、分けない */
export function splitExt(name: string): [string, string] {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1 || name.length - dot > 10) return [name, ''];
  return [name.slice(0, dot), name.slice(dot)];
}

export function breadcrumbs(dir: string): { name: string; path: string }[] {
  const out: { name: string; path: string }[] = [];
  let acc = '';
  for (const seg of dir === '' ? [] : dir.split('/')) {
    acc = acc === '' ? seg : `${acc}/${seg}`;
    out.push({ name: seg, path: acc });
  }
  return out;
}

export function pathToText(dir: string): string {
  if (/^[A-Za-z]:$/.test(dir)) return `${dir}\\`;
  return /^[A-Za-z]:|^\\\\/.test(dir) ? dir.replaceAll('/', '\\') : `/${dir}`;
}

export function textToPath(text: string, windows = false): string {
  const t = text.trim();
  // UNC の先頭を残す。Windows の入力なら // や /\ でも共有として扱う。
  const unc = t.startsWith('\\\\') || (windows && /^[\\/]{2}/.test(t));
  const parts: string[] = [];
  for (const seg of (unc ? t.slice(2) : t).split(/[\\/]+/)) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  if (!unc) return parts.join('/');
  return [`\\\\${parts.slice(0, 2).join('\\')}`, ...parts.slice(2)].join('/');
}

/**
 * パス欄に打った文字を、移る先の画面のパスにする。`textToPath` に加えて、次を解く。
 * - `~`・`~/docs`（`~\docs`）: ホーム（`home`。無い置き場所では、そのまま `textToPath` に渡す）から
 * - `.`・`..`・`./a`・`../a`: 今いるフォルダ（`cwd`）から
 * 先頭が `/`・`\`・ドライブ・`\\`・他の名前なら、いちばん上からのパス
 */
export function resolveTypedPath(text: string, cwd: string, home?: string, windows = false): string {
  const t = text.trim();
  const tilde = /^~(?=$|[\\/])/.test(t);
  if (tilde && home !== undefined) return textToPath(`${home}/${t.slice(1)}`);
  if (/^\.\.?(?=$|[\\/])/.test(t)) return textToPath(`${cwd}/${t}`);
  return textToPath(t, windows);
}

export function entryAction(e: Entry, viewerKind: (name: string, mime?: string | null) => string | null): string {
  if (e.kind === 'dir') return 'enter';
  return viewerKind(e.name, e.mime) ?? 'file';
}
