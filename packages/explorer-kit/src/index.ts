// @3pino/explorer-kit: ファイルエクスプローラーの共有の部品。
// 画面（FileExplorer.svelte など）は、パスを指定して読み込む: import FileExplorer from '@3pino/explorer-kit/FileExplorer.svelte'

export * from './types';
export * from './path';
export * from './names';
export * from './format';
export * from './listing';
export * from './kinds';
export * from './ops';
export * from './hotkeys';
export * from './transfer';
export * from './trashFolder';
export * from './dirs';
export * from './selection';
export * from './explorer';
export * from './crossPlace';
export { DirIndex, affects, type DirIndexOptions } from './stores/dirIndex.svelte';
export { ExplorerNav } from './stores/nav.svelte';
export { ExplorerBuffer } from './stores/buffer.svelte';
export { ExplorerSelection } from './stores/selection.svelte';
export { ExplorerView } from './stores/view.svelte';
export { ExplorerSearch, matchesName, type SearchMode } from './stores/search.svelte';
export { ExplorerTasks, explorerTasks, type ExplorerTask, type TaskHandle, type TaskStatus } from './stores/tasks.svelte';
export { extractAudioCoverBytes, loadAudioCover } from './audioCover';
export { cachedAlphaTone, classifyAlphaPixels, probeAlphaUrlTone, probeImgTone, type CheckerTone } from './alphaBg';
export * from './menuLayout';
export { dropHint, dropName } from './stores/dropHint.svelte';
export {
  DragAnimator,
  MAX_DRAG_FLYERS,
  computeCardLayout,
  computeCardOffset,
  measureElementDragMetrics,
  measureTextZoomFactor,
  prefersReducedMotion,
  readDragDesignTokens,
  selectVisibleFlyerSources,
  visibleViewportWidth,
  type DragAnimMode,
  type DragCardImage,
  type DragCardLayout,
  type DragCardMetrics,
  type DragDesignTokens,
  type DragGrabOptions,
  type DragImageHandle,
} from './dragAnim';
export {
  attachTouchDragCard,
  computeDragCardBitmapGeometry,
  computeTouchCardGeometry,
  renderDragCardImage,
  type DragCardImagePayload,
  type RenderDragCardOptions,
} from './dragCardImage';
