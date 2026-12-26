// Tells each element whether it is near the screen. One IntersectionObserver per scrolling list, shared by its tiles:
// a folder of thousands of images costs less than with one observer per tile

type Changed = (near: boolean) => void;

const observers = new Map<Element | null, { io: IntersectionObserver; watched: Map<Element, Changed> }>();

/** Calls `changed` as `el` comes near the screen and leaves it, until the returned function is called */
export function watchNearScreen(el: Element, changed: Changed): () => void {
  const root = el.closest('.file-explorer-body');
  let shared = observers.get(root);
  if (!shared) {
    const watched = new Map<Element, Changed>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) watched.get(e.target)?.(e.isIntersecting);
      },
      { root, rootMargin: '200px' },
    );
    shared = { io, watched };
    observers.set(root, shared);
  }
  const { io, watched } = shared;
  watched.set(el, changed);
  io.observe(el);
  return () => {
    watched.delete(el);
    io.unobserve(el);
    if (watched.size > 0) return;
    io.disconnect();
    observers.delete(root);
  };
}
