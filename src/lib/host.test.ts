import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import * as platform from '@3pino/app-kit-web/core/platform';
import type { Entry } from '@3pino/explorer-kit';
import { HostState, createHost, failureText } from './host.svelte';
import { openHref } from './fs/local';
import { createSources } from './fs/sources';
import { FsError } from './fs/types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
  addPluginListener: vi.fn(async () => ({ unregister: vi.fn(async () => {}) })),
  convertFileSrc: (p: string) => p,
}));

describe('本体の機能（通知・確認・戻る）', () => {
  it('戻るは、あとから積んだものを外してから呼ぶ。外したものは呼ばない', () => {
    const s = new HostState();
    const ran: string[] = [];
    s.addBack(() => ran.push('a'));
    const off = s.addBack(() => ran.push('b'));
    s.addBack(() => ran.push('c'));
    off();
    expect(s.back()).toBe(true);
    expect(s.back()).toBe(true);
    expect([s.back(), s.canBack]).toEqual([false, false]);
    expect(ran).toEqual(['c', 'a']);
  });

  it('確認は、答えるまで待つ。次の確認が来たら、前のものは取り消しになる', async () => {
    const s = new HostState();
    const first = s.confirm({ title: '1', okLabel: 'OK' });
    const second = s.confirm({ title: '2', okLabel: 'OK' });
    expect(await first).toBe(false);
    expect(s.shell.confirmReq?.title).toBe('2');
    s.shell.confirmReq!.resolve(true);
    expect(await second).toBe(true);
    expect(s.shell.confirmReq).toBeNull();
  });

  it('通知は、消すと無くなる', () => {
    vi.useFakeTimers();
    const s = new HostState();
    const id = s.toast('a', 'error');
    s.toast('b');
    s.dismiss(id);
    expect(s.shell.toasts.map((t) => t.text)).toEqual(['b']);
    vi.advanceTimersByTime(6000);
    expect(s.shell.toasts).toEqual([]);
    vi.useRealTimers();
  });
});

describe('ファイルを開く（OS の既定のアプリ）', () => {
  it('項目の URL からパスを取り出して開く。開けなければ知らせる', async () => {
    const s = new HostState();
    const open = vi.fn(async (path: string) => {
      if (path === 'bad') throw new FsError('denied', 'x');
    });
    const host = createHost(s, { open, sources: createSources() });
    await host.download.file({ url: openHref('home/a.txt'), name: 'a.txt' });
    expect(open).toHaveBeenCalledWith('home/a.txt');
    await host.download.file({ url: openHref('bad'), name: 'bad' });
    expect(s.shell.toasts.at(-1)).toMatchObject({ kind: 'error', text: '「bad」を開けませんでした: 権限がありません' });
    // ほかの URL（部品の外から来たもの）は開かない
    await host.download.file({ url: 'https://example.com/', name: 'x' });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('失敗の文は、種類（code）から決める', () => {
    expect(failureText(new FsError('exists', 'raw os text'))).toBe('同じ名前があります');
    expect(failureText(new Error('boom'))).toBe('boom');
  });
});

describe('Windows file drag', () => {
  const entry: Entry = { name: 'paper.pdf', path: 'docs/paper.pdf', kind: 'file', size: 500, modified: 1, mime: null };

  it('passes the absolute local paths to Windows before returning from the gesture', () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('windows');
    const call = vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
    try {
      const host = createHost(new HostState(), { open: vi.fn(), sources: createSources(), osPath: (path) => `C:\\${path.replaceAll('/', '\\')}` });
      host.dragOut?.([entry], () => true);
      expect(call).toHaveBeenCalledWith('fs_drag_out', { paths: ['C:\\docs\\paper.pdf'] }, undefined);
    } finally {
      os.mockRestore();
      call.mockReset();
    }
  });

  it('prepares a network file once and waits for a fresh gesture if the first one ended', async () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('windows');
    const call = vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
    try {
      let finish!: (path: string) => void;
      const pending = new Promise<string>((resolve) => { finish = resolve; });
      const downloadFile = vi.fn(() => pending);
      const state = new HostState();
      const host = createHost(state, { open: vi.fn(), sources: createSources(), downloadFile });
      const begin = vi.fn(() => false);
      expect(host.dragOutFilesOnly).toBe(true);
      host.dragOut?.([entry], begin);
      expect(downloadFile).toHaveBeenCalledWith('docs/paper.pdf', expect.objectContaining({ forDrag: false }));
      expect(begin).not.toHaveBeenCalled();
      expect(call).not.toHaveBeenCalled();
      finish('C:\\Temp\\paper.pdf');
      await vi.waitFor(() => expect(begin).toHaveBeenCalledTimes(1));
      expect(call).not.toHaveBeenCalled();
      host.dragOut?.([entry], () => true);
      expect(call).toHaveBeenCalledWith('fs_drag_out', { paths: ['C:\\Temp\\paper.pdf'] }, undefined);
      expect(downloadFile).toHaveBeenCalledTimes(1);
    } finally {
      os.mockRestore();
      call.mockReset();
    }
  });
});

describe('Android file drag', () => {
  const entry: Entry = { name: 'paper.pdf', path: 'docs/paper.pdf', kind: 'file', size: 500, modified: 1, mime: null };

  it('enables files-only drag-out for local paths on Android and forwards absolute paths and dragId to fs_drag_out', () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('android');
    const call = vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
    try {
      const host = createHost(new HostState(), {
        open: vi.fn(),
        sources: createSources(),
        osPath: (path) => `/storage/emulated/0/${path}`,
      });
      expect(host.dragOutFilesOnly).toBe(true);
      expect(host.clipboard.files).toBeUndefined();
      host.dragOut?.([entry], () => true, { dragId: 'own-42' });
      expect(call).toHaveBeenCalledWith('fs_drag_out', { paths: ['/storage/emulated/0/docs/paper.pdf'], dragId: 'own-42' }, undefined);
    } finally {
      os.mockRestore();
      call.mockReset();
    }
  });

  it('enables drag-out for network places on Android using dndCache download with progress and cancellation', async () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('android');
    const call = vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
    try {
      const downloadFile = vi.fn(async (_path: string, opts?: { forDrag?: boolean }) => {
        expect(opts?.forDrag).toBe(true);
        return '/cache/dnd-out/paper.pdf';
      });
      const host = createHost(new HostState(), {
        open: vi.fn(),
        sources: createSources(),
        downloadFile,
      });
      expect(host.dragOut).toBeDefined();
      expect(host.dragOutFilesOnly).toBe(true);
      host.dragOut?.([entry], undefined, { dragId: 'net-1' });
      await vi.waitFor(() =>
        expect(call).toHaveBeenCalledWith('fs_drag_out', { paths: ['/cache/dnd-out/paper.pdf'], dragId: 'net-1' }, undefined),
      );
      expect(downloadFile).toHaveBeenCalledTimes(1);
    } finally {
      os.mockRestore();
      call.mockReset();
    }
  });
});

describe('拡大表示（写真・PDF）', () => {
  it('見られる種類は image・pdf だけ。それ以外は null（既定のアプリで開く）', () => {
    const host = createHost(new HostState(), { open: vi.fn(), sources: createSources() });
    expect(host.viewerKind('a.png')).toBe('image');
    expect(host.viewerKind('a.PDF')).toBe('pdf');
    expect(host.viewerKind('a.txt')).toBeNull();
    expect(host.viewerKind('noext', 'application/pdf')).toBe('pdf');
  });

  it('開くと本体の状態に載る。「保存」の URL は、元のパスの open の URL になる（表示の URL が分かるものだけ）。前後の一覧も同じ', () => {
    const s = new HostState();
    const sources = createSources();
    sources.note('asset://a', 'home/a.png');
    sources.note('asset://b', 'home/b.png');
    const host = createHost(s, { open: vi.fn(), sources });
    host.openViewer({ src: 'asset://a', alt: 'a.png', downloadUrl: 'asset://a', kind: 'image' }, () => [
      { src: 'asset://a', alt: 'a.png', downloadUrl: 'asset://a' },
      { src: 'asset://b', alt: 'b.png', downloadUrl: 'asset://b' },
      { src: 'asset://zzz', alt: 'z', downloadUrl: 'asset://zzz' },
    ]);
    expect(s.shell.lightbox).toMatchObject({ src: 'asset://a', downloadUrl: openHref('home/a.png'), kind: 'image' });
    expect(s.shell.lightboxGallery!().map((i) => i.downloadUrl)).toEqual([openHref('home/a.png'), openHref('home/b.png'), 'asset://zzz']);
  });

  it('「戻る」は、拡大表示を先に閉じる', () => {
    const s = new HostState();
    const host = createHost(s, { open: vi.fn(), sources: createSources() });
    host.openViewer({ src: 'a', alt: 'a', downloadUrl: 'a' }, () => []);
    expect([s.canBack, s.back(), s.shell.lightbox, s.canBack]).toEqual([true, true, null, false]);
  });
});
