import type { ExplorerHost } from '@3pino/explorer-kit';

/** How long a drag stays over a tab or place before it opens */
export const SPRING_MS = 700;

/**
 * Android: the web view gets no HTML drag events during the app's own drag. Holding items over a tab or place
 * (`[data-spring]`) presses it, so that they can be dropped in its list. Returns the function that stops this.
 */
export function springLoad(
  osDrop: Pick<ExplorerHost['osDrop'], 'listenNative'>,
  at: (x: number, y: number) => Element | null = (x, y) => document.elementFromPoint(x, y),
): () => void {
  let over: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let unlisten: (() => void) | undefined;

  const hold = (el: HTMLElement | null): void => {
    // Staying on the same one must not restart the wait, nor press it twice
    if (el === over) return;
    clearTimeout(timer);
    over?.removeAttribute('data-spring-over');
    over = el;
    if (!el) return;
    el.setAttribute('data-spring-over', '');
    timer = setTimeout(() => {
      el.removeAttribute('data-spring-over');
      el.click();
    }, SPRING_MS);
  };

  void osDrop
    .listenNative((ev) => {
      const pos = ev.own && (ev.type === 'enter' || ev.type === 'over') ? ev.position : null;
      hold(pos ? (at(pos.x, pos.y)?.closest<HTMLElement>('[data-spring]') ?? null) : null);
    })
    .then((u) => {
      if (stopped) u();
      else unlisten = u;
    })
    .catch(() => {});

  return () => {
    stopped = true;
    hold(null);
    unlisten?.();
  };
}
