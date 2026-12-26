// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import VideoThumb from './VideoThumb.svelte';

vi.mock('./videoThumb', () => ({ videoThumb: async () => 'blob:frame' }));

let instance: ReturnType<typeof mount> | undefined;

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
});

describe('VideoThumb', () => {
  it('shows the frame alone, with nothing drawn over it', async () => {
    // Every tile is on screen
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private changed: (entries: { isIntersecting: boolean }[]) => void) {}
        observe() {
          this.changed([{ isIntersecting: true }]);
        }
        disconnect() {}
      },
    );
    const target = document.createElement('div');
    const fallback = createRawSnippet(() => ({ render: () => '<svg></svg>' }));
    instance = mount(VideoThumb, { target, props: { url: 'asset://a.mp4', key: 'a', size: 1, fallback } });
    flushSync();
    await vi.waitFor(() => expect(target.querySelector('img')?.getAttribute('src')).toBe('blob:frame'));
    expect([...target.querySelector('.video-thumb')!.children].map((c) => c.tagName)).toEqual(['IMG']);
  });
});
