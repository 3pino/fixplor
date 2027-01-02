import { describe, expect, it, vi } from 'vitest';
import { DirIndex, FOLLOW_MS, affects } from './dirIndex.svelte';
import { file } from '../test-support/fakes';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('一覧の手元の写し', () => {
  it('必要になったフォルダだけ読み、読んだものは読み直さない', async () => {
    const list = vi.fn(async () => [file('docs/a.txt')]);
    const index = new DirIndex({ list });
    expect(index.state('docs')).toBeUndefined();
    index.ensure('docs');
    expect(index.state('docs')).toEqual({ kind: 'loading' });
    await tick();
    const st = index.state('docs');
    expect(st?.kind === 'ok' && [...st.entries.keys()]).toEqual(['a.txt']);
    index.ensure('docs');
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('変わった項目に関わる写しだけ古いものにする（項目のフォルダと親は見せたまま読み直す。中身は捨てる）', async () => {
    const index = new DirIndex({ list: async () => [] });
    for (const d of ['', 'docs', 'docs/sub', 'other']) index.ensure(d);
    await tick();
    index.invalidate('docs/sub');
    expect(index.state('docs')).toMatchObject({ kind: 'ok', stale: true });
    expect(index.state('docs/sub')).toMatchObject({ kind: 'ok', stale: true });
    index.ensure('docs');
    expect(index.state('docs')).toMatchObject({ kind: 'ok', stale: true });
    await tick();
    expect(index.state('docs')).toEqual({ kind: 'ok', entries: new Map() });
    index.invalidate('docs');
    expect(index.state('docs/sub')).toBeUndefined();
    expect(index.state('')?.kind).toBe('ok');
    expect(index.state('other')?.kind).toBe('ok');
    expect(affects('docs/sub/deep', 'docs/sub')).toBe(true);
    expect(affects('docs2', 'docs')).toBe(false);
  });

  it('読んでいる途中に捨てられたら、その結果は使わない', async () => {
    let release = (_: never[]): void => {};
    const index = new DirIndex({ list: () => new Promise((r) => (release = r)) });
    index.ensure('docs');
    index.invalidate('docs');
    release([]);
    await tick();
    expect(index.state('docs')).toBeUndefined();
  });

  it('refresh reads again behind the shown list, and keeps it when nothing changed or the place does not answer', async () => {
    let files = ['docs/a.txt'];
    let failure: string | null = null;
    const list = vi.fn(async () => {
      if (failure) throw new Error(failure);
      return files.map((p) => file(p));
    });
    const index = new DirIndex({ list, isMissing: (e) => e instanceof Error && e.message === 'not_found' });
    index.refresh('docs');
    expect(list).not.toHaveBeenCalled();
    index.ensure('docs');
    await tick();
    const first = index.state('docs');
    index.refresh('docs');
    expect(index.state('docs')).toBe(first);
    await tick();
    expect(index.state('docs')).toBe(first);
    files = ['docs/a.txt', 'docs/b.txt'];
    index.refresh('docs');
    await tick();
    const second = index.state('docs');
    expect(second?.kind === 'ok' && [...second.entries.keys()]).toEqual(['a.txt', 'b.txt']);
    failure = 'offline';
    index.refresh('docs');
    await tick();
    expect(index.state('docs')).toBe(second);
    failure = 'not_found';
    index.refresh('docs');
    await tick();
    expect(index.state('docs')).toEqual({ kind: 'missing' });
    failure = null;
    index.refresh('docs');
    await tick();
    expect(index.state('docs')?.kind).toBe('ok');
  });

  it('refresh during a read is answered by one more read, after a rest as long as that read took', async () => {
    vi.useFakeTimers();
    try {
      const releases: (() => void)[] = [];
      const index = new DirIndex({ list: () => new Promise((r) => releases.push(() => r([]))) });
      index.ensure('d');
      index.refresh('d');
      index.refresh('d');
      await vi.advanceTimersByTimeAsync(300);
      releases[0]();
      await vi.advanceTimersByTimeAsync(0);
      // 300 ms of reading, then 300 ms of rest
      await vi.advanceTimersByTimeAsync(299);
      expect(releases).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(releases).toHaveLength(2);
      releases[1]();
      await vi.advanceTimersByTimeAsync(0);
      expect(releases).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a followed folder is read again a pause after each read ends, and no longer once let go', async () => {
    vi.useFakeTimers();
    try {
      const releases: (() => void)[] = [];
      const index = new DirIndex({ list: () => new Promise((r) => releases.push(() => r([]))) });
      index.follow(['d']);
      index.ensure('d');
      // the read takes long: nothing else is asked meanwhile
      await vi.advanceTimersByTimeAsync(FOLLOW_MS * 3);
      expect(releases).toHaveLength(1);
      releases[0]();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(FOLLOW_MS * 3 - 1);
      // 15 s of reading are rested as long before the next read
      expect(releases).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(releases).toHaveLength(2);
      releases[1]();
      await vi.advanceTimersByTimeAsync(FOLLOW_MS - 1);
      expect(releases).toHaveLength(2);
      // following the same folder again does not start the pause over
      index.follow(['d']);
      await vi.advanceTimersByTimeAsync(1);
      expect(releases).toHaveLength(3);
      releases[2]();
      await vi.advanceTimersByTimeAsync(0);
      index.follow([]);
      await vi.advanceTimersByTimeAsync(FOLLOW_MS * 3);
      expect(releases).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a followed folder is left alone after a failure which reading again cannot help, until a read succeeds', async () => {
    vi.useFakeTimers();
    try {
      let failure: string | null = null;
      const list = vi.fn(async () => {
        if (failure) throw new Error(failure);
        return [file('d/a.txt', 1)];
      });
      const index = new DirIndex({ list, isFinal: (e) => e instanceof Error && e.message === 'auth' });
      index.ensure('d');
      await vi.advanceTimersByTimeAsync(0);
      index.follow(['d']);
      failure = 'offline';
      await vi.advanceTimersByTimeAsync(FOLLOW_MS * 2);
      expect(list).toHaveBeenCalledTimes(3);
      failure = 'auth';
      await vi.advanceTimersByTimeAsync(FOLLOW_MS * 4);
      expect(list).toHaveBeenCalledTimes(4);
      index.follow(['d']);
      await vi.advanceTimersByTimeAsync(FOLLOW_MS * 4);
      expect(list).toHaveBeenCalledTimes(4);
      // the list read before stays, and coming back to it reads it again
      expect(index.state('d')?.kind).toBe('ok');
      failure = null;
      index.refresh('d');
      await vi.advanceTimersByTimeAsync(FOLLOW_MS);
      expect(list).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('while held, the lists stay as they are; the reads asked for run afterwards', async () => {
    let size = 1;
    const list = vi.fn(async () => [file('d/a.txt', size)]);
    const index = new DirIndex({ list });
    index.ensure('d');
    await tick();
    const before = index.state('d');
    size = 2;
    // a read that began before the hold does not change the list either
    index.refresh('d');
    index.hold(true);
    index.refresh('d');
    await tick();
    expect(index.state('d')).toBe(before);
    expect(list).toHaveBeenCalledTimes(2);
    index.hold(false);
    await vi.waitFor(() => {
      const st = index.state('d');
      expect(st?.kind === 'ok' && st.entries.get('a.txt')?.size).toBe(2);
    });
  });

  it('失敗は、無い（missing）とそれ以外（error）に分ける。clear ですべて捨てる', async () => {
    const index = new DirIndex({
      list: async (d) => {
        throw new Error(d === 'gone' ? 'not_found' : 'boom');
      },
      isMissing: (e) => e instanceof Error && e.message === 'not_found',
    });
    index.ensure('gone');
    index.ensure('bad');
    await tick();
    expect(index.state('gone')).toEqual({ kind: 'missing' });
    expect(index.state('bad')).toMatchObject({ kind: 'error', message: 'boom' });
    index.clear();
    expect(index.state('bad')).toBeUndefined();
  });
});
