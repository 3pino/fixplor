// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import FileExplorer from './FileExplorer.svelte';
import { explorerHistory } from './history';
import { dsk, entry, explorer, explorerBuffer, explorerSelection, fileExplorer, h, dirIndex, resetUi, ui } from './test-support/screen.svelte';

// UTF-8 でない名前の画面。読める形で出し、操作には、置き場所が返した文字列だけを使う

/** As the place sends the bytes of a name that is not UTF-8 (`fs/name.rs`): ASCII stays, the other bytes are marks */
const raw = (bytes: number[], tail = ''): string => bytes.map((b) => String.fromCodePoint(b < 0x80 ? b : 0x10fe00 + b)).join('') + tail;
/** 「テスト.txt」 */
const SJIS = raw([0x83, 0x65, 0x83, 0x58, 0x83, 0x67], '.txt');
const EUC = raw([0xa5, 0xc6, 0xa5, 0xb9, 0xa5, 0xc8], '.txt');
const UTF8 = 'テスト.txt';
/** Two names that read alike */
const BAD80 = raw([0x61, 0x80], '.txt');
const BAD81 = raw([0x61, 0x81], '.txt');

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;

beforeEach(async () => {
  await new Promise((r) => setTimeout(r, 0));
  explorerSelection.clear();
  explorerHistory.clear();
  resetUi();
  fileExplorer.dir = '';
  h.current = [SJIS, EUC, UTF8, BAD80, BAD81].map((name) => entry(name));
});
afterEach(async () => {
  dsk.desktop = false;
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
  h.current = null;
  dirIndex.clear();
  explorerBuffer.clear();
  h.move.mockClear();
  h.trash.mockClear();
});

async function render(): Promise<HTMLElement> {
  target = document.createElement('div');
  document.body.appendChild(target);
  instance = mount(FileExplorer, { target, props: { explorer } });
  flushSync();
  await vi.waitFor(() => expect(target!.querySelector('.file-explorer-item')).not.toBeNull());
  return target;
}

// jsdom's selectors do not match characters outside the BMP: compare the attribute
const row = (el: HTMLElement, path: string): HTMLElement => [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.dataset.path === path)!;
const nameText = (el: HTMLElement, path: string): string => row(el, path).querySelector('.file-explorer-name-text')!.textContent!;
const mark = (el: HTMLElement, path: string): string | null => row(el, path).querySelector('.file-explorer-name-encoding')?.textContent ?? null;

function startRename(el: HTMLElement, path: string): HTMLTextAreaElement {
  row(el, path).querySelector<HTMLElement>('.file-explorer-name-text')!.click();
  flushSync();
  return el.querySelector<HTMLTextAreaElement>('textarea.file-explorer-rename')!;
}
function enter(input: HTMLTextAreaElement, value?: string): void {
  if (value !== undefined) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}

describe('UTF-8 でない名前', () => {
  it('読める形と文字コードを出す。UTF-8 の同じ名前とは、印で見分けられる', async () => {
    const el = await render();
    expect([nameText(el, SJIS), mark(el, SJIS)]).toEqual(['テスト.txt', 'Shift_JIS']);
    expect([nameText(el, EUC), mark(el, EUC)]).toEqual(['テスト.txt', 'EUC-JP']);
    expect([nameText(el, UTF8), mark(el, UTF8)]).toEqual(['テスト.txt', null]);
    expect([nameText(el, BAD80), mark(el, BAD80)]).toEqual(['a\uFFFD.txt', '文字化け']);
    expect([nameText(el, BAD81), mark(el, BAD81)]).toEqual(['a\uFFFD.txt', '文字化け']);
  });

  it('削除は、選んだ 1 件の文字列だけを置き場所へ渡す', async () => {
    const el = await render();
    explorerSelection.start(BAD81);
    flushSync();
    el.querySelector<HTMLButtonElement>('button[aria-label="削除"]')!.click();
    flushSync();
    ui.confirmReq?.resolve(true);
    await vi.waitFor(() => expect(h.trash).toHaveBeenCalled());
    expect(h.trash.mock.calls.map((c) => c[0])).toEqual([BAD81]);
  });

  it('名前の変更の欄は読める形。UTF-8 の名前へ変えられる', async () => {
    const el = await render();
    const input = startRename(el, SJIS);
    expect(input.value).toBe('テスト.txt');
    enter(input, '新しい.txt');
    await vi.waitFor(() => expect(h.move).toHaveBeenCalledWith(SJIS, '新しい.txt'));
  });

  it('名前の変更を元に戻すと、元の文字列の名前に戻る', async () => {
    const el = await render();
    enter(startRename(el, BAD81), '新しい.txt');
    await vi.waitFor(() => expect(explorerHistory.undoLabel).toBe('名前の変更: a\uFFFD.txt'));
    h.move.mockClear();
    await explorerHistory.undo();
    expect(h.move.mock.calls.map((c) => c.slice(0, 2))).toEqual([['新しい.txt', BAD81]]);
  });

  it('欄を変えずに Enter・外へ出ても、何も変えない', async () => {
    // The last one is read with a full-width space at each end, which is not to be trimmed off on its own
    const spaced = raw([0x81, 0x40, 0x83, 0x65, 0x81, 0x40]);
    h.current = [SJIS, EUC, BAD80, spaced, '\u3000a\u3000'].map((name) => entry(name));
    const el = await render();
    for (const path of [SJIS, EUC, BAD80, spaced, '\u3000a\u3000']) {
      startRename(el, path).dispatchEvent(new Event('blur'));
      flushSync();
      enter(startRename(el, path));
      flushSync();
      await new Promise((r) => setTimeout(r, 0));
      expect(el.querySelector('.file-explorer-rename')).toBeNull();
    }
    expect(h.move).not.toHaveBeenCalled();
  });

  const utf8Item = (el: ParentNode): HTMLButtonElement | undefined => [...el.querySelectorAll<HTMLButtonElement>('.menu-item')].find((b) => b.textContent!.includes('UTF-8 の名前に変更'));
  const newName = (item: HTMLElement): string => item.querySelector('.menu-item-reason')!.textContent!;

  /** Opens the menu of the item: a right click on a desktop, the 「…」 of the row on a touch screen */
  function openMenu(el: HTMLElement, path: string): void {
    if (dsk.desktop) row(el, path).querySelector('.file-explorer-row')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    else row(el, path).querySelector<HTMLButtonElement>('button.explorer-entry-menu-button')!.click();
    flushSync();
  }

  for (const [where, desktop] of [['右クリックのメニュー', true], ['行の「…」のメニュー', false]] as const) {
    it(`${where}から UTF-8 の名前に変える。変える前に名前が出て、元に戻せる`, async () => {
      dsk.desktop = desktop;
      h.current = [SJIS, BAD80, 'a.txt'].map((name) => entry(name));
      const el = await render();
      openMenu(el, SJIS);
      const item = utf8Item(el)!;
      expect(newName(item)).toBe('テスト.txt');
      expect(h.move).not.toHaveBeenCalled();
      item.click();
      await vi.waitFor(() => expect(explorerHistory.undoLabel).toBe('名前の変更: テスト.txt'));
      expect(h.move.mock.calls.map((c) => c.slice(0, 2))).toEqual([[SJIS, 'テスト.txt']]);
      h.move.mockClear();
      await explorerHistory.undo();
      expect(h.move.mock.calls.map((c) => c.slice(0, 2))).toEqual([['テスト.txt', SJIS]]);
    });

    it(`${where}には、UTF-8 の名前と文字化けの名前には出さない`, async () => {
      dsk.desktop = desktop;
      h.current = [SJIS, BAD80, 'a.txt'].map((name) => entry(name));
      const el = await render();
      for (const path of [BAD80, 'a.txt']) {
        openMenu(el, path);
        expect(el.querySelector('.menu-item')).not.toBeNull();
        expect(utf8Item(el)).toBeUndefined();
        el.querySelector<HTMLElement>('.menu-backdrop')!.click();
        flushSync();
      }
    });
  }

  it('この場所で扱えないファイルは、拡大表示で読みに行かず、理由を出す。前後の項目にも入れない', async () => {
    dsk.desktop = true;
    const reason = 'この名前は、この場所では扱えません';
    explorer.api.refusal = (path) => (path.includes('\uFFFD') ? reason : null);
    try {
      h.current = ['a\uFFFD.png', 'b.png'].map((name) => entry(name));
      const el = await render();
      const preview = (path: string): void => {
        row(el, path).querySelector('.file-explorer-row')!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
        flushSync();
      };
      preview('a\uFFFD.png');
      expect(ui.lightbox).toBeNull();
      expect(JSON.stringify(ui.toasts)).toContain(reason);
      preview('b.png');
      expect(ui.lightboxGallery!().map((i) => i.alt)).toEqual(['b.png']);
    } finally {
      delete explorer.api.refusal;
    }
  });

  it('圧縮の名前の欄は、内部の文字を出さない。読めない名前は入れない', async () => {
    dsk.desktop = true;
    const compress = vi.fn();
    explorer.api.compress = compress;
    try {
      h.current = [SJIS, BAD80].map((name) => entry(name));
      const el = await render();
      for (const [path, shown] of [[SJIS, 'テスト'], [BAD80, 'archive']]) {
        openMenu(el, path);
        [...el.querySelectorAll<HTMLButtonElement>('.menu-item')].find((b) => b.textContent!.includes('圧縮…'))!.click();
        flushSync();
        expect(document.querySelector<HTMLInputElement>('input[aria-label="書庫の名前"]')!.value).toBe(shown);
        [...document.querySelectorAll<HTMLButtonElement>('.modal button')].find((b) => b.textContent!.includes('キャンセル'))!.click();
        flushSync();
      }
      expect(compress).not.toHaveBeenCalled();
    } finally {
      delete explorer.api.compress;
    }
  });

  it('UTF-8 の名前に変えられなければ、理由を出す', async () => {
    dsk.desktop = true;
    h.move.mockRejectedValueOnce(new Error('同じ名前があります'));
    const el = await render();
    openMenu(el, SJIS);
    utf8Item(el)!.click();
    await vi.waitFor(() => expect(ui.toasts.length).toBeGreaterThan(0));
    expect(JSON.stringify(ui.toasts)).toContain('名前を変更できませんでした: 同じ名前があります');
    expect(explorerHistory.undoLabel).toBeNull();
  });
});
