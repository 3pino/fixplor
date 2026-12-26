import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import * as platform from '@3pino/app-kit-web/core/platform';
import { playableVideo } from './media';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => p }));

describe('動画の再生に使う URL', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it('Linux のネットワークの場所は、中継の URL にして、使い終わったら閉じる', async () => {
    vi.spyOn(platform, 'osName').mockReturnValue('linux');
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'media_open' ? 'http://127.0.0.1:1/token' : undefined));
    const playable = await playableVideo('fixdav://localhost/x?v=1');
    expect(playable.url).toBe('http://127.0.0.1:1/token');
    playable.release!();
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ['media_open', { url: 'fixdav://localhost/x?v=1' }],
      ['media_close', { url: 'http://127.0.0.1:1/token' }],
    ]);
  });

  it('このデバイスのファイルと、ほかの OS は、そのまま再生する', async () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('linux');
    expect(await playableVideo('asset://localhost/a.mp4')).toEqual({ url: 'asset://localhost/a.mp4' });
    for (const name of ['windows', 'android']) {
      os.mockReturnValue(name);
      expect(await playableVideo('http://fixdav.localhost/x')).toEqual({ url: 'http://fixdav.localhost/x' });
    }
    expect(invoke).not.toHaveBeenCalled();
  });
});
