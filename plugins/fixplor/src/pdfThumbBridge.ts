import type { Cleanup } from './sdk';

/** PDF サムネイルの描き手（本体の ui.renderPdfThumb）。プラグインの読み込み時に差し込まれるまでは null */
export const bridge: { render: ((el: HTMLElement, opts: { url: string; key: string }) => Cleanup) | null } = { render: null };
