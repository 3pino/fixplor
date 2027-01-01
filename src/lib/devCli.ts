import { hasWindowControls } from './windowControls';

/** The web side of the developer CLI (`3pino-works dev fixplor …`). Only in the `main` window: tauri-plugin-dev serves no other */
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
