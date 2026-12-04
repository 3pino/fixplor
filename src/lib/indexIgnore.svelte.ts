import { read, write } from './settings.svelte';

// 「フォルダへジャンプ」のディスク全体のインデックスに、入れないもの（利用者が編集した一覧）。各デバイスに保存する。
// 保存が無ければ、Rust の既定（`fs_dir_index_defaults`）を使う。1 行に 1 つ: 名前（`*`・`?` が使える。例: `node_modules`・`.*`）か、パス（`/` か `\` を含む。その下も入れない）。

const KEY = 'fixplor.indexIgnore';

/** 一覧を整える（前後の空白を除く・空の行と `#` で始まる行を捨てる・同じものは 1 つ） */
export function cleanIgnore(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const s = raw.trim();
    if (s === '' || s.startsWith('#') || out.includes(s)) continue;
    out.push(s);
  }
  return out;
}

/** 保存した文字から読む。壊れていれば null（既定を使う） */
export function parseIgnore(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return null;
    return cleanIgnore(v);
  } catch {
    return null;
  }
}

class IndexIgnore {
  /** 利用者が変えた一覧。null なら、既定のまま */
  custom = $state.raw<string[] | null>(parseIgnore(read(KEY)));

  /** 一覧を保存する。null（既定に戻す）なら、保存を消す代わりに「既定」と分かる形にする */
  set(list: readonly string[] | null): void {
    this.custom = list === null ? null : cleanIgnore(list);
    write(KEY, this.custom === null ? 'null' : JSON.stringify(this.custom));
  }

  reload(): void {
    this.custom = parseIgnore(read(KEY));
  }
}

export const indexIgnore = new IndexIgnore();
