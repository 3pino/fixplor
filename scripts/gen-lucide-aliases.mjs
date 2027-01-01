// アイコンを別名でも絞り込めるための一覧。lucide を上げたときに、`node scripts/gen-lucide-aliases.mjs` で作り直す。
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../node_modules/@lucide/svelte/dist/icons/', import.meta.url));
const at = (name) => fileURLToPath(new URL(`../src/lib/${name}`, import.meta.url));
const files = readdirSync(dir);
const names = files.filter((f) => f.endsWith('.svelte')).map((f) => f.slice(0, -'.svelte'.length)).sort();
const aliases = {};
for (const f of files.filter((f) => f.endsWith('.js')).sort()) {
  const name = f.slice(0, -3);
  const m = /export \{ default \} from "\.\/([^"]+)\.svelte";/.exec(readFileSync(dir + f, 'utf8'));
  if (m && m[1] !== name) aliases[name] = m[1];
}
writeFileSync(at('lucideNames.json'), JSON.stringify(names) + '\n');
writeFileSync(at('lucideAliases.json'), JSON.stringify(aliases, null, 1) + '\n');
console.log(`名前 ${names.length} 件、別名 ${Object.keys(aliases).length} 件`);
