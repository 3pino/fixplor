import { isAndroid } from '@3pino/app-kit-web/core/platform';
import { invoke } from '@tauri-apps/api/core';

// Tauri の API は、使うときに読み込む（ブラウザ・試験では、動かさない）。

export function hasWindowControls(): boolean {
  return !isAndroid() && typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function current() {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow();
}

export const minimizeWindow = async (): Promise<void> => (await current()).minimize();
export const toggleMaximizeWindow = async (): Promise<void> => (await current()).toggleMaximize();
export const isWindowMaximized = async (): Promise<boolean> => (await current()).isMaximized();

export async function onWindowResized(run: () => void): Promise<() => void> {
  return (await current()).onResized(run);
}

/** デスクトップはこのウィンドウを閉じる（トレイが使えるときはアプリが残る）。Android はアプリを終える */
export async function quitWindow(): Promise<void> {
  if (isAndroid()) {
    await invoke('exit_app');
    return;
  }
  await (await current()).close();
}

export async function exitApp(): Promise<void> {
  await invoke('exit_app');
}

/** リリースのビルドでも開く */
export async function openDevtools(): Promise<void> {
  await invoke('open_devtools');
}

let windowSeq = 0;

export async function openTabInNewWindow(tab: { place: string; dir: string; select?: string }, at?: { x: number; y: number }): Promise<void> {
  const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
  const query = new URLSearchParams({ place: tab.place, dir: tab.dir });
  if (tab.select !== undefined) query.set('select', tab.select);
  new WebviewWindow(`win-${Date.now().toString(36)}-${++windowSeq}`, {
    url: `index.html?${query}`,
    title: 'Fixplor',
    width: 1100,
    height: 720,
    minWidth: 360,
    minHeight: 480,
    decorations: false,
    dragDropEnabled: false,
    ...(at ? { x: Math.max(0, Math.round(at.x - 120)), y: Math.max(0, Math.round(at.y - 16)) } : {}),
  });
}

export async function onLaunchFolders(run: () => void): Promise<() => void> {
  const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
  return getCurrentWebviewWindow().listen('fixplor-launch-folders', run);
}

export function detachedStart(search: string, home = ''): { place: string; dir: string; select?: string } | null {
  const q = new URLSearchParams(search);
  if (q.get('launch') === 'new') return { place: 'local', dir: home };
  const place = q.get('place');
  const select = q.get('select');
  return place ? { place, dir: q.get('dir') ?? '', ...(select ? { select } : {}) } : null;
}
