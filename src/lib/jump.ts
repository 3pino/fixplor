// 照合・点数・並べ方は Rust（src-tauri/src/fs/jump.rs）にある。こちらは Rust が付けた点数を比べて合わせるだけ。

import { withWslDollar } from './fs/mapping';

/** 強さは Rust が決める */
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

/** The index as searched: ready / rebuilding (the previous one is searched) / first (made for the first time, what is read so far) / partial (some drives or places are not in it yet, the others are searched) / none (there is none, as on Android) */
export type IndexState = 'ready' | 'rebuilding' | 'first' | 'partial' | 'none';

/** 結果の 1 件。候補なら key（dir は null）、このデバイスのインデックスで見つけたものなら dir（key は空）。点数は Rust のもの */
export type JumpFound = { key: string; dir: string | null; file?: true; score: number };

/** `more` は、`limit` を超える候補がある */
export type JumpResult = { hits: JumpFound[]; more?: boolean; index: { state: IndexState; count: number } };

export function jumpQuery(raw: string): string[] {
  const text = raw.trim().replaceAll('\\', '/');
  return text.replace(/^\/+|\/+$/g, '').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** A WSL path is found by `\\wsl.localhost` and by `\\wsl$` */
export function matchesJumpEntry(entry: { label: string; title?: string }, words: readonly string[], normalizePath = true): boolean {
  const text = withWslDollar(`${entry.label}\n${normalizePath ? entry.title?.replaceAll('\\', '/') ?? '' : entry.title ?? ''}`.toLowerCase());
  return words.every((word) => text.includes(word));
}

/** 並びの比べ方（Rust の `jump::order` と同じ: 点数が高いものが先） */
export const byRank = (a: { score: number }, b: { score: number }): number => b.score - a.score;

/** 同じ点数なら先に渡したものが先。同じ id は先に来る 1 つだけ残す */
export function mergeRanked<T extends { score: number }>(lists: readonly (readonly T[])[], id: (x: T) => string, limit: number): T[] {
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
