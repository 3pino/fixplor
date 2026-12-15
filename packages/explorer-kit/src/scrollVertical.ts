// 一覧を上下にだけスクロールして、項目を見せる。
// scrollIntoView は、横にもスクロールする。一覧より幅のある行（詳細の最低幅 540px）を見せようとすると、一覧が横にずれて、
// 名前の列の左側が切れたままになる。上下にしか動かさない。

export type ScrollBlock = 'nearest' | 'center';

/** 何 px 下へ動かせば項目が見えるか（負は上）。view は一覧の見える範囲、el は項目（どちらも画面の座標） */
export function verticalDelta(el: { top: number; bottom: number }, view: { top: number; bottom: number }, block: ScrollBlock): number {
  if (block === 'center') return (el.top + el.bottom) / 2 - (view.top + view.bottom) / 2;
  if (el.top < view.top) return el.top - view.top;
  // 項目が見える範囲より高いときは、上端をそろえる
  if (el.bottom > view.bottom) return Math.min(el.bottom - view.bottom, el.top - view.top);
  return 0;
}

/** host（スクロールする箱）を上下にだけ動かして、el を見せる。横（scrollLeft）は動かさない */
export function scrollVertically(host: HTMLElement | undefined, el: HTMLElement, block: ScrollBlock = 'nearest'): void {
  if (!host) return;
  const h = host.getBoundingClientRect();
  const top = h.top + host.clientTop;
  const delta = verticalDelta(el.getBoundingClientRect(), { top, bottom: top + host.clientHeight }, block);
  if (delta !== 0) host.scrollTop += delta;
}
