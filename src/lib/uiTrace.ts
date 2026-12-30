import { isTauri } from '@3pino/app-kit-web/core/platform';
import { diagBackend, installDiagCapture } from '@3pino/app-kit-web/diag';
import type { ShadowMetricName } from './androidDrop';

export type UiEvent = 'startup' | 'settings-close' | 'settings-closed' | 'settings-frame' | 'drag-os' | 'drag-page' | `drag-${ShadowMetricName}`;

let pending = Promise.resolve();

// 起きた順で記録する。書けるのは、決まった名前と数値のみ（他は src-tauri/src/diagnostics.rs が捨てる）
export function uiTrace(event: UiEvent, detail = 0): void {
  if (!isTauri()) return;
  pending = pending.then(() => diagBackend.writeBatch([{ level: 'info', scope: 'ui', message: `${event} ${detail}` }])).catch(() => {});
}

export function startUiTrace(): void {
  if (!isTauri()) return;
  // 画面のエラーは、起きたことと行番号のみを送る（allowlist は、例外の本文と console を取らない）。前面・背面などは送らない
  installDiagCapture({ mode: 'allowlist', captureLifecycle: false });
  uiTrace('startup');
}
