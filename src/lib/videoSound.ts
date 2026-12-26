import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { setVideoSound, watchVideoSound, type VideoSound } from '@3pino/viewer-kit-web/viewers/videoSound';

/**
 * The sound of videos is kept by the app process (src-tauri/src/video_sound.rs), not only by this screen: a window closed to
 * the tray is created anew, and the other windows have to follow what was set in one of them.
 */
export async function shareVideoSound(): Promise<void> {
  watchVideoSound((sound) => void invoke('video_sound_set', { sound }).catch(() => {}));
  await getCurrentWebviewWindow().listen<VideoSound>('fixplor-video-sound', (ev) => setVideoSound(ev.payload));
  const kept = await invoke<VideoSound | null>('video_sound');
  if (kept) setVideoSound(kept);
}
