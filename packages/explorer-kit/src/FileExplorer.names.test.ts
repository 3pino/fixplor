// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import FileExplorer from './FileExplorer.svelte';
import { explorerHistory } from './history';
import { dsk, entry, explorer, explorerBuffer, explorerSelection, fileExplorer, h, dirIndex, resetUi, ui } from './test-support/screen.svelte';

// UTF-8 でない名前の画面。普通の名前と同じに出して同じに操作でき、置き場所へは、置き場所が返した文字列だけを渡す

/** As the place sends the bytes of a name that is not UTF-8 (`fs/name.rs`): ASCII stays, the other bytes are marks */
const raw = (bytes: number[], tail = ''): string => bytes.map((b) => String.fromCodePoint(b < 0x80 ? b : 0x10fe00 + b)).join('') + tail;
/** 「テスト.txt」 */
const SJIS = raw([0x83, 0x65, 0x83, 0x58, 0x83, 0x67], '.txt');
const EUC = raw([0xa5, 0xc6, 0xa5, 0xb9, 0xa5, 0xc8], '.txt');
const UTF8 = 'テスト.txt';
/** Two names that read alike and cannot be read */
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
  h.list.mockReset();
  h.list.mockImplementation(async () => h.current ?? []);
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
const nameText = (el: HTMLElement, path: string): string => row(el, path).querySelector('.file-explorer-name')!.textContent!.trim();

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

/** Opens the menu of the item: a right click on a desktop, the 「…」 of the row on a touch screen */
function openMenu(el: HTMLElement, path: string): void {
  if (dsk.desktop) row(el, path).querySelector('.file-explorer-row')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  else row(el, path).querySelector<HTMLButtonElement>('button.explorer-entry-menu-button')!.click();
  flushSync();
}
const menuItems = (el: ParentNode): string[] => [...el.querySelectorAll<HTMLButtonElement>('.menu-item')].map((b) => b.textContent!.trim());

describe('UTF-8 でない名前', () => {
  it('名前は読める形だけを出す。UTF-8 の同じ名前と、見た目は同じ', async () => {
    const el = await render();
    for (const path of [SJIS, EUC, UTF8]) expect(nameText(el, path)).toBe('テスト.txt');
    for (const path of [BAD80, BAD81]) expect(nameText(el, path)).toBe('a\uFFFD.txt');
  });

  for (const [where, desktop] of [['右クリックのメニュー', true], ['行の「…」のメニュー', false]] as const) {
    it(`${where}は、UTF-8 の名前と同じ`, async () => {
      dsk.desktop = desktop;
      h.current = [SJIS, 'a.txt'].map((name) => entry(name));
      const el = await render();
      openMenu(el, 'a.txt');
      const plain = menuItems(el);
      el.querySelector<HTMLElement>('.menu-backdrop')!.click();
      flushSync();
      openMenu(el, SJIS);
      expect(menuItems(el)).toEqual(plain);
      expect(plain.length).toBeGreaterThan(0);
    });
  }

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

  it('名前を変えると、打った名前（UTF-8）になる', async () => {
    h.current = [SJIS, 'a.txt'].map((name) => entry(name));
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

  it('同じに読める別の項目の名前には、変えられない', async () => {
    h.current = [SJIS, 'a.txt'].map((name) => entry(name));
    const el = await render();
    enter(startRename(el, 'a.txt'), 'テスト.txt');
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-rename-error')?.textContent).toBe('同じ名前のファイルかフォルダがあります'));
    expect(h.move).not.toHaveBeenCalled();
  });

  it('この場所で扱えないファイルは、拡大表示で読みに行かず、理由を出す。前後の項目にも入れない', async () => {
    dsk.desktop = true;
    const reason = 'この名前は、この場所では扱えません';
    explorer.api.refusal = (path) => (path.includes('\u{10EFFF}') ? reason : null);
    try {
      h.current = ['a\u{10EFFF}.png', 'b.png'].map((name) => entry(name));
      const el = await render();
      const preview = (path: string): void => {
        row(el, path).querySelector('.file-explorer-row')!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
        flushSync();
      };
      preview('a\u{10EFFF}.png');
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

  it('パス欄に読める形で打つと、そのフォルダを開く', async () => {
    const folder = raw([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]);
    const inner = `${folder}/中`;
    const tree: Record<string, ReturnType<typeof entry>[]> = {
      '': [entry(folder, 'dir')],
      [folder]: [{ ...entry('中', 'dir'), path: inner }],
      [inner]: [],
    };
    h.list.mockImplementation(async (path?: string) => {
      const found = tree[path ?? ''];
      if (!found) throw Object.assign(new Error('見つかりません'), { code: 'not_found' });
      return found;
    });
    const el = await render();
    el.querySelector<HTMLElement>('.file-explorer-path')!.click();
    flushSync();
    const input = el.querySelector<HTMLInputElement>('input[aria-label="パス"]')!;
    input.value = '/テスト/中';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(fileExplorer.dir).toBe(inner));
    expect(ui.toasts).toEqual([]);
  });
});
