import type { Cleanup } from './sdk';

/** プラグインの読み込み時に差し込まれるまでは null */
export const bridge: { render: ((el: HTMLElement, opts: { url: string; key: string }) => Cleanup) | null } = { render: null };
