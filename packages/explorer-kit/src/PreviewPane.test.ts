// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import PreviewPane from './PreviewPane.svelte';
import type { Entry } from './types';
import { setExplorerDragItems, EXPLORER_DRAG_TYPE } from './ops';
import { downloadFile, entry, explorer, fileExplorer, h, resetUi } from './test-support/screen.svelte';

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;

afterEach(async () => {
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
  h.linkTarget.mockReset();
  h.linkTarget.mockImplementation(async () => null);
  h.current = null;
  explorer.dropDragged = null;
  explorer.revealRequest = null;
  setExplorerDragItems(null);
  fileExplorer.open('');
  resetUi();
});

async function show(e: Entry, active = true): Promise<HTMLElement> {
  target = document.createElement('div');
  document.body.append(target);
  instance = mount(PreviewPane, { target, props: { explorer, entry: e, active } });
  flushSync();
  await new Promise((r) => setTimeout(r, 0));
  flushSync();
  return target;
}

describe('プレビュー: この場所で扱えない項目', () => {
  const reason = 'この名前は、この場所では扱えません';
  afterEach(() => {
    delete explorer.api.refusal;
  });

  it('中身の代わりに理由を出す', async () => {
    explorer.api.refusal = (path) => (path.includes('\uFFFD') ? reason : null);
    for (const e of [entry('a\uFFFD.png'), entry('a\uFFFD.txt'), entry('d\uFFFD', 'dir')]) {
      const el = await show(e);
      expect(el.querySelector('.preview-body')!.textContent!.trim()).toBe(reason);
      expect(el.querySelector('img')).toBeNull();
      await unmount(instance!);
      instance = undefined;
      el.remove();
    }
  });
});

describe('プレビュー: 動画', () => {
  const release = vi.fn();
  afterEach(() => {
    delete explorer.host.playableVideo;
    delete explorer.host.download.label;
    delete explorer.urls.remote;
    release.mockClear();
    downloadFile.mockClear();
    vi.restoreAllMocks();
  });
  const stubMedia = () => {
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  };

  it('本体の再生の URL を使い、プレビューを外したら返す', async () => {
    stubMedia();
    explorer.host.playableVideo = async (src) => ({ url: `${src}#played`, release });
    const el = await show(entry('a.mp4'));
    const video = el.querySelector('video')!;
    await vi.waitFor(() => expect(video.getAttribute('src')).toBe('fake://place/a.mp4#played'));
    await unmount(instance!);
    instance = undefined;
    expect(release).toHaveBeenCalledOnce();
    expect(video.getAttribute('src')).toBeNull();
  });

  it.each([
    [undefined, 'ダウンロード'],
    ['既定のアプリで開く', '既定のアプリで開く'],
  ])('再生できないときは、開くボタンでそのファイルを開く（名前は本体の指定 %s）', async (label, shown) => {
    stubMedia();
    explorer.host.download.label = label;
    const el = await show(entry('a.wmv.mp4'));
    el.querySelector('video')!.dispatchEvent(new Event('error'));
    flushSync();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('再生できません');
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === shown)!.click();
    expect(downloadFile).toHaveBeenCalledWith({ url: 'fake://place/a.wmv.mp4', name: 'a.wmv.mp4' });
  });

  it('拡大表示の間（active が偽）は、読み込まない', async () => {
    stubMedia();
    const el = await show(entry('a.mp4'), false);
    expect(el.querySelector('video')!.getAttribute('src')).toBeNull();
  });

  it('ネットワークの場所の動画は、押すまで読み込まない。押すと読み込んで再生する', async () => {
    stubMedia();
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
    const playable = vi.fn(async (src: string) => ({ url: `${src}#played` }));
    explorer.host.playableVideo = playable;
    explorer.urls.remote = true;
    const el = await show(entry('a.mp4'));
    expect(el.querySelector('video')).toBeNull();
    expect(playable).not.toHaveBeenCalled();
    el.querySelector<HTMLButtonElement>('button[aria-label="再生"]')!.click();
    flushSync();
    const video = el.querySelector('video')!;
    await vi.waitFor(() => expect(video.getAttribute('src')).toBe('fake://place/a.mp4#played'));
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(play).toHaveBeenCalledOnce();
    expect(video.muted).toBe(true);
  });

  it('does not start a selected video by itself; it is muted when played', async () => {
    stubMedia();
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
    const el = await show(entry('a.mp4'));
    const video = el.querySelector('video')!;
    expect(video.getAttribute('src')).toBe('fake://place/a.mp4');
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.muted).toBe(true);
    expect(play).not.toHaveBeenCalled();
  });
});

describe('プレビュー: フォルダへのショートカット', () => {
  it('開いた先のパスと、そのフォルダの中身を見せる。名前に .lnk は出さない', async () => {
    h.current = [entry('child.txt')];
    h.linkTarget.mockImplementation(async () => 'work/proj');
    const el = await show({ ...entry('proj.lnk'), iconKind: 'dir', shortcut: true });
    await vi.waitFor(() => expect(el.querySelector('.preview-path')?.textContent).toBe('/work/proj'));
    expect(el.querySelector('.preview-title')?.textContent).toBe('proj');
    expect(el.querySelector('.preview-meta')?.textContent).toBe('フォルダ');
    await vi.waitFor(() => expect(el.querySelector('.mini-name')?.textContent).toBe('child.txt'));
    expect(h.linkTarget).toHaveBeenCalledWith('proj.lnk');
  });

  it('リンク先が解けないときは、パスを出さない', async () => {
    const el = await show({ ...entry('gone.lnk'), iconKind: 'dir', shortcut: true });
    expect(el.querySelector('.preview-path')).toBeNull();
    expect(el.querySelector('.mini-list')).toBeNull();
  });
});

describe('プレビュー: フォルダの中身', () => {
  const dragEvent = (type: string, ctrlKey = false): DragEvent => {
    const ev = new Event(type, { bubbles: true, cancelable: true }) as DragEvent & { dataTransfer: unknown };
    Object.defineProperty(ev, 'ctrlKey', { value: ctrlKey });
    Object.defineProperty(ev, 'dataTransfer', { value: { types: [EXPLORER_DRAG_TYPE], dropEffect: 'none' } });
    return ev;
  };
  const rowOf = (el: HTMLElement, name: string): HTMLElement => [...el.querySelectorAll<HTMLElement>('.mini-item')].find((li) => li.textContent?.trim() === name)!;

  it('項目を押すと、一覧がそのフォルダを開いて、その項目を選ぶ', async () => {
    h.current = [entry('docs/in.txt')];
    const el = await show(entry('docs', 'dir'));
    await vi.waitFor(() => expect(el.querySelector('.mini-name')?.textContent).toBe('in.txt'));
    el.querySelector<HTMLButtonElement>('.mini-row')!.click();
    expect(fileExplorer.dir).toBe('docs');
    expect(explorer.revealRequest).toBe('docs/in.txt');
  });

  it('一覧から運んだ項目を、フォルダの行へ落とすとその中へ、行の無いところへ落とすとこのフォルダへ移す。Ctrl ならコピー', async () => {
    h.current = [entry('box/sub', 'dir'), entry('box/in.txt')];
    const el = await show(entry('box', 'dir'));
    await vi.waitFor(() => expect(el.querySelectorAll('.mini-item').length).toBe(2));
    const dropped = vi.fn(async () => {});
    explorer.dropDragged = dropped;
    setExplorerDragItems([{ path: 'a.txt', kind: 'file' }]);
    const sub = rowOf(el, 'sub');
    sub.dispatchEvent(dragEvent('dragover'));
    sub.dispatchEvent(dragEvent('drop'));
    expect(dropped).toHaveBeenLastCalledWith('box/sub', 'move');
    const list = el.querySelector('.mini-list')!;
    list.dispatchEvent(dragEvent('dragover', true));
    list.dispatchEvent(dragEvent('drop', true));
    expect(dropped).toHaveBeenLastCalledWith('box', 'copy');
    // 運んでいるフォルダそのもの（とその中）へは落とせない
    setExplorerDragItems([{ path: 'box', kind: 'dir' }]);
    list.dispatchEvent(dragEvent('drop'));
    sub.dispatchEvent(dragEvent('drop'));
    expect(dropped).toHaveBeenCalledTimes(2);
  });
});
