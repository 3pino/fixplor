// @vitest-environment jsdom
import { flushSync, untrack } from 'svelte';
import { describe, expect, it } from 'vitest';
import { startBackNav } from '@3pino/app-kit-web/core';
import { ExplorerNav } from '@3pino/explorer-kit/stores/nav.svelte';
import { HostState } from './host.svelte';

// Android の戻るジェスチャーと、フォルダの履歴のつなぎ（App.svelte と FileExplorer.svelte の $effect の写し）

function fakeHistory() {
  const entries: unknown[] = [null];
  let index = 0;
  const listeners = new Set<() => void>();
  const h = {
    get state() {
      return entries[index];
    },
    pushState(state: unknown) {
      entries.splice(index + 1);
      entries.push(state);
      index++;
    },
    go(n: number) {
      const to = index + n;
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
  let exited = false;
  const w = {
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  };
  return { h, w, exited: () => exited, index: () => index, depth: () => (entries[index] as { d?: number } | null)?.d ?? 0 };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('戻るジェスチャーとフォルダの履歴', () => {
  it('フォルダを順に開いたあと、戻るたびに 1 つ上の履歴へ戻り、履歴が尽きるまでアプリは終わらない', async () => {
    const host = new HostState();
    const nav = new ExplorerNav({ ensure() {}, state: () => undefined } as never);
    const f = fakeHistory();
    const stop = $effect.root(() => {
      // App.svelte: 層の深さを履歴に合わせる
      let backNav: ReturnType<typeof startBackNav> | null = null;
      $effect(() => {
        void host.shell.backDepth(0);
        backNav?.sync();
      });
      // FileExplorer.svelte: 履歴があるあいだ、「戻る」を 1 つ登録する
      $effect(() => {
        if (nav.history.length === 0) return;
        return untrack(() => host.addBack(() => nav.back()));
      });
      backNav = startBackNav({ depth: () => host.shell.backDepth(0), back: () => host.back() }, f.h as never, f.w as never, { depthKey: 'd' });
      return () => backNav?.stop();
    });
    flushSync();
    nav.open('a');
    flushSync();
    nav.open('a/b');
    flushSync();
    nav.open('a/b/c');
    flushSync();
    expect(nav.history).toEqual(['', 'a', 'a/b']);
    expect(host.shell.backDepth(0)).toBe(1);
    expect(f.depth()).toBe(1);

    f.h.go(-1);
    await flush();
    flushSync();
    await flush();
    expect(nav.dir).toBe('a/b');
    expect(f.exited()).toBe(false);

    f.h.go(-1);
    await flush();
    flushSync();
    await flush();
    expect(nav.dir).toBe('a');
    expect(f.exited()).toBe(false);

    f.h.go(-1);
    await flush();
    flushSync();
    await flush();
    expect(nav.dir).toBe('');
    expect(f.exited()).toBe(false);
    stop();
  });
});
