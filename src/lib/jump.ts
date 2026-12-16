// 「ジャンプ」の探索の型と、結果の合わせ方。照合・点数・並べ方は Rust（src-tauri/src/fs/jump.rs）にあり、ここには点数の式は無い。
// 画面は、Rust が付けた (段, 点数) を比べて、いくつかの答え（候補・ローカルとネットワークのインデックス）を 1 つの並びに合わせるだけ。

/** 基準点の種類（強さは Rust が決める） */
export type JumpAnchorKind = 'here' | 'git' | 'bookmark' | 'home' | 'root';
/** 基準点: 置き場所の中のフォルダ（`/` 区切り・先頭の `/` なし。置き場所の根は空） */
export type JumpAnchor = { place: string; dir: string; kind: JumpAnchorKind };
/** 並べる候補（履歴・ブックマーク・ドライブ） */
export type JumpItem = {
  key: string;
  place: string;
  dir: string;
  /** 名前（フォルダの名前・ブックマークの表示名） */
  names: string[];
  /** 開いたことがあれば、頻度の点数（visitScore）。無ければ null */
  freq: number | null;
};

export type JumpRequest = {
  words: string[];
  items: JumpItem[];
  anchors: JumpAnchor[];
  /** このデバイスの置き場所の id */
  local: string;
  /** インデックスからも探すか */
  index: boolean;
  dirsOnly?: boolean;
  /** すでに候補にあるこのデバイスのフォルダ（インデックスの結果から除く） */
  exclude: string[];
  limit: number;
};

/** 探すときのインデックスの様子: ready 使える / rebuilding 前のもので探している（作り直し中）/ first 初めて作っている最中（読めた分だけ）/ none まだ無い（Android など） */
export type IndexState = 'ready' | 'rebuilding' | 'first' | 'none';

/** 結果の 1 件。候補なら key（dir は null）、このデバイスのインデックスで見つけたものなら dir（key は空）。段・点数は Rust のもの */
export type JumpFound = { key: string; dir: string | null; file?: true; tier: number; score: number };

export type JumpResult = { hits: JumpFound[]; index: { state: IndexState; count: number } };

/** 先頭の区切りだけがフォルダ限定の指定。末尾の区切りは照合から除く。 */
export function jumpQuery(raw: string): { words: string[]; dirsOnly: boolean } {
  const text = raw.trim().replaceAll('\\', '/');
  return { words: text.replace(/^\/+|\/+$/g, '').trim().toLowerCase().split(/\s+/).filter(Boolean), dirsOnly: text.startsWith('/') };
}

/** 全部の語が、画面に出す名前かパスに含まれるか。 */
export function matchesJumpEntry(entry: { label: string; title?: string }, words: readonly string[], normalizePath = true): boolean {
  const text = `${entry.label}\n${normalizePath ? entry.title?.replaceAll('\\', '/') ?? '' : entry.title ?? ''}`.toLowerCase();
  return words.every((word) => text.includes(word));
}

/** 並びの比べ方（Rust の `jump::order` と同じ: 段が小さいものが先、同じなら点数が高いものが先） */
export const byRank = (a: { tier: number; score: number }, b: { tier: number; score: number }): number => a.tier - b.tier || b.score - a.score;

/** いくつかの答えを、1 つの並びに合わせる（段・点数の順。同じなら、先に渡したものが先）。同じ id のものは、先に来る 1 つだけ */
export function mergeRanked<T extends { tier: number; score: number }>(lists: readonly (readonly T[])[], id: (x: T) => string, limit: number): T[] {
  const all = lists.flat().map((x, i) => ({ x, i }));
  all.sort((a, b) => byRank(a.x, b.x) || a.i - b.i);
  const seen = new Set<string>();
  const out: T[] = [];
  for (const { x } of all) {
    const k = id(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
    if (out.length >= limit) break;
  }
  return out;
}
