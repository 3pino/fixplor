/**
 * The longer edge, in device pixels, to ask for the grid's thumbnails: the smallest of the usual sizes that covers a tile
 * (about 96 px across where columns are fixed for a mouse, up to about 180 px where they stretch for touch)
 */
export function gridThumbSide(): 128 | 256 | 512 {
  const tile = typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches ? 96 : 180;
  const wanted = tile * (globalThis.devicePixelRatio || 1);
  return wanted <= 128 ? 128 : wanted <= 256 ? 256 : 512;
}
