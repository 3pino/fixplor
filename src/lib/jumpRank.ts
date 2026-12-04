// 「フォルダへジャンプ」の並び順。開いたことがあるか・名前の当たり方で段（tier）を決め、同じ段の中は点数の高い順にする。
//
// 段（小さいほど優先）:
//   開いたことがある  先頭一致 1 / 名前に部分一致 2 / パスだけに一致 5
//   開いたことが無い  先頭一致 3 / 名前に部分一致 4 / パスだけに一致 6
//   （語が空のときは、開いたことがあるもの 1、無いもの 3）
//   先頭一致 = 名前（フォルダの名前・ブックマークの表示名）のどれかが、最初の語で始まる。部分一致 = 名前のどれかに、全部の語が含まれる。
//
// 点数 = log2(1 + 頻度の点数) + 加点。頻度の点数は、開いた回数に最後に開いてからの重みを掛けたもの（visits.svelte.ts の visitScore。無ければ 0）。
//   点数 1 が、頻度 2 倍に当たる（加点 6 は、頻度が 64 倍あるのと同じ）。
//   加点 = 基準点ごとの「強さ × 0.5 ^ (距離 / 半減距離)」の最大。基準点は、いま見ているフォルダ・その git リポジトリの根・ブックマーク・ホーム・ドライブ（置き場所）の直下。
//   距離 = フォルダから基準点まで、たどる階層の数（上がる段数 + 下がる段数。兄弟や子孫も含む）。基準点は、同じ置き場所のものだけ使う。

/** 基準点: 置き場所の中のフォルダ（`/` 区切り・先頭の `/` なし。置き場所の根は空）と、その強さ */
export type Anchor = { place: string; dir: string; strength: number };

/** 並べる候補 */
export type Cand = {
  place: string;
  dir: string;
  /** 名前（フォルダの名前・ブックマークの表示名など。先頭一致・部分一致を見る） */
  names: string[];
  /** 開いたことがあれば、頻度の点数（visitScore）。無ければ null */
  freq: number | null;
};

/** 基準点の強さ */
export const STRENGTH = { here: 8, git: 8, bookmark: 5, home: 3, root: 1 } as const;
/** 距離がこれだけ増えるごとに、加点が半分になる */
export const HALF_DISTANCE = 3;

const segments = (dir: string): string[] => dir.split(/[/\\]/).filter((s) => s !== '');

/** 2 つのフォルダのあいだの距離（上がる段数 + 下がる段数） */
export function distance(a: string, b: string): number {
  return distanceOf(segments(a), segments(b));
}

function distanceOf(a: readonly string[], b: readonly string[]): number {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  return a.length - k + (b.length - k);
}

/** 距離 d の加点（強さ × 0.5 ^ (d / 半減距離)） */
export const bonusAt = (strength: number, d: number): number => strength * Math.pow(0.5, d / HALF_DISTANCE);

/** 頻度の点数 → 点（頻度が 2 倍で 1 点） */
export const freqPoints = (freq: number | null): number => (freq === null ? 0 : Math.log2(1 + freq));

/** 段（語は、小文字にそろえたもの） */
export function tierOf(c: Cand, words: readonly string[]): number {
  const visited = c.freq !== null;
  if (words.length === 0) return visited ? 1 : 3;
  const names = c.names.map((n) => n.toLowerCase());
  const kind = names.some((n) => n.startsWith(words[0])) ? 0 : names.some((n) => words.every((w) => n.includes(w))) ? 1 : 2;
  // 開いたことがある: 1・2・5、無い: 3・4・6
  return visited ? [1, 2, 5][kind] : [3, 4, 6][kind];
}

/**
 * 候補を並べる（段が小さいもの・点数が高いものが先。同じなら、渡された順）。
 * 置き場所の根は、候補のある置き場所ごとに、強さ `STRENGTH.root` の基準点として自動で足す。
 */
export function rankJump<T>(items: readonly T[], at: (item: T) => Cand, words: readonly string[], anchors: readonly Anchor[]): T[] {
  const ws = words.map((w) => w.toLowerCase());
  const byPlace = new Map<string, { segs: string[]; strength: number }[]>();
  const add = (a: Anchor): void => {
    let list = byPlace.get(a.place);
    if (!list) byPlace.set(a.place, (list = []));
    list.push({ segs: segments(a.dir), strength: a.strength });
  };
  for (const a of anchors) add(a);
  const cands = items.map((item) => at(item));
  for (const place of new Set(cands.map((c) => c.place))) add({ place, dir: '', strength: STRENGTH.root });
  return items
    .map((item, i) => {
      const c = cands[i];
      const segs = segments(c.dir);
      let bonus = 0;
      for (const a of byPlace.get(c.place) ?? []) bonus = Math.max(bonus, bonusAt(a.strength, distanceOf(a.segs, segs)));
      return { item, i, tier: tierOf(c, ws), score: freqPoints(c.freq) + bonus };
    })
    .sort((a, b) => a.tier - b.tier || b.score - a.score || a.i - b.i)
    .map((x) => x.item);
}
