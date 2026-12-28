// 「フォルダへジャンプ」のディスク全体のインデックスに、入れないもの（利用者が編集した一覧）。このデバイスの値で、Rust が保存する（`settings.rs` の `IndexIgnoreFile`）。
// 保存が無ければ、Rust の既定（`fs_dir_index_defaults`）を使う。1 行に 1 つ: 名前（`*`・`?` が使える。例: `node_modules`・`.*`）か、パス（`/` か `\` を含む。その下も入れない）。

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
