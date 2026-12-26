// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { applyVideoSound, keepVideoSound } from '@3pino/viewer-kit-web/viewers/videoSound';
import { shareVideoSound } from './videoSound';

const listeners = new Map<string, (ev: { payload: unknown }) => void>();

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: async (event: string, run: (ev: { payload: unknown }) => void) => void listeners.set(event, run) }),
}));

/** What a player that loads now would sound like */
function next(): { muted: boolean; volume: number } {
  const video = document.createElement('video');
  applyVideoSound(video);
  return { muted: video.muted, volume: video.volume };
}

describe('the sound of videos', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it('takes over what the app kept, follows other windows, and keeps what is changed here', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'video_sound' ? { muted: false, volume: 0.5 } : undefined));
    await shareVideoSound();
    expect(next()).toEqual({ muted: false, volume: 0.5 });

    listeners.get('fixplor-video-sound')!({ payload: { muted: true, volume: 0.25 } });
    expect(next()).toEqual({ muted: true, volume: 0.25 });
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'video_sound_set')).toEqual([]);

    // A change made in a player of this window
    const video = document.createElement('video');
    video.src = 'asset://localhost/a.mp4';
    applyVideoSound(video);
    video.muted = false;
    keepVideoSound(video);
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('video_sound_set', { sound: { muted: false, volume: 0.25 } });
  });
});
