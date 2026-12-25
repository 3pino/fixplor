import { isTauri } from '@3pino/app-kit-web/core/platform';
import { invoke } from '@tauri-apps/api/core';
import type { ShadowMetricName } from './androidDrop';

export type UiEvent = 'startup' | 'script-error' | 'unhandled-rejection' | 'settings-close' | 'settings-closed' | 'settings-frame' | `drag-${ShadowMetricName}`;

let pending = Promise.resolve();

// 起きた順で記録する。ファイル名や例外の本文は送らない。
export function uiTrace(event: UiEvent, detail = 0): void {
  if (!isTauri()) return;
  pending = pending.then(() => invoke<void>('ui_trace', { event, detail })).catch(() => {});
}

export function startUiTrace(): void {
  if (!isTauri()) return;
  window.addEventListener('error', (ev) => uiTrace('script-error', ev.lineno));
  window.addEventListener('unhandledrejection', () => uiTrace('unhandled-rejection'));
  uiTrace('startup');
}

export async function readDiagnostics(): Promise<string> {
  await pending;
  return invoke<string>('diagnostics_report');
}

export async function exportDiagnostics(): Promise<void> {
  await pending;
  await invoke('diagnostics_export');
}
