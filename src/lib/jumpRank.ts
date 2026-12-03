import { visitScore, type Visit } from './visits.svelte';

// 「フォルダへジャンプ」で、まだ開いたことのないフォルダ同士の並び順。開いたことのある親フォルダの点数で決める:
// 「いちばん近い親の点数」+「その上の親の点数の 1/2」+「そのさらに上の 1/4」+ …（開いたことのない親は 0 点）。
// たとえば `C:/Program Files/Git/user/bin` なら、user・Git・Program Files の点数に、1・1/2・1/4 を掛けて足す。

/** フォルダのパスの、親の並び（近い順）。いちばん上（空）は含めない。`/` で区切る（先頭の `/` があっても、なくてもよい） */
export function ancestorsOf(dir: string): string[] {
  const out: string[] = [];
  let d = dir.replace(/\/+$/, '');
  for (;;) {
    const i = d.lastIndexOf('/');
    if (i < 0) break;
    d = d.slice(0, i);
    if (d === '') break;
    out.push(d);
  }
  return out;
}

/** 親の点数の和を求める関数を作る（履歴の点数の表を、1 回だけ作る） */
export function parentScorer(visits: readonly Visit[], now: number = Date.now()): (place: string, dir: string) => number {
  const byPlace = new Map<string, Map<string, number>>();
  for (const v of visits) {
    let m = byPlace.get(v.place);
    if (!m) byPlace.set(v.place, (m = new Map()));
    m.set(v.dir, visitScore(v, now));
  }
  return (place, dir) => {
    const m = byPlace.get(place);
    if (!m) return 0;
    let sum = 0;
    let weight = 1;
    for (const a of ancestorsOf(dir)) {
      sum += (m.get(a) ?? 0) * weight;
      weight /= 2;
    }
    return sum;
  };
}

/** 親の点数が高い順に並べる（同点は、渡された順のまま） */
export function rankByParents<T>(items: readonly T[], at: (item: T) => { place: string; dir: string }, visits: readonly Visit[], now: number = Date.now()): T[] {
  const score = parentScorer(visits, now);
  return items
    .map((item, i) => ({ item, i, s: score(at(item).place, at(item).dir) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.item);
}
