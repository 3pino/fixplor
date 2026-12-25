import { hasWindowControls } from './windowControls';

/**
 * Starts the web side of the developer CLI (`3pino-works dev fixplor …`), in the desktop main window only.
 * Windows opened with "open in new window" (`win-…`) are left out (tauri-plugin-dev serves `main` only).
 * There is no mobile layout, so `dev mobile` answers that it is not supported.
 */
export async function startDevCli(): Promise<() => void> {
  if (!hasWindowControls()) return () => {};
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  if (getCurrentWindow().label !== 'main') return () => {};
  // Android builds leave the chunk out: the build replaces TAURI_ENV_PLATFORM with the target OS
  if (import.meta.env.TAURI_ENV_PLATFORM !== 'android') {
    const { startDevCliBridge } = await import('@3pino/app-kit-web/dev');
    return startDevCliBridge();
  }
  return () => {};
}
