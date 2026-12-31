// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { ExplorerTasks } from './stores/tasks.svelte';
import { extractAudioCoverBytes } from './audioCover';
import { basicPreviewKind, isAlphaImageName } from './kinds';
import PreviewPane from './PreviewPane.svelte';
import type { Entry } from './types';
import { entry, explorer, resetUi } from './test-support/screen.svelte';

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;

afterEach(async () => {
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
  delete explorer.api.appIcon;
  delete explorer.host.appIcons;
  resetUi();
});

async function showPreview(e: Entry): Promise<HTMLElement> {
  target = document.createElement('div');
  document.body.append(target);
  instance = mount(PreviewPane, { target, props: { explorer, entry: e } });
  flushSync();
  await new Promise((r) => setTimeout(r, 0));
  flushSync();
  return target;
}

describe('ExplorerTasks', () => {
  it('進行中・完了・失敗を順に記録し、完了項目を掃除できる', () => {
    const tasks = new ExplorerTasks();
    const t1 = tasks.start('圧縮', 2);
    expect(tasks.runningCount).toBe(1);
    expect(tasks.list[0].status).toBe('running');
    t1.progress(1, 2, 'Archive.zip');
    expect(tasks.list[0].done).toBe(1);
    expect(tasks.list[0].total).toBe(2);
    expect(tasks.list[0].detail).toBe('Archive.zip');

    t1.done('完了しました');
    expect(tasks.runningCount).toBe(0);
    expect(tasks.list[0].status).toBe('done');
    expect(tasks.list[0].done).toBe(2);

    const t2 = tasks.start('移動', 1);
    t2.fail('権限がありません');
    expect(tasks.runningCount).toBe(0);
    expect(tasks.list).toHaveLength(2);
    expect(tasks.list[0].status).toBe('error');

    tasks.clearFinished();
    expect(tasks.list).toHaveLength(0);
  });
});

describe('kinds: プレビュー判定', () => {
  it('txt / mp3 / mp4 / png / jpg を正しく判別する', () => {
    expect(basicPreviewKind('readme.txt', null)).toBe('text');
    expect(basicPreviewKind('song.mp3', null)).toBe('audio');
    expect(basicPreviewKind('clip.mp4', null)).toBe('video');
    expect(basicPreviewKind('pic.png', 'image/png')).toBe('image');
    expect(isAlphaImageName('pic.png', 'image/png')).toBe(true);
    expect(isAlphaImageName('photo.jpg', 'image/jpeg')).toBe(false);
  });
});

describe('audioCover: 埋め込みカバー画像', () => {
  it('ID3v2 APIC フレームから PNG を取り出す', () => {
    const pngPayload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const mime = new TextEncoder().encode('image/png\0');
    const desc = new Uint8Array([0]);
    const frameBody = new Uint8Array([0, ...mime, 3, ...desc, ...pngPayload]);
    const tagSize = 10 + frameBody.length;
    const buf = new Uint8Array(10 + tagSize);
    // ID3v2.3 header
    buf.set([0x49, 0x44, 0x33, 3, 0, 0], 0);
    buf[6] = (tagSize >> 21) & 0x7f;
    buf[7] = (tagSize >> 14) & 0x7f;
    buf[8] = (tagSize >> 7) & 0x7f;
    buf[9] = tagSize & 0x7f;
    // APIC frame
    buf.set([0x41, 0x50, 0x49, 0x43], 10);
    buf[14] = (frameBody.length >>> 24) & 0xff;
    buf[15] = (frameBody.length >>> 16) & 0xff;
    buf[16] = (frameBody.length >>> 8) & 0xff;
    buf[17] = frameBody.length & 0xff;
    buf.set(frameBody, 20);

    const cover = extractAudioCoverBytes(buf);
    expect(cover).not.toBeNull();
    expect(cover!.mime).toBe('image/png');
    expect(Array.from(cover!.data)).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('MP4 covr アトムから JPEG を取り出す', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    // ftyp(8) + moov(8 + udta(8 + meta(12 + ilst(8 + covr(8 + data(16 + jpeg))))))
    const dataBoxLen = 16 + jpeg.length;
    const covrLen = 8 + dataBoxLen;
    const ilstLen = 8 + covrLen;
    const metaLen = 12 + ilstLen;
    const udtaLen = 8 + metaLen;
    const moovLen = 8 + udtaLen;
    const buf = new Uint8Array(8 + moovLen);
    const dv = new DataView(buf.buffer);
    const writeAtom = (off: number, size: number, type: string) => {
      dv.setUint32(off, size);
      for (let i = 0; i < 4; i++) buf[off + 4 + i] = type.charCodeAt(i);
    };
    writeAtom(0, 8, 'ftyp');
    writeAtom(8, moovLen, 'moov');
    writeAtom(16, udtaLen, 'udta');
    writeAtom(24, metaLen, 'meta');
    writeAtom(36, ilstLen, 'ilst');
    writeAtom(44, covrLen, 'covr');
    writeAtom(52, dataBoxLen, 'data');
    dv.setUint32(60, 13); // type = JPEG
    buf.set(jpeg, 68);

    const cover = extractAudioCoverBytes(buf);
    expect(cover).not.toBeNull();
    expect(cover!.mime).toBe('image/jpeg');
    expect(Array.from(cover!.data)).toEqual([0xff, 0xd8, 0xff, 0xe0]);
  });
});

describe('PreviewPane: 拡張プレビュー', () => {
  it('PNG 画像には透過チェッカーボードのクラスが付く', async () => {
    const el = await showPreview({ ...entry('icon.png'), mime: 'image/png', size: 120 });
    expect(el.querySelector('img.preview-alpha')).not.toBeNull();
  });

  it('音声・動画はそれぞれプレイヤーを出す', async () => {
    const audioEl = await showPreview({ ...entry('track.mp3'), mime: 'audio/mpeg', size: 1024 });
    expect(audioEl.querySelector('audio.preview-audio')).not.toBeNull();
    await unmount(instance!);
    instance = undefined;
    target?.remove();

    const videoEl = await showPreview({ ...entry('movie.mp4'), mime: 'video/mp4', size: 2048 });
    expect(videoEl.querySelector('.preview-video video')).not.toBeNull();
  });

  it('アプリのファイルは、本体が許せば、ファイルごとのアイコンを表示する', async () => {
    const iconUrl = 'data:image/png;base64,AAAA';
    const appIcon = vi.fn(async () => iconUrl);
    explorer.api.appIcon = appIcon;
    explorer.host.appIcons = () => true;
    const el = await showPreview({ ...entry('app.exe'), size: 4096 });
    await vi.waitFor(() => {
      const img = el.querySelector<HTMLImageElement>('.preview-info img.entry-app-icon');
      expect(img?.src).toBe(iconUrl);
    });
    expect(appIcon).toHaveBeenCalledWith('app.exe');
  });

  it('アプリのアイコンを表示しない設定では、読まない', async () => {
    const appIcon = vi.fn(async () => 'data:image/png;base64,AAAA');
    explorer.api.appIcon = appIcon;
    explorer.host.appIcons = () => false;
    const el = await showPreview({ ...entry('other.apk'), size: 4096 });
    expect(el.querySelector('.preview-info img')).toBeNull();
    expect(el.querySelector('.preview-info svg')).not.toBeNull();
    expect(appIcon).not.toHaveBeenCalled();
  });
});
