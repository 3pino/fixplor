import { beforeEach, describe, expect, it, vi } from 'vitest';

// 仕組みそのもの（API・上限のときの切り替え・進み）の試験は、土台（app-kit-web の githubBackend.test.ts）にある。ここは、このアプリの値のつなぎだけ。
const android = vi.hoisted(() => ({ value: true }));
vi.mock('@3pino/app-kit-web/core/platform', () => ({ isAndroid: () => android.value }));

const core = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => core.invoke(...a),
  Channel: class {
    onmessage: ((p: unknown) => void) | null = null;
  },
}));

import { LATEST_API_URL, tauriUpdateBackend } from './updateBackend';

beforeEach(() => {
  core.invoke.mockReset();
  android.value = true;
});

describe('tauriUpdateBackend（Android）のつなぎ', () => {
  it('Android では kind が android（デスクトップではない）', () => {
    expect(tauriUpdateBackend().kind()).toBe('android');
    android.value = false;
    expect(tauriUpdateBackend().kind()).toBe('desktop');
  });

  it('最新のリリースは、このアプリのリポジトリの API から', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ tag_name: 'v0.2.0', body: 'x', assets: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await tauriUpdateBackend().fetchLatestAndroid()).tag_name).toBe('v0.2.0');
    expect(fetchMock).toHaveBeenCalledWith(LATEST_API_URL, expect.objectContaining({ cache: 'no-store' }));
    expect(LATEST_API_URL).toBe('https://api.github.com/repos/3pino/fixplor/releases/latest');
    vi.unstubAllGlobals();
  });

  it('API の上限のときの APK の名前は fixplor_<版>_android-arm64.apk', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })));
    core.invoke.mockResolvedValue({ tag: 'v0.3.0' });
    const rel = await tauriUpdateBackend().fetchLatestAndroid();
    expect(rel.assets[0]).toEqual({
      name: 'fixplor_0.3.0_android-arm64.apk',
      browser_download_url: 'https://github.com/3pino/fixplor/releases/download/v0.3.0/fixplor_0.3.0_android-arm64.apk',
    });
    vi.unstubAllGlobals();
  });
});
