// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_TOTAL, MAX_VISITS, parseVisits, visitScore, visits } from './visits.svelte';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;

describe('parseVisits', () => {
  it('壊れた値・壊れた項目は捨て、同じ場所とフォルダの重なりは先のものだけ残す', () => {
    expect(parseVisits(null)).toEqual([]);
    expect(parseVisits('{')).toEqual([]);
    expect(parseVisits('{"a":1}')).toEqual([]);
    const raw = JSON.stringify([
      { place: 'local', dir: 'home/me', count: 3, last: 10 },
      { place: 'local', dir: 'home/me', count: 9, last: 20 },
      { place: 'local', dir: 5, count: 1, last: 1 },
      { place: 'local', dir: 'x', count: 0, last: 1 },
      { place: 'local', dir: 'y', count: 'a', last: 1 },
      { place: 'p1', dir: '', count: 1, last: 1 },
    ]);
    expect(parseVisits(raw)).toEqual([
      { place: 'local', dir: 'home/me', count: 3, last: 10 },
      { place: 'p1', dir: '', count: 1, last: 1 },
    ]);
  });
});

describe('visitScore（zoxide と同じ重み）', () => {
  it('最後に訪れてからの経過で、回数に掛ける重みが変わる', () => {
    const at = (age: number): number => visitScore({ count: 2, last: NOW - age }, NOW);
    expect(at(HOUR - 1)).toBe(8);
    expect(at(HOUR)).toBe(4);
    expect(at(DAY - 1)).toBe(4);
    expect(at(DAY)).toBe(1);
    expect(at(7 * DAY - 1)).toBe(1);
    expect(at(7 * DAY)).toBe(0.5);
  });
});

describe('visits', () => {
  beforeEach(() => {
    localStorage.clear();
    visits.reload();
  });

  it('record: 訪れるたびに回数が増え、時刻が更新される。保存される', () => {
    visits.record('local', 'a', 100);
    visits.record('local', 'b', 200);
    visits.record('local', 'a', 300);
    expect(visits.list).toEqual([
      { place: 'local', dir: 'a', count: 2, last: 300 },
      { place: 'local', dir: 'b', count: 1, last: 200 },
    ]);
    visits.reload();
    expect(visits.list).toHaveLength(2);
  });

  it('ranked: 点数の高い順。同じ点数なら最近のものが先。回数が多くても古ければ、最近のものに負ける', () => {
    visits.record('local', 'old', NOW - 30 * DAY);
    visits.record('local', 'old', NOW - 30 * DAY);
    visits.record('local', 'old', NOW - 30 * DAY);
    visits.record('local', 'new', NOW - 10 * 60_000);
    visits.record('local', 'same1', NOW - 3 * HOUR);
    visits.record('local', 'same2', NOW - 2 * HOUR);
    expect(visits.ranked(NOW).map((v) => v.dir)).toEqual(['new', 'same2', 'same1', 'old']);
  });

  it('回数の合計が上限を超えたら、全部を薄めて、1 未満になったものは捨てる', () => {
    visits.record('local', 'rare', NOW);
    for (let i = 0; i < MAX_TOTAL; i++) visits.record('local', 'often', NOW);
    expect(visits.list.map((v) => v.dir)).toEqual(['often']);
    expect(visits.list[0].count).toBeLessThan(MAX_TOTAL);
  });

  it('件数が上限を超えたら、順位の低いものから捨てる', () => {
    for (let i = 0; i < MAX_VISITS; i++) visits.record('local', `d${i}`, NOW - 30 * DAY);
    visits.record('local', 'fresh', NOW);
    expect(visits.list).toHaveLength(MAX_VISITS);
    expect(visits.list.some((v) => v.dir === 'fresh')).toBe(true);
  });

  it('remove・removePlace: 履歴から消す。無いものは何もしない', () => {
    visits.record('local', 'a', 1);
    visits.record('p1', 'a', 1);
    visits.record('p1', 'b', 1);
    visits.remove('local', 'none');
    visits.remove('local', 'a');
    expect(visits.list.map((v) => `${v.place}:${v.dir}`)).toEqual(['p1:a', 'p1:b']);
    visits.removePlace('p1');
    visits.removePlace('p1');
    expect(visits.list).toEqual([]);
  });
});
