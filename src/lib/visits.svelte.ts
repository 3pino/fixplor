import { savedDir } from './fs/mapping';
import { read, write } from './settings.svelte';

// zoxide と同じ考えで、訪れた回数と最後に訪れた時刻から「よく使う順（frecency）」を付ける。

export type Visit = { place: string; dir: string; /** 訪れた回数（古い履歴を薄めるため、小数になる） */ count: number; /** 最後に訪れた時刻（ミリ秒） */ last: number };

const KEY = 'fixplor.visits';
/** 保存する件数の上限（超えたら、順位の低いものから捨てる） */
export const MAX_VISITS = 1000;
/** 回数の合計の上限（超えたら、全部を 0.9 倍して古い履歴を薄める。1 未満になったものは捨てる） */
export const MAX_TOTAL = 10000;

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export function visitScore(v: Pick<Visit, 'count' | 'last'>, now: number): number {
  const age = now - v.last;
  const weight = age < HOUR ? 4 : age < DAY ? 2 : age < 7 * DAY ? 0.5 : 0.25;
  return v.count * weight;
}

/** 壊れた項目は捨てる。同じ場所・フォルダは先のものだけ */
export function parseVisits(raw: string | null): Visit[] {
  if (raw === null) return [];
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: Visit[] = [];
  for (const x of v) {
    const e = x as Partial<Visit> | null;
    if (!e || typeof e.place !== 'string' || typeof e.dir !== 'string' || typeof e.count !== 'number' || typeof e.last !== 'number') continue;
    if (!Number.isFinite(e.count) || !Number.isFinite(e.last) || e.count <= 0) continue;
    const dir = savedDir(e.place, e.dir);
    if (out.some((o) => o.place === e.place && o.dir === dir)) continue;
    out.push({ place: e.place, dir, count: e.count, last: e.last });
  }
  return out;
}

class Visits {
  list = $state.raw<Visit[]>(parseVisits(read(KEY)));

  private save(next: Visit[]): void {
    this.list = next;
    write(KEY, JSON.stringify(next));
  }

  record(place: string, dir: string, now: number = Date.now()): void {
    const i = this.list.findIndex((v) => v.place === place && v.dir === dir);
    let next = i < 0 ? [...this.list, { place, dir, count: 1, last: now }] : this.list.map((v, j) => (j === i ? { ...v, count: v.count + 1, last: now } : v));
    if (next.reduce((sum, v) => sum + v.count, 0) > MAX_TOTAL) next = next.map((v) => ({ ...v, count: v.count * 0.9 })).filter((v) => v.count >= 1);
    if (next.length > MAX_VISITS) next = this.rank(next, now).slice(0, MAX_VISITS);
    this.save(next);
  }

  remove(place: string, dir: string): void {
    if (this.list.some((v) => v.place === place && v.dir === dir)) this.save(this.list.filter((v) => !(v.place === place && v.dir === dir)));
  }

  removePlace(place: string): void {
    if (this.list.some((v) => v.place === place)) this.save(this.list.filter((v) => v.place !== place));
  }

  private rank(list: readonly Visit[], now: number): Visit[] {
    return list
      .map((v, i) => ({ v, i, s: visitScore(v, now) }))
      .sort((a, b) => b.s - a.s || b.v.last - a.v.last || a.i - b.i)
      .map((x) => x.v);
  }

  /** 点数が同じなら、最近のものが先 */
  ranked(now: number = Date.now()): Visit[] {
    return this.rank(this.list, now);
  }

  reload(): void {
    this.list = parseVisits(read(KEY));
  }
}

export const visits = new Visits();
