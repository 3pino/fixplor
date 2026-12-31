import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import * as platform from '@3pino/app-kit-web/core/platform';
import { explorerTasks, type Entry } from '@3pino/explorer-kit';
import { HostState, createHost, failureText } from './host.svelte';
import { openHref } from './fs/local';
import { createSources } from './fs/sources';
import { FsError } from './fs/types';
import { toFsError } from './fs/call';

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

  it('名前のせいで断ったときは、Rust から届いた理由を出す', () => {
    for (const message of ['この名前は、この場所では扱えません', 'この名前のファイルは圧縮できません']) {
      const e = toFsError({ code: 'bad_name', message });
      expect([e.code, e.message, failureText(e)]).toEqual(['bad_name', message, message]);
    }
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

  it('hands network files and folders over with one drag, showing the download while it runs', async () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('windows');
    try {
      let finish!: (end: { done: boolean }) => void;
      let report!: (done: number, total: number) => void;
      const dragRemote = vi.fn((_items: unknown, opts?: { onProgress?: (done: number, total: number) => void }) => {
        report = opts!.onProgress!;
        return new Promise<{ done: boolean }>((resolve) => { finish = resolve; });
      });
      const state = new HostState();
      const host = createHost(state, { open: vi.fn(), sources: createSources(), dragRemote });
      expect(host.dragOutFilesOnly).toBeUndefined();
      // The pointer is already up: nothing starts
      expect(host.dragOut?.([entry], () => false)).toBe(false);
      expect(dragRemote).not.toHaveBeenCalled();
      const folder: Entry = { name: 'scans', path: 'docs/scans', kind: 'dir', size: 0, modified: 1, mime: null };
      const running = host.dragOut?.([entry, folder], () => true, { dragId: 'pc-1' });
      expect(dragRemote).toHaveBeenCalledWith(
        [{ path: 'docs/paper.pdf', dir: false, size: 500, modified: 1 }, { path: 'docs/scans', dir: true, size: null, modified: 1 }],
        expect.objectContaining({ dragId: 'pc-1' }),
      );
      explorerTasks.clearFinished();
      report(0, 0);
      report(250, 1000);
      expect(explorerTasks.list[0]).toMatchObject({ label: '2 件を準備中', done: 250, total: 1000, status: 'running' });
      finish({ done: true });
      expect(await running).toBe(true);
      expect(explorerTasks.list[0]).toMatchObject({ done: 1000, status: 'done' });
      // Nothing asks for a second drag
      expect(state.shell.toasts).toEqual([]);
      // The same files again are fetched again
      void host.dragOut?.([entry, folder], () => true);
      expect(dragRemote).toHaveBeenCalledTimes(2);
    } finally {
      explorerTasks.clearFinished();
      os.mockRestore();
    }
  });

  it('takes the task away when the drag ended without another app, and offers to cancel a running one', async () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('windows');
    try {
      let finish!: (end: { done: boolean }) => void;
      let opts!: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void };
      const dragRemote = vi.fn((_items: unknown, given?: typeof opts) => {
        opts = given!;
        return new Promise<{ done: boolean }>((resolve) => { finish = resolve; });
      });
      const host = createHost(new HostState(), { open: vi.fn(), sources: createSources(), dragRemote });
      explorerTasks.clearFinished();
      const running = host.dragOut?.([entry], () => true);
      opts.onProgress?.(0, 0);
      expect(explorerTasks.list).toHaveLength(1);
      explorerTasks.list[0].cancel?.();
      expect(opts.signal?.aborted).toBe(true);
      finish({ done: false });
      expect(await running).toBe(true);
      expect(explorerTasks.list).toHaveLength(0);
    } finally {
      explorerTasks.clearFinished();
      os.mockRestore();
    }
  });

  it('does not hold back a move inside the app while another file is still downloading, and reports a failed download', async () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('windows');
    try {
      const dragRemote = vi.fn()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockRejectedValueOnce(new FsError('offline', 'x'));
      const state = new HostState();
      const host = createHost(state, { open: vi.fn(), sources: createSources(), dragRemote });
      void host.dragOut?.([entry], () => true);
      expect(await host.dragOut?.([{ ...entry, path: 'docs/other.pdf' }], () => true)).toBe(false);
      expect(dragRemote).toHaveBeenCalledTimes(2);
      expect(state.shell.toasts.at(-1)?.text).toContain('ファイルを渡せませんでした');
    } finally {
      os.mockRestore();
    }
  });
});

describe('Android file drag', () => {
  const entry: Entry = { name: 'paper.pdf', path: 'docs/paper.pdf', kind: 'file', size: 500, modified: 1, mime: null };

  it('drags local files and folders on Android and forwards absolute paths and dragId to fs_drag_out', () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('android');
    const call = vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
    try {
      const host = createHost(new HostState(), {
        open: vi.fn(),
        sources: createSources(),
        osPath: (path) => `/storage/emulated/0/${path}`,
      });
      // Folders are dragged too (moved or copied inside the app); Android hands only the files to other apps.
      expect(host.dragOutFilesOnly).toBeUndefined();
      expect(host.clipboard.files).toBeUndefined();
      host.dragOut?.([entry, { ...entry, name: 'docs', path: 'docs', kind: 'dir' }], () => true, { dragId: 'own-42' });
      expect(call).toHaveBeenCalledWith('fs_drag_out', { paths: ['/storage/emulated/0/docs/paper.pdf', '/storage/emulated/0/docs'], dragId: 'own-42' }, undefined);
    } finally {
      os.mockRestore();
      call.mockReset();
    }
  });

  it('starts deferred drag immediately on Android network places and downloads only on dnd-open-request', async () => {
    const os = vi.spyOn(platform, 'osName').mockReturnValue('android');
    const core = await import('@tauri-apps/api/core');
    let emitOpen!: (payload: { token: string; key: string }) => void;
    let emitCancel!: (payload: { token: string; reason?: string }) => void;
    const listenerMock = vi.mocked(core.addPluginListener).mockImplementation(async (_plugin, event, cb) => {
      if (event === 'dnd-open-request') emitOpen = cb as typeof emitOpen;
      if (event === 'dnd-open-cancel') emitCancel = cb as typeof emitCancel;
      return { unregister: vi.fn(async () => {}) } as never;
    });
    const call = vi.mocked(invoke).mockReset().mockImplementation(async (cmd) => {
      if (cmd === 'fs_drag_out_deferred') return ['tok-1'];
      if (cmd === 'plugin:fixplor-storage|provide_dnd_file') return { ok: true };
      return undefined;
    });
    try {
      const downloadFile = vi.fn(async (_path: string, opts?: { forDrag?: boolean; signal?: AbortSignal }) => {
        expect(opts?.forDrag).toBe(true);
        return '/cache/dnd-out/paper.pdf';
      });
      const state = new HostState();
      const host = createHost(state, {
        open: vi.fn(),
        sources: createSources(),
        downloadFile,
      });
      expect(host.dragOut).toBeDefined();

      // A folder starts a drag as well, marked so that nothing of it is offered to another app.
      host.dragOut?.([{ ...entry, name: 'photos', path: 'photos', kind: 'dir' }], () => true, { dragId: 'net-dir' });
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith('fs_drag_out_deferred', expect.objectContaining({ items: [expect.objectContaining({ name: 'photos', dir: true })] }), undefined));
      call.mockClear();

      // F1: If begin() returns false (finger already lifted), never invoke fs_drag_out_deferred.
      host.dragOut?.([entry], () => false, { dragId: 'net-skip' });
      expect(call).not.toHaveBeenCalled();
      expect(downloadFile).not.toHaveBeenCalled();

      host.dragOut?.([entry], () => true, { dragId: 'net-1' });
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith('fs_drag_out_deferred', expect.objectContaining({ dragId: 'net-1' }), undefined));
      // No download has started yet (e.g. dropping inside Fixplor downloads zero bytes).
      expect(downloadFile).not.toHaveBeenCalled();

      const deferredArgs = call.mock.calls.find((c) => c[0] === 'fs_drag_out_deferred')?.[1] as { items: { key: string }[] };
      await vi.waitFor(() => {
        expect(emitOpen).toBeDefined();
        expect(emitCancel).toBeDefined();
      });
      emitOpen({ token: 'tok-1', key: deferredArgs.items[0].key });
      await vi.waitFor(() =>
        expect(call).toHaveBeenCalledWith('plugin:fixplor-storage|provide_dnd_file', {
          token: 'tok-1',
          path: '/cache/dnd-out/paper.pdf',
        }),
      );
      expect(downloadFile).toHaveBeenCalledTimes(1);

      // A name that is not UTF-8 is given like any other (the temporary copy is named as it reads)
      const name = `a${String.fromCodePoint(0x10fe80)}.pdf`;
      host.dragOut?.([{ ...entry, name, path: `docs/${name}` }], () => true, { dragId: 'net-raw' });
      await vi.waitFor(() => expect(call.mock.calls.filter((c) => c[0] === 'fs_drag_out_deferred')).toHaveLength(2));
      const rawArgs = call.mock.calls.filter((c) => c[0] === 'fs_drag_out_deferred')[1][1] as { items: { key: string }[] };
      emitOpen({ token: 'tok-raw', key: rawArgs.items[0].key });
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith('plugin:fixplor-storage|provide_dnd_file', { token: 'tok-raw', path: '/cache/dnd-out/paper.pdf' }));
      expect(downloadFile).toHaveBeenLastCalledWith(`docs/${name}`, expect.anything());

      // N1: ok: false from provide_dnd_file reports failure instead of done.
      call.mockImplementation(async (cmd) => {
        if (cmd === 'plugin:fixplor-storage|provide_dnd_file') return { ok: false };
        return undefined;
      });
      emitOpen({ token: 'tok-fail', key: deferredArgs.items[0].key });
      await vi.waitFor(() => expect(state.shell.toasts.some((t) => t.kind === 'error')).toBe(true));

      // N1: dnd-open-cancel with timeout aborts the running download.
      let seenSignal: AbortSignal | undefined;
      downloadFile.mockImplementationOnce(async (_path, opts?: { forDrag?: boolean; signal?: AbortSignal }) => {
        seenSignal = opts?.signal;
        return new Promise<string>(() => {});
      });
      emitOpen({ token: 'tok-slow', key: deferredArgs.items[0].key });
      await vi.waitFor(() => expect(seenSignal).toBeDefined());
      emitCancel({ token: 'tok-slow', reason: 'timeout' });
      expect(seenSignal?.aborted).toBe(true);
    } finally {
      os.mockRestore();
      listenerMock.mockReset();
      call.mockReset();
    }
  });
});

describe('拡大表示（写真・PDF）', () => {
  it('見られる種類は image・pdf・video。それ以外は null（既定のアプリで開く）', () => {
    const host = createHost(new HostState(), { open: vi.fn(), sources: createSources() });
    expect(host.viewerKind('a.png')).toBe('image');
    expect(host.viewerKind('a.PDF')).toBe('pdf');
    // 動画は、タッチの押しでも画像と同じく拡大表示に開く
    expect(host.viewerKind('a.MOV')).toBe('video');
    expect(host.viewerKind('noext', 'video/mp4')).toBe('video');
    expect(host.viewerKind('a.mp3')).toBeNull();
    expect(host.viewerKind('a.txt')).toBeNull();
    expect(host.viewerKind('noext', 'application/pdf')).toBe('pdf');
  });

  it('タッチで押したときも、プレビューと同じ表で開く（JSON・文字・音声を含む）', () => {
    const host = createHost(new HostState(), { open: vi.fn(), sources: createSources() });
    expect(host.previewOnTap).toBe(true);
    expect(['a.json', 'a.md', 'a.mp3', 'a.png', 'a.pdf', 'a.mp4', 'a.docx'].map((n) => host.previewKind!(n))).toEqual(['text', 'text', 'audio', 'image', 'pdf', 'video', null]);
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

describe('Android dragOut 失敗時の通知抑制', () => {
  it('指が先に離れた後に fs_drag_out / fs_drag_out_deferred が失敗したらトーストを出さない', async () => {
    const osSpy = vi.spyOn(platform, 'osName').mockReturnValue('android');
    const mockInvoke = vi.mocked(invoke);
    mockInvoke.mockReset();
    const sample: Entry = {
      name: 'a.txt',
      path: 'a.txt',
      kind: 'file',
      size: 10,
      modified: 1,
      mime: 'text/plain',
    };
    try {
      // Local fs_drag_out fails after finger lifted (begin becomes false).
      let rejectLocal!: (err: unknown) => void;
      mockInvoke.mockImplementationOnce(() => new Promise((_res, rej) => { rejectLocal = rej; }));
      const s1 = new HostState();
      const host1 = createHost(s1, { open: vi.fn(), sources: createSources(), osPath: (p) => `/storage/${p}` });
      let down = true;
      const p1 = host1.dragOut!([sample], () => down, { dragId: 'd1' });
      down = false;
      rejectLocal(new Error('startDragAndDrop returned false'));
      expect(await p1).toBe(false);
      expect(s1.shell.toasts).toEqual([]);

      // Still down when failing -> toast IS shown.
      mockInvoke.mockRejectedValueOnce(new Error('boom'));
      const p2 = host1.dragOut!([sample], () => true, { dragId: 'd2' });
      expect(await p2).toBe(false);
      expect(s1.shell.toasts).toHaveLength(1);

      // Deferred network fs_drag_out_deferred fails after finger lifted -> no toast.
      let rejectDeferred!: (err: unknown) => void;
      mockInvoke.mockImplementationOnce(() => new Promise((_res, rej) => { rejectDeferred = rej; }));
      const s2 = new HostState();
      const host2 = createHost(s2, { open: vi.fn(), sources: createSources(), downloadFile: vi.fn() });
      let down2 = true;
      const p3 = host2.dragOut!([sample], () => down2, { dragId: 'd3' });
      down2 = false;
      rejectDeferred(new Error('startDragAndDrop returned false'));
      expect(await p3).toBe(false);
      expect(s2.shell.toasts).toEqual([]);
    } finally {
      osSpy.mockRestore();
    }
  });
});
