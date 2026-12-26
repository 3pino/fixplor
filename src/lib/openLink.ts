import { osName } from '@3pino/app-kit-web/core/platform';

/**
 * Opens a page in the browser. On Linux through our own command, which leaves out the environment variables that
 * Fixplor set for its own WebView (src-tauri/src/other_apps.rs); elsewhere through the opener plugin
 */
export async function openLink(url: string): Promise<void> {
  if (osName() === 'linux') {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('open_link', { url });
    return;
  }
  const { openUrl } = await import('@tauri-apps/plugin-opener');
  await openUrl(url);
}
