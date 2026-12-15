// @vitest-environment jsdom
import { flushSync, untrack } from 'svelte';
import { describe, expect, it } from 'vitest';
import { startBackNav } from '@3pino/app-kit-web/core';
import { ExplorerNav } from '@3pino/explorer-kit';
import { HostState } from './host.svelte';

// Android の戻るジェスチャーと、フォルダの履歴のつなぎ（App.svelte と FileExplorer.svelte の $effect の写し）。
// WebView（Chromium）の「履歴の操作への対策」も写す: ユーザーの操作（タップ）の外で pushState すると、
// その手前の履歴は「戻る」で飛ばされる（実機で、戻るを 2 回すると、まだ戻れるのにアプリが終わった原因）

function fakeHistory() {
  const entries: unknown[] = [null];
  const skippable: boolean[] = [false];
  let index = 0;
  /** ユーザーの操作（タップ）の中か */
  let activation = false;
  const listeners = new Set<() => void>();
  let exited = false;
  const h = {
    get state() {
      return entries[index];
    },
    pushState(state: unknown) {
      if (!activation) skippable[index] = true;
      entries.splice(index + 1);
      skippable.splice(index + 1);
      entries.push(state);
      skippable.push(false);
      index++;
    },
    go(n: number) {
      let to = index + n;
      // 「戻る」は、飛ばされる履歴を越えて戻る
      while (n < 0 && to >= 0 && skippable[to]) to--;
      if (to < 0 || to >= entries.length) {
        exited = true;
        return;
      }
      queueMicrotask(() => {
        index = to;
        for (const l of listeners) l();
      });
    },
  };
  const w = {
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  };
  return {
    h,
    w,
    exited: () => exited,
    depth: () => (entries[index] as { d?: number } | null)?.d ?? 0,
    /** ユーザーの操作として run を行う */
    tap(run: () => void) {
      activation = true;
      try {
        run();
        flushSync();
      } finally {
        activation = false;
      }
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const host = new HostState();
  const nav = new ExplorerNav({ ensure() {}, state: () => undefined } as never);
  const f = fakeHistory();
  const stop = $effect.root(() => {
    let backNav: ReturnType<typeof startBackNav> | null = null;
    // App.svelte: 層の深さを履歴に合わせる
    $effect(() => {
      void host.shell.backDepth(0);
      backNav?.sync();
    });
    // FileExplorer.svelte: 履歴の件数ぶん、「戻る」を登録する
    $effect(() => {
      const count = nav.history.length;
      if (count === 0) return;
      return untrack(() => {
        const offs = Array.from({ length: count }, () => host.addBack(() => nav.back()));
        return () => offs.forEach((off) => off());
      });
    });
    backNav = startBackNav({ depth: () => host.shell.backDepth(0), back: () => host.back() }, f.h as never, f.w as never, { depthKey: 'd' });
    return () => backNav?.stop();
  });
  flushSync();
  /** Android の戻る */
  const back = async () => {
    f.h.go(-1);
    await flush();
    flushSync();
    await flush();
  };
  return { host, nav, f, stop, back };
}

describe('戻るジェスチャーとフォルダの履歴', () => {
  it('フォルダを順に開いたあと、戻るたびに 1 つ上の履歴へ戻り、履歴が尽きるまでアプリは終わらない', async () => {
    const { host, nav, f, stop, back } = setup();
    for (const p of ['a', 'a/b', 'a/b/c']) f.tap(() => nav.open(p));
    expect(nav.history).toEqual(['', 'a', 'a/b']);
    // 履歴の件数ぶんの層があり、WebView の履歴も同じ深さ
    expect(host.shell.backDepth(0)).toBe(3);
    expect(f.depth()).toBe(3);

    await back();
    expect(nav.dir).toBe('a/b');
    expect(f.exited()).toBe(false);
    await back();
    expect(nav.dir).toBe('a');
    expect(f.exited()).toBe(false);
    await back();
    expect(nav.dir).toBe('');
    expect(f.exited()).toBe(false);
    expect(f.depth()).toBe(0);

    // 履歴が尽きてはじめて、アプリが終わる
    await back();
    expect(f.exited()).toBe(true);
    stop();
  });

  it('戻ったあとに、タップなしで履歴を積み直さない（積むと、次の戻るで飛ばされて、アプリが終わる）', async () => {
    const { nav, f, stop, back } = setup();
    f.tap(() => nav.open('a'));
    f.tap(() => nav.open('a/b'));
    await back();
    await back();
    expect(nav.dir).toBe('');
    expect(f.exited()).toBe(false);
    stop();
  });
});
