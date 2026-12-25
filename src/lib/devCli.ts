import { hasWindowControls } from './windowControls';

/**
 * 開発者 CLI（`3pino-works dev fixplor …`）の画面側を始める。デスクトップのメインのウィンドウだけ。
 * 「新しいウィンドウで開く」のウィンドウ（win-…）は対象にしない（本体の tauri-plugin-dev が main だけを扱う）。
 * モバイルの表示は無いので、`dev mobile` は「対応していない」を返す。
 */
export async function startDevCli(): Promise<() => void> {
  if (!hasWindowControls()) return () => {};
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  if (getCurrentWindow().label !== 'main') return () => {};
  const { startDevCliBridge } = await import('@3pino/app-kit-web/dev');
  return startDevCliBridge();
}
