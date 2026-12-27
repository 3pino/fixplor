// @vitest-environment jsdom
import type { NativeDropEvent } from '@3pino/explorer-kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SPRING_MS, springLoad } from './springLoad';

const own = (type: NativeDropEvent['type'], x: number | null): NativeDropEvent => ({ type, paths: [], position: x === null ? null : { x, y: 0 }, own: true });

describe('ドラッグを止めたタブ・置き場所を開く（Android）', () => {
  const tabs = [document.createElement('button'), document.createElement('button')];
  const clicks = tabs.map((t) => {
    t.setAttribute('data-spring', '');
    const fn = vi.fn();
    t.addEventListener('click', fn);
    return fn;
  });
  let send: (ev: NativeDropEvent) => void = () => {};
  const unlisten = vi.fn();
  let stop: () => void;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    // x = 0・1 はタブの上、他はどこでもない所
    stop = springLoad(
      {
        listenNative: async (handler) => {
          send = handler;
          return unlisten;
        },
      },
      (x) => tabs[x] ?? null,
    );
    await Promise.resolve();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it('同じタブの上で待つと、1 回だけ押す', () => {
    send(own('over', 0));
    expect(tabs[0].hasAttribute('data-spring-over')).toBe(true);
    vi.advanceTimersByTime(SPRING_MS - 1);
    send(own('over', 0));
    expect(clicks[0]).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    send(own('over', 0));
    vi.advanceTimersByTime(SPRING_MS * 2);
    expect(clicks[0]).toHaveBeenCalledTimes(1);
    expect(tabs[0].hasAttribute('data-spring-over')).toBe(false);
  });

  it('待つ前に離れた・落とした・別のタブへ移ったら、押さない', () => {
    for (const end of [own('leave', null), own('over', 9), own('over', 1)]) {
      send(own('over', 0));
      send(end);
      vi.advanceTimersByTime(SPRING_MS);
      send(own('leave', null));
    }
    expect(clicks[0]).not.toHaveBeenCalled();
    expect(clicks[1]).toHaveBeenCalledTimes(1);
    expect(tabs[0].hasAttribute('data-spring-over')).toBe(false);
  });

  it('他のアプリからのドラッグでは、開かない。やめたら、聞くのもやめる', () => {
    send({ type: 'over', paths: [], position: { x: 0, y: 0 } });
    vi.advanceTimersByTime(SPRING_MS);
    expect(clicks[0]).not.toHaveBeenCalled();
    send(own('over', 0));
    stop();
    vi.advanceTimersByTime(SPRING_MS);
    expect(clicks[0]).not.toHaveBeenCalled();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});
