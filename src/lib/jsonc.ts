/**
 * JSONC (JSON with Comments and Trailing Commas) パーサー・フォーマッター。
 * 文字列リテラルの中を壊さずに `//` 行コメント、`/* ... *\/` ブロックコメント、および末尾カンマを除去する。
 */

export function stripJsonc(text: string): string {
  // UTF-8 BOM を落とす
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  const n = src.length;

  while (i < n) {
    const ch = src[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    // 行コメント //
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }

    // ブロックコメント /* ... */
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      if (i < n) i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  // 文字列の外側の末尾カンマ（`, }` / `, ]`）を取り除く
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let k = 0; k < out.length; k++) {
    const ch = out[k];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let m = k + 1;
      while (m < out.length && /\s/.test(out[m])) m++;
      if (out[m] === '}' || out[m] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

export function parseJsonc<T = unknown>(text: string): T {
  return JSON.parse(stripJsonc(text)) as T;
}

const SECTION_COMMENTS: Record<string, string> = {
  version: '設定ファイルの形式バージョン',
  showHidden: '隠しファイル・フォルダを表示するか',
  foldersFirst: '並び替えキーごとにフォルダを先に並べるか',
  haptics: 'Android で長押しメニュー時に振動するか',
  appIcons: 'アプリのファイル（exe・apk など）を、ファイルごとのアイコンで表示するか',
  defaultView: '表示の指定が無いフォルダの表示（"details": 詳細、"grid": アイコン）',
  views: '表示するペイン（bookmarks / parents / preview）と Android スワイプ画面',
  columns: '詳細表示の列幅（px）',
  menus: 'ツールバー・右クリックメニューのレイアウト設定',
  rules: '拡張子・条件ごとの見た目ルール（色・アイコンなど）',
  hotkeys: '既定と異なるカスタムショートカット',
  bookmarks: '左ペインのブックマーク一覧',
  places: '追加されたネットワーク共有・クラウドの場所',
  dirs: 'フォルダごとの表示形式・ソート設定（"details" の指定には "viewChosen": true。false は指定なし）',
};

/** 人が読み書きしやすいコメント付き JSONC 文字列として整形する */
export function formatSettingsJsonc(obj: Record<string, unknown>): string {
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
  const lines: string[] = [
    '// Fixplor 設定ファイル (JSONC: `//` と `/* ... */` コメント、末尾カンマが使えます)',
    '{',
  ];
  keys.forEach((key, idx) => {
    const comment = SECTION_COMMENTS[key];
    if (comment) {
      lines.push(`  // ${comment}`);
    }
    const val = JSON.stringify(obj[key], null, 2) ?? 'null';
    const indented = val.split('\n').map((l, li) => (li === 0 ? l : `  ${l}`)).join('\n');
    const comma = idx < keys.length - 1 ? ',' : '';
    lines.push(`  ${JSON.stringify(key)}: ${indented}${comma}`);
  });
  lines.push('}');
  return lines.join('\n') + '\n';
}
