// インデックスに入れないものの一覧は、1 行に 1 つ: 名前（`*`・`?` が使える。例: `node_modules`・`.*`）か、パス（`/` か `\` を含む。その下も入れない）。

export function cleanIgnore(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const s = raw.trim();
    if (s === '' || s.startsWith('#') || out.includes(s)) continue;
    out.push(s);
  }
  return out;
}
