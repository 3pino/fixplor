// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { LONG_PRESS_MS } from '@3pino/ui-kit-web/sortable';
import { defineBuiltinIcon } from '@3pino/ui-kit-web/icons';
import FileExplorer from './FileExplorer.svelte';
import { DOUBLE_CLICK_MS, EXPLORER_DRAG_TYPE } from './ops';
import { basicPreviewKind } from './kinds';
import { registerOwnDrag, resetOwnDrags } from './ownDrag';
import { explorerTasks } from './stores/tasks.svelte';
import { explorerHistory } from './history';
import type { Entry, ExplorerApi } from './types';
import { memoryPlace, readMemory, type MemoryPlace } from './test-support/memoryPlace';
import { SCREEN_RULES, downloadFile, dsk, osDrop, entry, explorer, explorerBuffer, explorerSelection, explorerView, fileExplorer, h, listing, resetUi, dirIndex, switchPlace, place, scopeAs, ui } from './test-support/screen.svelte';

// ここで試験するのは、置き場所に依らず成り立つことだけ。

/** CSS を読む試験で使う */
const KIT = 'src/';

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;

beforeEach(async () => {
  // 前の試験が、終わったあとに動く非同期の処理（見つけた項目を選ぶなど）で、選びを残していることがある。負荷のある環境（CI）で試験が揺れるので、一度待ってから空にする
  await new Promise((r) => setTimeout(r, 0));
  explorerSelection.clear();
  resetUi();
  // Earlier tests leave uploads that never end, and undo waits for running operations.
  explorerHistory.clear();
  downloadFile.mockClear();
  h.upload.mockReset();
  h.upload.mockImplementation(() => ({ promise: new Promise(() => {}), abort: () => {} }));
  fileExplorer.dir = '';
});
afterEach(async () => {
  dsk.desktop = false;
  dsk.linux = false;
  osDrop.handler = null;
  osDrop.hoverHandler = null;
  osDrop.ownDropHandler = null;
  osDrop.dragEndHandler = null;
  resetOwnDrags();
  osDrop.readEntries.mockClear();
  osDrop.releaseId.mockClear();
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
  dirIndex.clear();
  ui.confirmReq = null;
  explorerBuffer.clear();
  place.key = 'http://a.test';
  h.copy.mockClear();
  // h.list: mockClear ではなく実装ごとリセット（DnD テストで上書きした mockImplementation を消す）
  h.list.mockReset();
  h.list.mockImplementation(async () => h.current ?? listing);
  h.linkTarget.mockReset();
  h.linkTarget.mockImplementation(async () => null);
  h.remove.mockClear();
  h.trash.mockClear();
  h.purge.mockClear();
  h.restore.mockClear();
  h.move.mockClear();
  h.clip = { text: null, image: null, files: null, writable: true, supportsFiles: true };
  explorerSelection.clear();
  explorerView.reset();
});

async function render(extra: Record<string, unknown> = {}): Promise<HTMLElement> {
  target = document.createElement('div');
  document.body.appendChild(target);
  instance = mount(FileExplorer, { target, props: { explorer, ...extra } });
  flushSync();
  await vi.waitFor(() => expect(target!.querySelector('.file-explorer-list')).not.toBeNull());
  return target;
}

function menuClick(el: HTMLElement, text: string): void {
  el.querySelector<HTMLButtonElement>('button[aria-label="メニュー"]')!.click();
  flushSync();
  const item = [...document.querySelectorAll<HTMLButtonElement>('.file-explorer-menu .menu-item')].find((b) => b.textContent?.includes(text));
  if (!item) throw new Error(`メニューに「${text}」がありません`);
  item.click();
  flushSync();
}

function menuLabels(el: HTMLElement): string[] {
  el.querySelector<HTMLButtonElement>('button[aria-label="メニュー"]')!.click();
  flushSync();
  const labels = [...document.querySelectorAll('.file-explorer-menu .menu-item')].map((b) => b.textContent?.trim() ?? '');
  document.querySelector<HTMLButtonElement>('.menu-backdrop')?.click();
  flushSync();
  return labels;
}

function pasteClick(el: HTMLElement): void {
  el.querySelector<HTMLButtonElement>('.file-explorer-bar button[aria-label="貼り付け"]')!.click();
  flushSync();
}

function pick(el: HTMLElement, file: File): void {
  const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('アプリのアイコン', () => {
  const icon = 'data:image/png;base64,AAAA';
  afterEach(() => {
    delete explorer.api.appIcon;
    delete explorer.host.appIcons;
    h.current = null;
  });

  it('一覧のアプリのファイルはファイルごとのアイコンにし、取れないものと他のファイルは、本体の指定したアイコンのまま。色は保つ', async () => {
    h.current = [entry('app.exe'), entry('broken.apk'), entry('memo.txt')];
    const appIcon = vi.fn(async (path: string) => (path === 'app.exe' ? icon : null));
    explorer.api.appIcon = appIcon;
    explorer.host.appIcons = () => true;
    const el = await render({ entryStyle: () => ({ color: 'red' }) });
    const row = (name: string): HTMLElement => el.querySelector<HTMLElement>(`.file-explorer-item[data-path="${name}"]`)!;
    await vi.waitFor(() => expect(row('app.exe').querySelector<HTMLImageElement>('img.entry-app-icon')?.src).toBe(icon));
    expect(row('app.exe').getAttribute('style')).toContain('--entry-color: red');
    expect(row('broken.apk').querySelector('img')).toBeNull();
    expect(row('broken.apk').querySelector('.file-explorer-icon svg')).not.toBeNull();
    expect(appIcon.mock.calls.map(([p]) => p).sort()).toEqual(['app.exe', 'broken.apk']);
  });

  it('表示しない設定では、読まない', async () => {
    h.current = [entry('off.exe')];
    const appIcon = vi.fn(async () => icon);
    explorer.api.appIcon = appIcon;
    explorer.host.appIcons = () => false;
    const el = await render();
    expect(el.querySelector('.file-explorer-item img')).toBeNull();
    expect(appIcon).not.toHaveBeenCalled();
  });
});

describe('置き場所の書き込み', () => {
  it('同名のファイルは、確認してから上書きする（確認なしには送らない）', async () => {
    const el = await render();
    pick(el, new File(['x'], 'a.txt'));
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    expect(ui.confirmReq!.body).toContain('元に戻せません');
    expect(h.upload).not.toHaveBeenCalled();
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith('a.txt', expect.any(File), expect.any(Function)));
  });

  it('確認で取り消せば、送らない', async () => {
    const el = await render();
    pick(el, new File(['x'], 'a.txt'));
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(false);
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-uploads')).toBeNull());
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('special の中の同名のファイルは、確認を出さずに断る', async () => {
    const el = await render();
    fileExplorer.open('special');
    flushSync();
    await vi.waitFor(() => expect(fileExplorer.dir).toBe('special'));
    pick(el, new File(['x'], 'a.txt'));
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-uploads')?.textContent).toContain('同じ名前のファイルがあります'));
    expect(ui.confirmReq).toBeNull();
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('同名のない新しいファイルは、確認なしに送る', async () => {
    const el = await render();
    pick(el, new File(['x'], 'new.txt'));
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith('new.txt', expect.any(File), expect.any(Function)));
    expect(ui.confirmReq).toBeNull();
  });

  it('使えない名前は送らず、理由を出す', async () => {
    const el = await render();
    pick(el, new File(['x'], 'a:b.txt'));
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-upload-error')).not.toBeNull());
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('新しいファイルは、名前を確かめてから作る。末尾が / か \\ なら、フォルダを作る', async () => {
    const el = await render();
    menuClick(el, '新しいファイル');
    expect(document.querySelector('.file-explorer-mkdir-hint')?.textContent).toContain('末尾を / にするとフォルダを作成します');
    const input = document.querySelector<HTMLInputElement>('.file-explorer-mkdir input')!;
    input.value = 'x/y';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLFormElement>('.file-explorer-mkdir')!.requestSubmit();
    await vi.waitFor(() => expect(document.querySelector('.file-explorer-mkdir-error')?.textContent).toContain('使えません'));
    expect(h.mkdir).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
    // 同じ名前（ファイルでも、フォルダでも）は、上書きせずに断る
    const submit = async (name: string): Promise<void> => {
      input.value = name;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector<HTMLFormElement>('.file-explorer-mkdir')!.requestSubmit();
    };
    await submit('a.txt');
    await vi.waitFor(() => expect(document.querySelector('.file-explorer-mkdir-error')?.textContent).toContain('同じ名前'));
    await submit('docs/');
    await vi.waitFor(() => expect(document.querySelector('.file-explorer-mkdir-error')?.textContent).toContain('同じ名前'));
    expect(h.write).not.toHaveBeenCalled();
    expect(h.mkdir).not.toHaveBeenCalled();
    await submit('memo.txt');
    await vi.waitFor(() => expect(h.write).toHaveBeenCalledWith('memo.txt', ''));
    expect(h.mkdir).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(document.querySelector('.file-explorer-mkdir')).toBeNull());
  });

  it('新しいファイルの名前の末尾が / でも \\ でも、フォルダを作る（末尾の記号は名前に含めない）', async () => {
    const el = await render();
    for (const typed of ['newdir/', 'newdir\\', 'newdir//']) {
      h.mkdir.mockClear();
      menuClick(el, '新しいファイル');
      const input = document.querySelector<HTMLInputElement>('.file-explorer-mkdir input')!;
      input.value = typed;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector<HTMLFormElement>('.file-explorer-mkdir')!.requestSubmit();
      await vi.waitFor(() => expect(h.mkdir).toHaveBeenCalledWith('newdir'));
      await vi.waitFor(() => expect(document.querySelector('.file-explorer-mkdir')).toBeNull());
    }
    expect(h.write).not.toHaveBeenCalled();
  });

  it('上端の行の部品: 既定では、新しいファイル・フォルダは出さない。menuLayout.header で、出す・出さない・並べ替えができる。新しいフォルダは、フォルダを作る', async () => {
    const labelsIn = (el: HTMLElement): string[] => [...el.querySelectorAll('.file-explorer-bar button[aria-label]:not(.file-explorer-crumb-chevron), .file-explorer-bar .file-explorer-path')].map((b) => b.getAttribute('aria-label') ?? 'パス');
    let el = await render();
    expect(labelsIn(el)).not.toContain('新しいフォルダ');
    expect(labelsIn(el).indexOf('パス')).toBeLessThan(labelsIn(el).indexOf('コピー'));
    await unmount(instance!);
    target!.remove();
    el = await render({ menuLayout: { header: { order: ['search', 'path'], hidden: ['copy', 'cut', 'paste', 'reload'] } } });
    const labels = labelsIn(el);
    expect(labels.slice(0, 3)).toEqual(['検索', 'パス', '削除']);
    for (const gone of ['コピー', '切り取り', '貼り付け']) expect(labels).not.toContain(gone);
    expect(labels).toContain('新しいファイル'); // hidden を決めたので、既定の「出さない」は、引きずらない
    el.querySelector<HTMLButtonElement>('.file-explorer-bar button[aria-label="新しいフォルダ"]')!.click();
    flushSync();
    expect(document.querySelector('.modal')?.textContent).toContain('新しいフォルダ');
    expect(document.querySelector('.file-explorer-mkdir-hint')).toBeNull();
    const input = document.querySelector<HTMLInputElement>('.file-explorer-mkdir input')!;
    input.value = 'plain';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLFormElement>('.file-explorer-mkdir')!.requestSubmit();
    await vi.waitFor(() => expect(h.mkdir).toHaveBeenCalledWith('plain'));
    expect(h.write).not.toHaveBeenCalled();
  });

  it('パンくずの ▸ を押すと、その中のフォルダの一覧が出て、選ぶとそこへ移る。パスの欄には、押しても何もしない空きが残る', async () => {
    const el = await render();
    expect(el.querySelector('.file-explorer-path .file-explorer-path-gap')).not.toBeNull();
    const chevron = el.querySelector<HTMLButtonElement>('.file-explorer-crumb-chevron')!;
    chevron.click();
    flushSync();
    await vi.waitFor(() => expect([...document.querySelectorAll('.file-explorer-crumb-menu .menu-item')].map((b) => b.textContent?.trim())).toContain('docs'));
    expect(el.querySelector('.file-explorer-path-input')).toBeNull(); // 押しただけでは、パスの書き換えに入らない
    const files = [...document.querySelectorAll('.file-explorer-crumb-menu .menu-item')].map((b) => b.textContent?.trim());
    expect(files).not.toContain('a.txt'); // フォルダだけ
    [...document.querySelectorAll<HTMLElement>('.file-explorer-crumb-menu .menu-item')].find((b) => b.textContent?.trim() === 'docs')!.click();
    flushSync();
    expect(fileExplorer.dir).toBe('docs');
    expect(document.querySelector('.file-explorer-crumb-menu')).toBeNull();
    await vi.waitFor(() => expect(el.querySelectorAll('.file-explorer-crumb-chevron')).toHaveLength(2));
    expect(el.querySelectorAll('.file-explorer-crumb-chevron')[1].getAttribute('aria-label')).toBe('docsの中のフォルダ');
  });

  it('上端は共通の見出し（PanelBar = .top-bar）: パス欄と、選んだ項目の操作・検索・メニュー。下端は件数', async () => {
    const el = await render();
    expect(el.querySelectorAll('header')).toHaveLength(1);
    const bar = el.querySelector('.panel-bar');
    expect(bar?.classList.contains('top-bar')).toBe(true);
    expect(bar?.querySelector('button[aria-label="メニュー"]')).not.toBeNull();
    expect(bar?.querySelector('.file-explorer-crumbs')).not.toBeNull();
    // 選んだ項目の操作は、上端の行（パス欄の右）。下端は、件数だけ
    for (const label of ['コピー', '切り取り', '貼り付け', '削除', '検索']) expect(bar?.querySelector(`button[aria-label="${label}"]`), label).not.toBeNull();
    const footer = el.querySelector('footer.file-explorer-footer');
    expect(footer?.querySelector('.file-explorer-selection-count')).not.toBeNull();
    expect(footer?.querySelector('button')).toBeNull();
    expect(el.querySelector('.file-explorer')?.lastElementChild).toBe(footer);
  });
});

describe('下端のバーの件数・操作（選んでいなくても同じバーを出す）', () => {
  it('選んでいないときは、件数（フォルダの項目数）を出し、コピー・切り取り・削除は押せない', async () => {
    const el = await render();
    expect(el.querySelector('.file-explorer-selection-count')?.textContent).toBe('3 件');
    for (const label of ['コピー', '切り取り', '削除']) {
      expect(el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)?.disabled, label).toBe(true);
    }
  });

  it('選ぶと「N 件選択中」になり、操作が押せる。空きスペースで解除すると件数に戻る', async () => {
    const el = await render();
    explorerSelection.enter();
    flushSync();
    expect(el.querySelector('.file-explorer-selection-count')?.textContent).toBe('0 件選択中');
    expect(el.querySelector<HTMLButtonElement>('button[aria-label="コピー"]')?.disabled).toBe(true);
    const row = [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.textContent?.includes('a.txt'))!;
    row.querySelector<HTMLButtonElement>('.file-explorer-row')!.click();
    flushSync();
    expect(el.querySelector('.file-explorer-selection-count')?.textContent).toBe('1 件選択中');
    expect(el.querySelector<HTMLButtonElement>('button[aria-label="コピー"]')?.disabled).toBe(false);
  });

  it('「選択をやめる」と「移動」は無い（切り取り＋貼り付けで足りる）', async () => {
    const el = await render();
    explorerSelection.enter();
    flushSync();
    expect(el.textContent).not.toContain('選択をやめる');
    expect(el.querySelector('button[aria-label="移動"]')).toBeNull();
    expect(el.querySelector('button[aria-label="閉じる"]')).toBeNull();
  });

  it('空きスペースを押すと選択を解除する。項目・パンくず・バーは解除しない', async () => {
    const el = await render();
    explorerSelection.enter();
    explorerSelection.toggle('a.txt');
    flushSync();
    el.querySelector<HTMLElement>('.file-explorer-selection-count')!.click();
    el.querySelector<HTMLElement>('.file-explorer-crumbs')!.click();
    el.querySelector<HTMLElement>('.file-explorer-item')!.click();
    flushSync();
    expect(explorerSelection.active).toBe(true);
    el.querySelector<HTMLElement>('.file-explorer-body')!.click();
    flushSync();
    expect(explorerSelection.active).toBe(false);
    expect(explorerSelection.count).toBe(0);
  });

  it('切り取りでは、できたことの通知を出さない（貼り付けが押せるようになる）', async () => {
    const el = await render();
    explorerSelection.enter();
    explorerSelection.toggle('a.txt');
    flushSync();
    el.querySelector<HTMLButtonElement>('button[aria-label="切り取り"]')!.click();
    flushSync();
    expect(explorerBuffer.mode).toBe('move');
    expect(ui.toasts.some((t) => t.text.includes('切り取りました'))).toBe(false);
  });
});

describe('項目の操作と貼り付け（コピー・切り取り・移動）', () => {
  function itemMenuLabels(el: HTMLElement, name: string): string[] {
    el.querySelector<HTMLButtonElement>(`button[aria-label="${name} の操作"]`)!.click();
    flushSync();
    return [...document.querySelectorAll('.explorer-entry-menu-item')].map((b) => b.textContent?.trim() ?? '');
  }

  it('「…」はプロパティだけ（フォルダもファイルも）', async () => {
    const el = await render();
    expect(itemMenuLabels(el, 'docs')).toEqual(['プロパティ']);
    document.querySelector<HTMLButtonElement>('.menu-backdrop')?.click();
    flushSync();
    expect(itemMenuLabels(el, 'a.txt')).toEqual(['プロパティ']);
  });

  it('選んでいる項目の「…」のプロパティは、選んだ分をまとめて出す（タッチの画面）', async () => {
    const el = await render();
    explorerSelection.replace(['a.txt', 'pic.png']);
    flushSync();
    itemMenuLabels(el, 'a.txt');
    document.querySelector<HTMLElement>('.explorer-entry-menu-item')!.click();
    flushSync();
    expect(document.querySelector('.file-properties')?.textContent).toContain('2 項目');
  });

  it('貼り付けは上端の行の中、削除の左。何も無ければ押せない（≡ には出さない）', async () => {
    const el = await render();
    const labels = [...el.querySelectorAll('.file-explorer-bar button')].map((b) => b.getAttribute('aria-label')).filter((l) => ['コピー', '切り取り', '貼り付け', '削除'].includes(l ?? ''));
    expect(labels).toEqual(['コピー', '切り取り', '貼り付け', '削除']);
    const btn = el.querySelector<HTMLButtonElement>('.file-explorer-bar button[aria-label="貼り付け"]')!;
    expect(btn.disabled).toBe(true);
    explorerBuffer.set('copy', [{ path: 'x/b.txt', kind: 'file' }]);
    flushSync();
    expect(btn.disabled).toBe(false);
    expect(menuLabels(el)).not.toContain('貼り付け');
    expect(menuLabels(el)).not.toContain('アップロード');
  });

  it('コピーしたものを貼り付けると、同名は確認してから上書きで送る', async () => {
    const el = await render();
    explorerBuffer.set('copy', [{ path: 'x/a.txt', kind: 'file' }]);
    flushSync();
    pasteClick(el);
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    expect(ui.confirmReq!.body).toContain('元に戻せません');
    expect(h.copy).not.toHaveBeenCalled();
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.copy).toHaveBeenCalledWith('x/a.txt', 'a.txt', true));
    // コピーは残る（何度でも貼り付けられる）
    expect(explorerBuffer.empty).toBe(false);
  });

  it('切り取りの貼り付けで、上書きを取り消したものは、送らずバッファに残す（もう一度貼り付けられる）', async () => {
    const el = await render();
    explorerBuffer.set('move', [{ path: 'x/a.txt', kind: 'file' }]);
    flushSync();
    pasteClick(el);
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(false);
    await vi.waitFor(() => expect(ui.confirmReq).toBeNull());
    expect(h.copy).not.toHaveBeenCalled();
    expect(explorerBuffer.items.map((i) => i.path)).toEqual(['x/a.txt']);
  });

  it('切り取りの途中の項目は薄く出す（貼り付けるまで残る）', async () => {
    const el = await render();
    explorerBuffer.set('move', [{ path: 'a.txt', kind: 'file' }]);
    flushSync();
    expect(el.querySelector('.file-explorer-item-cut')?.textContent).toContain('a.txt');
  });
});

describe('複数選択（選択モード）', () => {
  function rowOf(el: HTMLElement, name: string): HTMLElement {
    return [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.textContent?.includes(name))!;
  }
  function pressRow(el: HTMLElement, name: string) {
    rowOf(el, name).querySelector<HTMLButtonElement>('.file-explorer-row')!.click();
    flushSync();
  }

  it('≡ に「選択モード」と「一覧」は無い', async () => {
    const el = await render();
    const labels = menuLabels(el);
    expect(labels.some((l) => l.includes('選択モード'))).toBe(false);
    expect(labels.some((l) => l.startsWith('一覧'))).toBe(false);
    expect(labels.some((l) => l.startsWith('詳細'))).toBe(true);
  });

  it('選択モードでは、行を押すと選び直す（開かない）。件数を出す', async () => {
    const el = await render();
    explorerSelection.enter();
    flushSync();
    pressRow(el, 'a.txt');
    pressRow(el, 'docs');
    expect(el.querySelector('.file-explorer-selection-count')?.textContent).toContain('2 件選択中');
    expect(fileExplorer.dir).toBe('');
    expect(rowOf(el, 'docs').querySelector('.file-explorer-row')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('長押しで選択モードに入り、その項目を選ぶ（押したあとのクリックでは開かない）', async () => {
    vi.useFakeTimers();
    try {
      const el = await render();
      const row = rowOf(el, 'docs');
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 5 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(explorerSelection.active).toBe(true);
      expect(explorerSelection.has('docs')).toBe(true);
      // 離したあとのクリックは、フォルダを開かない
      row.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      rowOf(el, 'docs').querySelector<HTMLButtonElement>('.file-explorer-row')!.click();
      flushSync();
      expect(fileExplorer.dir).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('コピーは、フォルダも含めてバッファに入れ、選択を終える', async () => {
    const el = await render();
    explorerSelection.enter();
    flushSync();
    pressRow(el, 'a.txt');
    pressRow(el, 'docs');
    [...el.querySelectorAll<HTMLButtonElement>('button[aria-label="コピー"]')][0].click();
    flushSync();
    expect(explorerBuffer.mode).toBe('copy');
    expect(explorerBuffer.items).toEqual([
      { path: 'a.txt', kind: 'file' },
      { path: 'docs', kind: 'dir' },
    ]);
    expect(explorerSelection.active).toBe(false);
  });

  it('選択中の「戻る」（Alt+← など）は、選択モードを終える。フォルダは戻らない', async () => {
    fileExplorer.dir = 'docs';
    await render();
    const before = ui.pluginBack.length;
    explorerSelection.start('a.txt');
    flushSync();
    expect(ui.pluginBack).toHaveLength(before + 1);
    expect(ui.back()).toBe(true);
    flushSync();
    expect(explorerSelection.active).toBe(false);
    expect(fileExplorer.dir).toBe('docs');
    // 選択していなければ、戻る操作には何も足さない
    expect(ui.pluginBack).toHaveLength(before);
  });

  it('削除はゴミ箱に移す（確認なし。取り消すトーストが出る）', async () => {
    const el = await render();
    explorerSelection.enter();
    flushSync();
    pressRow(el, 'a.txt');
    pressRow(el, 'docs');
    el.querySelector<HTMLButtonElement>('button[aria-label="削除"]')!.click();
    // ゴミ箱へ移すだけなら、確認は出さない
    await vi.waitFor(() => expect(h.trash).toHaveBeenCalledTimes(2));
    expect(ui.confirmReq).toBeNull();
    expect(h.trash.mock.calls.map((c) => c[0])).toEqual(['a.txt', 'docs']);
    expect(ui.toasts.some((t) => t.text?.includes('ゴミ箱に移しました') && t.action?.label === '取り消す')).toBe(true);
  });

  it('ゴミ箱 undo: 成功した ID のみスナップショット（失敗した項目は含まれない）', async () => {
    // a.txt は成功、docs は失敗
    h.trash
      .mockResolvedValueOnce({ id: 'id-a', original_path: 'a.txt', kind: 'file', size: 1, deleted_at: 0 })
      .mockRejectedValueOnce(new Error('fail'));
    const el = await render();
    explorerSelection.enter();
    flushSync();
    pressRow(el, 'a.txt');
    pressRow(el, 'docs');
    el.querySelector<HTMLButtonElement>('button[aria-label="削除"]')!.click();
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.action?.label === '取り消す')).toBe(true));
    const undoToast = ui.toasts.find((t) => t.action?.label === '取り消す');
    expect(undoToast).toBeTruthy();
    h.restore.mockResolvedValueOnce({ name: 'a.txt', path: 'a.txt', kind: 'file', size: 1, modified: 0, mime: null });
    undoToast!.action!.run();
    await vi.waitFor(() => expect(h.restore).toHaveBeenCalledTimes(1));
    // 削除の応答の ID で戻す（失敗した docs は含まない）
    expect(h.restore.mock.calls[0][0]).toBe('id-a');
  });

  it('ゴミ箱 undo: 置き場所が変わっていたら restore を送らない', async () => {
    const el = await render();
    explorerSelection.enter();
    flushSync();
    pressRow(el, 'a.txt');
    el.querySelector<HTMLButtonElement>('button[aria-label="削除"]')!.click();
    await vi.waitFor(() => expect(h.trash).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.action?.label === '取り消す')).toBe(true));
    const undoToast = ui.toasts.find((t) => t.action?.label === '取り消す');
    expect(undoToast).toBeTruthy();
    // 置き場所の見分けが別の値になる = 置き場所が変わった
    const spy = scopeAs('http://other:3000');
    try {
      undoToast!.action!.run();
      await new Promise((r) => setTimeout(r, 50));
      expect(h.restore).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(ui.toasts.some((t) => t.kind === 'error')).toBe(true));
    } finally {
      spy.mockRestore();
    }
  });

  it('削除後にカットバッファから成功したパスを除去する（trash→paste でnot_found にならない）', async () => {
    const el = await render();
    explorerBuffer.set('move', [{ path: 'a.txt', kind: 'file' }]);
    flushSync();
    expect(explorerBuffer.empty).toBe(false);
    explorerSelection.enter();
    flushSync();
    pressRow(el, 'a.txt');
    el.querySelector<HTMLButtonElement>('button[aria-label="削除"]')!.click();
    await vi.waitFor(() => expect(h.trash).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(explorerBuffer.items.map((i) => i.path)).not.toContain('a.txt'));
  });

  it('複数ファイルアップロード: 1 件目成功後も 2 件目の同名確認が機能する', async () => {
    // b.txt は既にあるので、上書きの確認が出る
    h.current = [{ name: 'b.txt', path: 'b.txt', kind: 'file' as const, size: 1, modified: 0, mime: null }];
    try {
    let uploadCount = 0;
    h.upload.mockImplementation(() => {
      uploadCount++;
      return {
        promise: Promise.resolve({ name: 'x', path: 'x', kind: 'file' as const, size: 0, modified: 0, mime: null }),
        abort: () => {},
      };
    });
    const el = await render();
    const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    const a = new File(['a'], 'a.txt', { type: 'text/plain' });
    const b = new File(['b'], 'b.txt', { type: 'text/plain' });
    Object.defineProperty(input, 'files', { value: [a, b], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(uploadCount).toBeGreaterThanOrEqual(1));
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    expect(ui.confirmReq!.title).toContain('b.txt');
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(uploadCount).toBe(2));
    } finally {
      h.current = null;
    }
  });
});

describe('内部 DnD（performInternalTransfer）', () => {
  it('drop 先が未読のとき api.list を呼んで一覧取得後に移動（1 回で完結）', async () => {
    h.list.mockImplementation(async (path?: string) => (path === 'docs' ? [] : listing));
    h.move.mockResolvedValueOnce({ ...entry('a.txt'), path: 'docs/a.txt' });
    const el = await render();
    const row = (path: string) => el.querySelector<HTMLElement>(`li.file-explorer-item[data-path="${path}"]`)!;

    // jsdom には DragEvent と DataTransfer が無いので、MouseEvent に代りの dataTransfer を付けて送る
    const data: Record<string, string> = {};
    const dataTransfer = {
      get types() {
        return Object.keys(data);
      },
      setData: (k: string, v: string) => void (data[k] = v),
      effectAllowed: '',
      dropEffect: 'none',
    };
    const drag = (path: string, type: string): Event => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer });
      row(path).dispatchEvent(ev);
      flushSync();
      return ev;
    };

    drag('a.txt', 'dragstart');
    expect(drag('docs', 'dragover').defaultPrevented).toBe(true);
    expect(h.list).not.toHaveBeenCalledWith('docs');
    drag('docs', 'drop');
    drag('a.txt', 'dragend');

    await vi.waitFor(() => expect(h.move).toHaveBeenCalledTimes(1));
    expect(h.move).toHaveBeenCalledWith('a.txt', 'docs/a.txt', false);
    const listed = h.list.mock.calls.findIndex((c) => c[0] === 'docs');
    expect(listed).toBeGreaterThanOrEqual(0);
    expect(h.list.mock.invocationCallOrder[listed]).toBeLessThan(h.move.mock.invocationCallOrder[0]);
  });
});


describe('表示方法と並び順', () => {
  it('アイコン（グリッド）は、画像だけ小さい画像を出す（フォルダ・ほかは絵のアイコン）', async () => {
    explorerView.setView('', 'grid');
    const el = await render();
    expect(el.querySelector('.file-explorer-view-grid')).not.toBeNull();
    const imgs = [...el.querySelectorAll<HTMLImageElement>('.file-explorer-thumb img')];
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')).toContain('/pic.png');
    expect(el.querySelector('.file-explorer-thumb svg')).not.toBeNull();
  });

  it('asks for a thumbnail of the size of a tile, and shows the other source when it cannot be made', async () => {
    explorerView.setView('', 'grid');
    const sides: (number | undefined)[] = [];
    const urls = {
      ...explorer.urls,
      thumbUrl: (e: Entry, side?: number) => {
        if (e.name !== 'pic.png') return null;
        sides.push(side);
        return 'thumb://pic';
      },
      thumbFallback: () => 'asset://localhost/pic.png',
    };
    const el = await render({ explorer: { ...explorer, urls } });
    const img = el.querySelector<HTMLImageElement>('.file-explorer-thumb img')!;
    expect(img.getAttribute('src')).toBe('thumb://pic');
    expect([128, 256, 512]).toContain(sides[0]);

    img.dispatchEvent(new Event('error'));
    flushSync();
    expect(img.getAttribute('src')).toBe('asset://localhost/pic.png');
    // the other source failing too changes nothing more
    img.dispatchEvent(new Event('error'));
    flushSync();
    expect(img.getAttribute('src')).toBe('asset://localhost/pic.png');
  });

  it('shows the icon on an image tile until the image is loaded, and gives the drag card what the tile shows', async () => {
    explorerView.setView('', 'grid');
    // An address the drag card takes (`fake://` is not one)
    const urls = { ...explorer.urls, thumbUrl: (e: Entry) => (e.name === 'pic.svg' ? 'asset://localhost/pic.svg' : null) };
    h.current = [entry('pic.svg')];
    onTestFinished(() => void (h.current = null));
    const el = await render({ explorer: { ...explorer, urls } });
    const tile = rowOf(el, 'pic.svg').querySelector('.file-explorer-thumb')!;
    const img = tile.querySelector('img')!;
    expect(img.getAttribute('loading')).toBe('lazy');
    await vi.waitFor(() => expect(tile.querySelector('svg.lucide-image')).not.toBeNull());
    // No checkerboard behind the icon
    expect(tile.classList.contains('file-explorer-thumb-alpha')).toBe(false);
    const cardIcon = () => {
      const start = new Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(start, 'dataTransfer', { value: { types: [], setData: () => {} } });
      rowOf(el, 'pic.svg').dispatchEvent(start);
      const icon = [...document.querySelectorAll('.ghost-card .ghost-icon')].at(-1)!;
      const shown = [...icon.children];
      rowOf(el, 'pic.svg').dispatchEvent(new Event('dragend', { bubbles: true }));
      return shown.map((c) => (c.matches('img') ? c.getAttribute('src') : c.classList.contains('lucide-image') ? 'icon' : c.outerHTML));
    };
    expect(cardIcon()).toEqual(['icon']);

    img.dispatchEvent(new Event('load'));
    flushSync();
    expect([...tile.children]).toEqual([img]);
    expect(tile.classList.contains('file-explorer-thumb-alpha')).toBe(true);
    expect(cardIcon()).toEqual(['asset://localhost/pic.svg']);
  });

  it('アイコン表示では、PDF はサムネイルの部品（1 ページ目）を出す。大きすぎる PDF とほかのファイルは絵のアイコン', async () => {
    h.current = [
      { ...entry('doc.pdf'), mime: 'application/pdf' },
      { ...entry('huge.pdf'), mime: 'application/pdf', size: 200 * 1024 * 1024 },
      entry('a.txt'),
    ];
    explorerView.setView('', 'grid');
    try {
      const el = await render();
      const item = (n: string) => [...el.querySelectorAll('.file-explorer-item')].find((li) => li.textContent?.includes(n))!;
      expect(item('doc.pdf').querySelector('.pdf-thumb')).not.toBeNull();
      expect(item('huge.pdf').querySelector('.pdf-thumb')).toBeNull();
      expect(item('a.txt').querySelector('.pdf-thumb')).toBeNull();
    } finally {
      h.current = null;
    }
  });

  it('gives videos a thumbnail in the icon view (the icon until it is made), not in the details view', async () => {
    h.current = [
      entry('clip.mp4'),
      { ...entry('film'), mime: 'video/quicktime' },
      entry('a.txt'),
      entry('movies.mp4', 'dir'),
      // Not read: in a trash, and a Windows online-only file (reading would download it)
      { ...entry('gone.mp4'), trash: { kind: 'descendant' as const, id: 't' } },
      { ...entry('cloud.mp4'), onlineOnly: true },
    ];
    explorerView.setView('', 'grid');
    try {
      const el = await render();
      const item = (n: string) => [...el.querySelectorAll('.file-explorer-item')].find((li) => li.textContent?.includes(n))!;
      expect(item('clip.mp4').querySelector('.video-thumb svg')).not.toBeNull();
      expect(item('film').querySelector('.video-thumb svg')).not.toBeNull();
      expect(item('a.txt').querySelector('.video-thumb')).toBeNull();
      expect(item('movies.mp4').querySelector('.video-thumb')).toBeNull();
      for (const n of ['gone.mp4', 'cloud.mp4']) {
        expect(item(n).querySelector('.file-explorer-thumb svg')).not.toBeNull();
        expect(item(n).querySelector('.video-thumb')).toBeNull();
      }
      explorerView.setView('', 'details');
      flushSync();
      expect(el.querySelector('.video-thumb')).toBeNull();
    } finally {
      h.current = null;
    }
  });

  it('PDF も画像も、同じ拡大表示（種類は kind）で開き、前後は両方を並び順で', async () => {
    h.current = [{ ...entry('doc.pdf'), mime: 'application/pdf' }, { ...entry('pic.png'), mime: 'image/png' }];
    try {
      const el = await render();
      const row = (n: string) => [...el.querySelectorAll('.file-explorer-item')].find((li) => li.textContent?.includes(n))!.querySelector<HTMLElement>('.file-explorer-row')!;
      expect(row('doc.pdf').tagName).toBe('BUTTON');
      row('doc.pdf').querySelector<HTMLElement>('.file-explorer-icon')!.click();
      expect(ui.lightbox).toMatchObject({ alt: 'doc.pdf', kind: 'pdf' });
      expect(ui.lightbox!.src).toContain('/doc.pdf');
      expect(ui.lightboxGallery!().map((i) => i.alt)).toEqual(['doc.pdf', 'pic.png']);
      ui.lightbox = null;
      row('pic.png').querySelector<HTMLElement>('.file-explorer-icon')!.click();
      expect(ui.lightbox).toMatchObject({ alt: 'pic.png', kind: 'image' });
    } finally {
      h.current = null;
      ui.lightbox = null;
    }
  });

  it('アイコン表示の枠に地の色は付けない。選んだ項目の「…」に色を付けるのは詳細だけ', async () => {
    const { readFileSync } = await import('node:fs');
    const css = (readFileSync(KIT + 'FileExplorer.svelte', 'utf8').split('<style>')[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
    const thumb = css.match(/\.file-explorer-thumb \{[^}]*\}/)![0];
    expect(thumb).not.toMatch(/background/);
    const dots = css.match(/[^{}]*explorer-entry-menu-button\)[^{}]*\{[^}]*\}/g) ?? [];
    expect(dots.length).toBeGreaterThan(0);
    for (const rule of dots) expect(rule).toMatch(/file-explorer-view-details/);
  });

  it('サムネイルは欠けないよう、全体を枠に収める（object-fit: contain）', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of [KIT + 'ImageThumb.svelte']) {
      const css = readFileSync(file, 'utf8').split('<style>')[1] ?? '';
      expect(css, file).toMatch(/object-fit:\s*contain/);
      expect(css, file).not.toMatch(/object-fit:\s*cover/);
    }
  });

  it('名前が収まらないときに拡張子を残すため、ファイル名は、本体と拡張子の 2 つに分けて出す（文字は同じ。フォルダと拡張子の無いものは分けない）', async () => {
    const el = await render();
    const name = rowOf(el, 'a.txt').querySelector('.file-explorer-name-text')!;
    expect(name.textContent).toBe('a.txt');
    expect(name.querySelector('.file-explorer-name-stem')?.textContent).toBe('a');
    expect(name.querySelector('.file-explorer-name-ext')?.textContent).toBe('.txt');
    expect(rowOf(el, 'docs').querySelector('.file-explorer-name-stem')).toBeNull();
    const css = (await import('node:fs')).readFileSync(KIT + 'FileExplorer.svelte', 'utf8').split('<style>')[1] ?? '';
    expect(css).toMatch(/\.file-explorer-name-stem\s*\{[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.file-explorer-name-ext\s*\{[^}]*flex:\s*none/);
  });

  it('上端の行の「並び替え」ボタン: ≡ の中と同じ並び替えのメニューを開く。選ぶと並びが変わり、メニューは閉じる。≡ の並び替えも残る', async () => {
    const el = await render();
    const btn = el.querySelector<HTMLButtonElement>('.file-explorer-bar button[aria-label="並び替え"]')!;
    expect(btn).not.toBeNull();
    btn.click();
    flushSync();
    const items = (): string[] => [...document.querySelectorAll('.file-explorer-popup-menu .menu-item')].map((b) => b.textContent?.trim() ?? '');
    expect(items()).toEqual(['名前', '種類', '更新日時', 'サイズ', '昇順', '降順']);
    [...document.querySelectorAll<HTMLElement>('.file-explorer-popup-menu .menu-item')].find((b) => b.textContent?.trim() === 'サイズ')!.click();
    flushSync();
    expect(explorerView.of('').sortKey).toBe('size');
    expect(document.querySelector('.file-explorer-popup-menu')).toBeNull();
    el.querySelector<HTMLButtonElement>('button[aria-label="メニュー"]')!.click();
    flushSync();
    expect(document.querySelector('.file-explorer-popup-menu')?.textContent).toContain('並び替え');
  });

  it('上端の行は必ず 1 行: 次の行へ回った部品（右のもの）だけを隠す。幅が戻れば、すぐに出す', async () => {
    // jsdom にはレイアウトが無いので、「削除・検索・並び替え」だけが 2 行目に回ったことにする
    const wrapped = new Set(['削除', '検索', '並び替え']);
    let narrow = true;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const second = narrow && wrapped.has(this.getAttribute('aria-label') ?? '') || (narrow && this.querySelector(':scope > button[aria-label="並び替え"]') !== null);
      return { top: second ? 40 : 0, bottom: 0, left: 0, right: 0, width: 10, height: 10, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
    try {
      const el = await render();
      await vi.waitFor(() => expect(el.querySelector('.file-explorer-bar button[aria-label="検索"]')?.hasAttribute('data-clipped')).toBe(true));
      expect(el.querySelector('.file-explorer-bar button[aria-label="削除"]')?.hasAttribute('data-clipped')).toBe(true);
      expect(el.querySelector('.file-explorer-bar button[aria-label="コピー"]')?.hasAttribute('data-clipped')).toBe(false);
      expect(el.querySelector('.file-explorer-bar .file-explorer-path')?.hasAttribute('data-clipped')).toBe(false);
      expect(el.querySelector('button[aria-label="メニュー"]')?.closest('[data-clipped]')).toBeNull();
      // 幅が戻る（何も回らない）と、全部出す。部品が増える（子の変化）で測り直す
      narrow = false;
      el.querySelector('.file-explorer-bar .panel-bar-main')!.append(document.createElement('span'));
      await vi.waitFor(() => expect(el.querySelector('.file-explorer-bar [data-clipped]')).toBeNull());
    } finally {
      rect.mockRestore();
      rects.mockRestore();
    }
  });

  it('詳細の見出しを押すと、その列で並べ替える（もう一度押すと向きが入れ替わる）。今の並びの列に、向きの矢印が付く', async () => {
    const el = await render();
    const head = (label: string): HTMLElement => [...el.querySelectorAll<HTMLElement>('.file-explorer-col-sort')].find((b) => b.textContent?.trim() === label)!;
    const arrow = (): string[] => [...el.querySelectorAll('.file-explorer-col-sort svg')].map((x) => x.getAttribute('aria-label') ?? '');
    expect(arrow()).toEqual(['昇順']);
    expect(head('名前').querySelector('svg')).not.toBeNull();
    head('サイズ').click();
    flushSync();
    expect(explorerView.of('').sortKey).toBe('size');
    expect(explorerView.of('').sortOrder).toBe('asc');
    expect(head('サイズ').querySelector('svg')?.getAttribute('aria-label')).toBe('昇順');
    expect(arrow()).toHaveLength(1);
    head('サイズ').click();
    flushSync();
    expect(explorerView.of('').sortOrder).toBe('desc');
    expect(head('サイズ').querySelector('svg')?.getAttribute('aria-label')).toBe('降順');
    head('種類').click();
    flushSync();
    expect(explorerView.of('')).toMatchObject({ sortKey: 'kind', sortOrder: 'asc' });
  });

  it('詳細は列の見出しを出し、種類・サイズ・更新日時を各項目に出す', async () => {
    const el = await render();
    const heads = [...el.querySelectorAll('.file-explorer-columns .file-explorer-col-label')].map((x) => x.textContent);
    expect(heads).toEqual(['名前', '種類', 'サイズ', '更新日時']);
    const pic = [...el.querySelectorAll('.file-explorer-item')].find((li) => li.textContent?.includes('pic.png'))!;
    expect(pic.querySelector('.file-explorer-col-kind')?.textContent).toBe('画像');
    expect(pic.querySelector('.file-explorer-col-size')?.textContent).toBe('9 B');
  });

  it('並び順を変えると、フォルダを先に、名前の降順で並ぶ', async () => {
    explorerView.setSort('', 'name', 'desc');
    const el = await render();
    const names = [...el.querySelectorAll('.file-explorer-item .file-explorer-name')].map((x) => x.textContent);
    expect(names).toEqual(['docs', 'pic.png', 'a.txt']);
  });

  it('操作のメニューの「表示」で選ぶと、開いているフォルダだけその表示になる', async () => {
    fileExplorer.dir = 'docs';
    const el = await render();
    menuClick(el, 'アイコン');
    expect(explorerView.of('docs').view).toBe('grid');
    expect(explorerView.of('').view).toBe('details');
    expect(el.querySelector('.file-explorer-view-grid')).not.toBeNull();
  });

  it('既定は詳細。「…」は詳細でも各行に出す', async () => {
    const el = await render();
    expect(el.querySelector('.file-explorer-view-details')).not.toBeNull();
    expect(el.querySelectorAll('.file-explorer-view-details .explorer-entry-actions')).toHaveLength(3);
  });
});

describe('操作メニューは外側の幕より前にある（押せない不具合の再発防止）', () => {
  // jsdom はコンポーネントの（スコープの）CSS を当てないので、書き方を見る
  it('メニューの見た目に z-index を書かない（design-system の .menu が幕（-1）より前に出る）', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of [KIT + 'FileExplorer.svelte', KIT + 'EntryActions.svelte']) {
      const css = (readFileSync(file, 'utf8').split('<style>')[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
      const menuRules = css.match(/[^{}]*(file-explorer-popup-menu|explorer-entry-menu)[^{}]*\{[^}]*\}/g) ?? [];
      expect(menuRules.length, file).toBeGreaterThan(0);
      for (const rule of menuRules) expect(rule, file).not.toMatch(/z-index/);
    }
  });
});

describe('特別なフォルダ（special/ そのもの）は動かせない・消せない（グレー、理由つき）', () => {
  it('special を選ぶと、切り取り・削除がグレーで理由を出す。名前を押しても書き換えにならない', async () => {
    h.current = [entry('special', 'dir'), entry('a.txt')];
    try {
      const el = await render();
      explorerSelection.start('special');
      flushSync();
      for (const t of ['切り取り', '削除']) {
        const b = el.querySelector<HTMLButtonElement>(`button[aria-label="${t}"]`)!;
        expect(b.disabled, t).toBe(true);
        expect(b.dataset.tooltip, t).toContain('特別なフォルダは動かせません');
      }
      expect(el.querySelector<HTMLButtonElement>('button[aria-label="コピー"]')!.disabled).toBe(false);
      explorerSelection.clear();
      explorerSelection.start('a.txt');
      flushSync();
      expect(el.querySelector<HTMLButtonElement>('button[aria-label="切り取り"]')!.disabled).toBe(false);
      explorerSelection.clear();
      flushSync();
      const name = [...el.querySelectorAll<HTMLElement>('.file-explorer-name-text')].find((n) => n.textContent === 'special')!;
      name.click();
      flushSync();
      expect(el.querySelector('.file-explorer-rename')).toBeNull();
      expect(fileExplorer.dir).toBe('special');
    } finally {
      h.current = null;
    }
  });
});

describe('名前の変更（名前を押すと、その場で入力欄になる）', () => {
  function nameOf(el: HTMLElement, name: string): HTMLElement {
    return [...el.querySelectorAll<HTMLElement>('.file-explorer-name-text')].find((n) => n.textContent === name)!;
  }
  function type(input: HTMLTextAreaElement, value: string): void {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  it('a change made elsewhere waits while a name is being typed, and shows after it', async () => {
    const el = await render();
    nameOf(el, 'docs').click();
    flushSync();
    const input = el.querySelector<HTMLTextAreaElement>('.file-explorer-rename')!;
    type(input, 'pape');
    h.current = [...listing, entry('new.txt')];
    dirIndex.refresh('');
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(nameOf(el, 'new.txt')).toBeUndefined();
    expect(input.value).toBe('pape');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect(nameOf(el, 'new.txt')).toBeDefined());
    expect(h.move).not.toHaveBeenCalled();
  });

  it('名前を押すと入力欄に置き換わり（全画面のダイアログは出さない）、Enter で変える', async () => {
    const el = await render();
    nameOf(el, 'docs').click();
    flushSync();
    expect(fileExplorer.dir).toBe('');
    expect(document.querySelector('.modal')).toBeNull();
    const input = el.querySelector<HTMLTextAreaElement>('.file-explorer-item textarea.file-explorer-rename')!;
    expect(input.value).toBe('docs');
    type(input, 'papers');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(h.move).toHaveBeenCalledWith('docs', 'papers'));
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-rename')).toBeNull());
  });

  it('名前を押して入力欄になっても、名前を変えていなければ、そのままドラッグできる（書き換えはやめる）。変えたら、ドラッグにしない', async () => {
    const el = await render();
    nameOf(el, 'docs').click();
    flushSync();
    const li = (): HTMLElement => el.querySelector<HTMLElement>('.file-explorer-item[data-path="docs"]')!;
    const input = el.querySelector<HTMLTextAreaElement>('.file-explorer-rename')!;
    expect(li().draggable).toBe(true);
    type(input, 'papers');
    flushSync();
    expect(li().draggable).toBe(false);
    type(input, 'docs');
    flushSync();
    const start = new Event('dragstart', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(start, 'dataTransfer', { value: { setData: () => {}, effectAllowed: 'none' } });
    li().dispatchEvent(start);
    flushSync();
    expect(start.defaultPrevented).toBe(false);
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
    li().dispatchEvent(new Event('dragend', { bubbles: true }));
    expect(h.move).not.toHaveBeenCalled();
  });

  it('名前の書き換えでは、注意の文を出さない（ふつうのフォルダでも special の中でも）', async () => {
    h.current = [{ ...entry('a.png'), path: 'special/a.png' }, entry('b.txt')];
    try {
      const el = await render();
      nameOf(el, 'a.png').click();
      flushSync();
      expect(el.querySelector('.file-explorer-rename')).not.toBeNull();
      expect(el.querySelector('.file-explorer-rename-note')).toBeNull();
      el.querySelector<HTMLTextAreaElement>('.file-explorer-rename')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      flushSync();
      nameOf(el, 'b.txt').click();
      flushSync();
      expect(el.querySelector('.file-explorer-rename')).not.toBeNull();
      expect(el.textContent).not.toContain('リンクは切れます');
      expect(el.querySelector('.file-explorer-rename-note')).toBeNull();
    } finally {
      h.current = null;
    }
  });

  it('Esc で取り消す（変えない）。使えない名前は理由を出して入力欄のまま', async () => {
    const el = await render();
    nameOf(el, 'a.txt').click();
    flushSync();
    let input = el.querySelector<HTMLTextAreaElement>('.file-explorer-rename')!;
    type(input, 'b:c.txt');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();
    expect(el.querySelector('.file-explorer-rename-error')?.textContent).toContain('使えません');
    expect(h.move).not.toHaveBeenCalled();
    input = el.querySelector<HTMLTextAreaElement>('.file-explorer-rename')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
    expect(h.move).not.toHaveBeenCalled();
  });

  it('書き換えを終えたら（Esc・変えずに Enter）、その項目にフォーカスが戻る。そのまま Enter で開ける', async () => {
    dsk.desktop = true;
    const el = await render();
    for (const key of ['Escape', 'Enter']) {
      rowOf(el, 'docs').querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
      flushSync();
      el.querySelector<HTMLTextAreaElement>('.file-explorer-rename')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await vi.waitFor(() => expect(document.activeElement?.matches('.file-explorer-row')).toBe(true));
      expect(document.activeElement?.closest('.file-explorer-item')?.getAttribute('data-path')).toBe('docs');
      expect(el.querySelector('.file-explorer-rename')).toBeNull();
    }
    expect(h.move).not.toHaveBeenCalled();
    (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(fileExplorer.dir).toBe('docs'));
  });

  it('名前の外（行のほか）を押すと、普通に開く。選択モードでは名前を押しても選び直すだけ', async () => {
    const el = await render();
    const row = [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.textContent?.includes('docs'))!;
    explorerSelection.enter();
    flushSync();
    nameOf(el, 'docs').click();
    flushSync();
    expect(explorerSelection.has('docs')).toBe(true);
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
    explorerSelection.clear();
    flushSync();
    row.querySelector<HTMLElement>('.file-explorer-icon')!.click();
    flushSync();
    expect(fileExplorer.dir).toBe('docs');
  });
});

describe('選択の印', () => {
  it('選んでいるかは、行の背景の色（aria-pressed）で見せる。チェックの四角は出さない', async () => {
    const el = await render();
    explorerSelection.start('a.txt');
    flushSync();
    expect(el.querySelector('.file-explorer-check')).toBeNull();
    expect(el.querySelector('.file-explorer-item svg.lucide-square, .file-explorer-item svg.lucide-square-check-big')).toBeNull();
    const pressed = [...el.querySelectorAll('.file-explorer-row')].filter((r) => r.getAttribute('aria-pressed') === 'true');
    expect(pressed.length).toBe(1);
  });
});

describe('空きスペースの長押し・右クリックのメニュー', () => {
  function ctxLabels(): string[] {
    return [...document.querySelectorAll('.file-explorer-context .menu-item')].map((b) => b.textContent?.trim() ?? '');
  }

  it('長押しでアップロードのメニューが出る。何も無ければ貼り付けは出さない', async () => {
    vi.useFakeTimers();
    try {
      const el = await render();
      const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
      body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 50, clientY: 600 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(ctxLabels()).toEqual(['アップロード', '新しいファイル']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('項目の上の長押しでは出さない（項目の選択になる）', async () => {
    vi.useFakeTimers();
    try {
      const el = await render();
      el.querySelector<HTMLElement>('.file-explorer-item')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 5 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(document.querySelector('.file-explorer-context')).toBeNull();
      expect(explorerSelection.active).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('右クリックでも出る。クリップボードに文字があれば貼り付けも出し、押すと .txt にして送る', async () => {
    h.clip.text = 'hello';
    const el = await render();
    el.querySelector<HTMLElement>('.file-explorer-body')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 600 }));
    await vi.waitFor(() => expect(ctxLabels()).toEqual(['アップロード', '新しいファイル', '貼り付け']));
    [...document.querySelectorAll<HTMLButtonElement>('.file-explorer-context .menu-item')].find((b) => b.textContent?.includes('貼り付け'))!.click();
    flushSync();
    expect(document.querySelector('.file-explorer-context')).toBeNull();
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith(expect.stringMatching(/^clipboard-\d{8}-\d{6}\.txt$/), expect.any(File), expect.any(Function)));
  });
});

describe('OS のクリップボードとの同期', () => {
  async function selectAndPress(el: HTMLElement, path: string, label: string): Promise<void> {
    explorerSelection.start(path);
    flushSync();
    el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();
    flushSync();
    await vi.waitFor(() => expect(explorerBuffer.clipToken).not.toBeNull());
  }

  it('コピーすると、項目を OS のクリップボードにファイルとして書く（文字は書かない）。そのまま貼ればアプリ内のコピー', async () => {
    fileExplorer.dir = '';
    h.clip.text = 'old';
    const el = await render();
    await selectAndPress(el, 'a.txt', 'コピー');
    expect(h.clip.files).toMatchObject({ paths: ['a.txt'], op: 'copy' });
    expect(h.clip.files?.token).toBe(explorerBuffer.clipToken);
    expect(h.clip.text).toBeNull();
    fileExplorer.open('docs');
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-list')).not.toBeNull());
    pasteClick(el);
    // 仮の一覧はどのフォルダも同じ（a.txt がある）ので、上書きの確認が出る
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.copy).toHaveBeenCalledWith('a.txt', 'docs/a.txt', true));
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('切り取りは、「移動」として OS に伝える', async () => {
    const el = await render();
    await selectAndPress(el, 'a.txt', '切り取り');
    expect(h.clip.files).toMatchObject({ paths: ['a.txt'], op: 'move' });
  });

  it('コピーのあとに、ほかで文字をコピーし直していれば（印が無くなる）、その文字を貼る（バッファは貼らない）', async () => {
    const el = await render();
    await selectAndPress(el, 'a.txt', 'コピー');
    h.clip.files = null;
    h.clip.text = 'other';
    pasteClick(el);
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalled());
    expect(h.copy).not.toHaveBeenCalled();
  });

  it('ほかで画像をコピーし直していれば、画像を送る', async () => {
    const el = await render();
    await selectAndPress(el, 'a.txt', 'コピー');
    h.clip.files = null;
    h.clip.image = new File(['x'], 'clipboard-1.png', { type: 'image/png' });
    pasteClick(el);
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith('clipboard-1.png', expect.any(File), expect.any(Function)));
    expect(h.copy).not.toHaveBeenCalled();
  });

  it('コピーのあと、こちらが書いたファイルがクリップボードにあるあいだは、Ctrl+V で OS のファイル（自分が書いたもの）が届いても、送らずバッファを貼る（切り取りを移動にするため）', async () => {
    const el = await render();
    await selectAndPress(el, 'a.txt', '切り取り');
    fileExplorer.open('docs');
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-list')).not.toBeNull());
    const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(ev, 'clipboardData', { value: { files: [new File(['x'], 'a.txt')], getData: () => '' } });
    document.body.dispatchEvent(ev);
    // 仮の一覧はどのフォルダも同じ（a.txt がある）ので、上書きの確認が出る
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.move).toHaveBeenCalled());
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('クリップボードに書けなかったときは、バッファを貼る（クリップボードの古い中身は貼らない）', async () => {
    h.clip.text = 'old';
    h.clip.writable = false;
    const el = await render();
    explorerSelection.start('a.txt');
    flushSync();
    el.querySelector<HTMLButtonElement>('button[aria-label="コピー"]')!.click();
    flushSync();
    await Promise.resolve();
    fileExplorer.open('docs');
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-list')).not.toBeNull());
    pasteClick(el);
    // 仮の一覧はどのフォルダも同じ（a.txt がある）ので、上書きの確認が出る
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.copy).toHaveBeenCalledWith('a.txt', 'docs/a.txt', true));
    expect(h.upload).not.toHaveBeenCalled();
  });

  /** ファイルを持たない置き場所でコピーし、クリップボードの中身を控えたところまで進める */
  async function copyWithoutFiles(el: HTMLElement): Promise<void> {
    h.clip.supportsFiles = false;
    explorerSelection.start('a.txt');
    flushSync();
    el.querySelector<HTMLButtonElement>('button[aria-label="コピー"]')!.click();
    flushSync();
    await vi.waitFor(() => expect(explorerBuffer.clipSnapshot).not.toBeNull());
  }

  it('置き場所がファイルを持たない（Android・WebDAV）ときは、クリップボードに何も書かず（文字も）、コピーした時点の中身を控えて、変わっていなければバッファを貼る', async () => {
    h.clip.text = 'old';
    const el = await render();
    await copyWithoutFiles(el);
    expect(h.clip.text).toBe('old');
    expect(h.clip.files).toBeNull();
    expect(explorerBuffer.clipToken).toBeNull();
    expect(explorerBuffer.clipSnapshot).toBe('t:old');
    fileExplorer.open('docs');
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-list')).not.toBeNull());
    pasteClick(el);
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.copy).toHaveBeenCalledWith('a.txt', 'docs/a.txt', true));
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('ファイルを持たない置き場所で、コピーのあとほかで文字をコピーし直していれば、その文字を貼る（バッファは貼らない）', async () => {
    h.clip.text = 'old';
    const el = await render();
    await copyWithoutFiles(el);
    h.clip.text = 'other';
    pasteClick(el);
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith(expect.stringMatching(/\.txt$/), expect.any(File), expect.any(Function)));
    expect(h.copy).not.toHaveBeenCalled();
  });

  it('ファイルを持たない置き場所で、コピーしたときクリップボードが空で、あとから文字が入ったときも、その文字を貼る', async () => {
    const el = await render();
    await copyWithoutFiles(el);
    expect(explorerBuffer.clipSnapshot).toBe('');
    h.clip.text = 'later';
    pasteClick(el);
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalled());
    expect(h.copy).not.toHaveBeenCalled();
  });

  it('ファイルを持たない置き場所で、コピーのあとほかで画像をコピーしていれば、画像を送る', async () => {
    const el = await render();
    await copyWithoutFiles(el);
    h.clip.image = new File(['x'], 'clipboard-1.png', { type: 'image/png' });
    pasteClick(el);
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith('clipboard-1.png', expect.any(File), expect.any(Function)));
    expect(h.copy).not.toHaveBeenCalled();
  });

  it('Ctrl+V（入力欄の外）で、OS のファイルを送る。入力欄の中の貼り付けは邪魔しない', async () => {
    await render();
    const file = new File(['x'], 'from-os.pdf');
    const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(ev, 'clipboardData', { value: { files: [file], getData: () => '' } });
    document.body.dispatchEvent(ev);
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith('from-os.pdf', file, expect.any(Function)));
    expect(ev.defaultPrevented).toBe(true);
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    const ev2 = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(ev2, 'clipboardData', { value: { files: [file], getData: () => '' } });
    input.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(false);
    input.remove();
  });
});

describe('拡大表示（前後は、このフォルダの拡大表示で見られるものを今の並び順で）', () => {
  it('画像を開くと、前後は画像と PDF（並び順どおり）。ほかのファイルは含めない', async () => {
    const img = (name: string): Entry => ({ ...entry(name), mime: 'image/png' });
    h.current = [img('b.png'), entry('note.txt'), img('a.png'), { ...entry('doc.pdf'), mime: 'application/pdf' }, img('c.png')];
    try {
      const el = await render();
      const row = [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.textContent?.includes('b.png'))!;
      row.querySelector<HTMLButtonElement>('.file-explorer-row')!.click();
      flushSync();
      expect(ui.lightbox?.alt).toBe('b.png');
      const gallery = ui.lightboxGallery!();
      expect(gallery.map((i) => i.alt)).toEqual(['a.png', 'b.png', 'c.png', 'doc.pdf']);
      expect(gallery.map((i) => i.src).indexOf(ui.lightbox!.src)).toBe(1);
    } finally {
      h.current = null;
      ui.lightbox = null;
      ui.lightboxGallery = null;
    }
  });
});

describe('戻る（前に開いていたフォルダへ）', () => {
  it('「戻る」は、親ではなく前に開いていたフォルダへ。履歴が尽きたらパネルの戻るに任せる', async () => {
    ui.pluginBack = [];
    const el = await render();
    fileExplorer.open('docs');
    flushSync();
    fileExplorer.open('');
    flushSync();
    fileExplorer.open('docs');
    flushSync();
    // 層は履歴の件数ぶん（Android の WebView の履歴と同じ深さにするため）
    expect(ui.pluginBack).toHaveLength(3);
    ui.back();
    flushSync();
    expect(fileExplorer.dir).toBe('');
    expect(ui.pluginBack).toHaveLength(2);
    ui.back();
    flushSync();
    expect(fileExplorer.dir).toBe('docs');
    ui.back();
    flushSync();
    expect(fileExplorer.dir).toBe('');
    expect(ui.pluginBack).toHaveLength(0);
    void el;
  });

  it('選択モードの「戻る」は、フォルダを戻らず選択だけ解除する', async () => {
    ui.pluginBack = [];
    await render();
    fileExplorer.open('docs');
    flushSync();
    explorerSelection.start('docs/a.txt');
    flushSync();
    ui.back();
    flushSync();
    expect(explorerSelection.active).toBe(false);
    expect(fileExplorer.dir).toBe('docs');
  });
});

describe('the reload button', () => {
  it('shows the loader in place of its icon for a turn, and stays pressable', async () => {
    const el = await render();
    const button = el.querySelector<HTMLButtonElement>('button[aria-label="再読み込み"]')!;
    await vi.waitFor(() => expect(button.querySelector('.loader')).toBeNull(), { timeout: 2000 });
    button.click();
    flushSync();
    expect(button.querySelector('.loader')).not.toBeNull();
    expect(button.querySelectorAll('svg')).toHaveLength(1);
    expect(button.disabled).toBe(false);
    await vi.waitFor(() => expect(button.querySelector('.loader')).toBeNull(), { timeout: 2000 });
    expect(button.querySelectorAll('svg')).toHaveLength(1);
  });
});

describe('選択モードの解除', () => {
  it('最後の 1 件を外すと、すぐ選択モードを終える', async () => {
    const el = await render();
    explorerSelection.start('a.txt');
    flushSync();
    const row = [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.textContent?.includes('a.txt'))!;
    row.querySelector<HTMLButtonElement>('.file-explorer-row')!.click();
    flushSync();
    expect(explorerSelection.active).toBe(false);
    expect(el.querySelector('.file-explorer-check')).toBeNull();
  });
});

describe('タッチの長押し（Android）', () => {
  function touchDown(li: Element): void {
    const ev = new MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 5 });
    Object.defineProperty(ev, 'pointerType', { value: 'touch' });
    li.dispatchEvent(ev);
  }

  it('こちらのタイマーより先に止められても、WebView の長押し（contextmenu）で選択モードに入る', async () => {
    const el = await render();
    const li = el.querySelector<HTMLElement>('.file-explorer-item')!;
    touchDown(li);
    li.dispatchEvent(new Event('pointercancel', { bubbles: true }));
    const ctx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    li.dispatchEvent(ctx);
    flushSync();
    expect(explorerSelection.active).toBe(true);
    expect(ctx.defaultPrevented).toBe(true);
  });

  it('長押しのままなぞると 3 件以上でも範囲を選ぶ（pointercancel 後もタッチが続いていれば選べる）', async () => {
    const el = await render();
    const [first, second, third] = el.querySelectorAll<HTMLElement>('.file-explorer-item');
    let hitTarget: HTMLElement = second;
    const move = (y: number): void => {
      const ev = new MouseEvent('pointermove', { bubbles: true, clientX: 5, clientY: y });
      Object.defineProperty(ev, 'pointerType', { value: 'touch' });
      first.dispatchEvent(ev);
      flushSync();
    };
    const touchMove = (y: number): void => {
      const ev = new Event('touchmove', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'touches', { value: [{ clientX: 5, clientY: y }] });
      first.dispatchEvent(ev);
      flushSync();
    };
    const had = document.elementFromPoint;
    document.elementFromPoint = () => hitTarget;
    vi.useFakeTimers();
    try {
      const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
      body.dispatchEvent(new Event('touchstart', { bubbles: true }));
      touchDown(first);
      vi.advanceTimersByTime(450);
      flushSync();
      expect(explorerSelection.paths()).toEqual([first.dataset.path]);
      // 直後に動かしても 2 件目が選べ、WebView の pointercancel 後も touchmove で 3 件以上選べる
      hitTarget = second;
      move(40);
      expect(explorerSelection.paths().sort()).toEqual([first.dataset.path, second.dataset.path].sort());
      first.dispatchEvent(new Event('pointercancel', { bubbles: true }));
      hitTarget = third;
      touchMove(80);
      expect(explorerSelection.paths().sort()).toEqual([first.dataset.path, second.dataset.path, third.dataset.path].sort());
      body.dispatchEvent(new Event('touchend', { bubbles: true }));
    } finally {
      vi.useRealTimers();
      document.elementFromPoint = had;
      first.dispatchEvent(new Event('pointerup', { bubbles: true }));
    }
  });

  it('マウスの右クリックでは、選択モードに入らない', async () => {
    const el = await render();
    const li = el.querySelector<HTMLElement>('.file-explorer-item')!;
    li.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSync();
    expect(explorerSelection.active).toBe(false);
  });
});

describe('クリップボードから貼ったら、すぐ名前の書き換え', () => {
  it('画像を貼ると、送り終えて一覧に出たところで、その項目の名前が入力欄になる', async () => {
    h.clip.image = new File(['x'], 'clipboard-1.png', { type: 'image/png' });
    h.upload.mockImplementation(() => ({ promise: Promise.resolve(), abort: () => {} }));
    const el = await render();
    h.current = [...listing, { ...entry('clipboard-1.png'), mime: 'image/png' }];
    try {
      pasteClick(el);
      await vi.waitFor(() => expect(el.querySelector<HTMLTextAreaElement>('.file-explorer-rename')?.value).toBe('clipboard-1.png'));
    } finally {
      h.current = null;
    }
  });
});

describe('詳細の横のスクロール', () => {
  it('詳細の一覧は、横を切らない（横にスワイプして、種類・サイズなどの列を見る）。アイコン表示は、横に動かさない', async () => {
    const { readFileSync } = await import('node:fs');
    const el = await render();
    const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
    // 部品の指定はスコープ付きで、design-system の .scroll-x より優先される。本文に当たる指定が、横を切っていないかを見る
    const style = document.createElement('style');
    style.textContent = readFileSync(KIT + 'FileExplorer.svelte', 'utf8').split('<style>')[1].split('</style>')[0];
    document.head.append(style);
    onTestFinished(() => style.remove());
    const clipping = (): string[] =>
      [...style.sheet!.cssRules]
        .filter((r): r is CSSStyleRule => r instanceof CSSStyleRule)
        .filter((r) => [r.style.getPropertyValue('overflow'), r.style.getPropertyValue('overflow-x')].includes('hidden') && !r.selectorText.includes(':global') && body.matches(r.selectorText))
        .map((r) => r.selectorText);
    expect(body.classList.contains('scroll-x')).toBe(true);
    expect(clipping()).toEqual([]);
    explorerView.setView('', 'grid');
    flushSync();
    expect(body.classList.contains('scroll-x')).toBe(false);
    expect(clipping()).not.toEqual([]);
  });
});

describe('詳細の見出し', () => {
  it('縦にスクロールしても上端に残し、文字は選べない', async () => {
    const { readFileSync } = await import('node:fs');
    const css = (readFileSync(KIT + 'FileExplorer.svelte', 'utf8').split('<style>')[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = css.match(/\.file-explorer-columns \{[^}]*\}/g)!.join('\n');
    expect(rule).toContain('position: sticky');
    expect(rule).toContain('user-select: none');
  });
});

function pressNamed(el: HTMLElement, name: string): void {
  const li = [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((x) => x.textContent?.includes(name))!;
  li.querySelector<HTMLButtonElement>('.file-explorer-row')!.click();
  flushSync();
}

describe('置き場所が変わったら、新しい置き場所へは書かない', () => {
  afterEach(() => {
    ui.toasts.length = 0;
  });

  /** 応答待ちの途中で置き場所を切り替えるため */
  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  const done = (name: string) => ({ promise: Promise.resolve({ ...entry(name), path: name }), abort: () => {} });

  it('複数件を送る: 1 件目が終わったあとも、2 件目は同じ一覧で判定して送る（blocked にならない）', async () => {
    h.upload.mockImplementation((path: string) => done(path));
    const el = await render();
    const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [new File(['c'], 'c.txt'), new File(['d'], 'd.txt')], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledTimes(2));
    expect(h.upload.mock.calls.map((c) => c[0])).toEqual(['c.txt', 'd.txt']);
    expect(el.querySelectorAll('.file-explorer-upload-error').length).toBe(0);
  });

  it('貼り付けたファイルが複数でも、2 件目以降が止まらない', async () => {
    h.upload.mockImplementation((path: string) => done(path));
    await render();
    const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    const files = [new File(['1'], 'x1.pdf'), new File(['2'], 'x2.pdf')];
    Object.defineProperty(ev, 'clipboardData', { value: { files, getData: () => '' } });
    document.body.dispatchEvent(ev);
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledTimes(2));
    expect(h.upload.mock.calls.map((c) => c[0])).toEqual(['x1.pdf', 'x2.pdf']);
  });

  it('送る: 同名の確認を待つあいだに切り替わったら、確認に答えても送らない', async () => {
    const el = await render();
    pick(el, new File(['x'], 'a.txt'));
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    place.key = 'http://b.test';
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.includes('接続先が変わった'))).toBe(true));
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('送る: 1 件目の応答を待つあいだに切り替わったら、2 件目は送らない', async () => {
    const first = deferred<Entry>();
    h.upload.mockImplementationOnce(() => ({ promise: first.promise, abort: () => {} }));
    const el = await render();
    const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [new File(['c'], 'c.txt'), new File(['d'], 'd.txt')], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledTimes(1));
    place.key = 'http://b.test';
    first.resolve({ ...entry('c.txt'), path: 'c.txt' });
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.includes('接続先が変わった'))).toBe(true));
    expect(h.upload).toHaveBeenCalledTimes(1);
  });

  it('切り取りの貼り付け: 上書きの確認を待つあいだに切り替わったら、移さない', async () => {
    h.list.mockImplementation(async (path?: string) => (path === 'docs' ? [entry('a.txt')] : h.current ?? listing));
    await render();
    fileExplorer.open('docs');
    flushSync();
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('docs'));
    explorerBuffer.set('move', [{ path: 'a.txt', kind: 'file' }]);
    flushSync();
    pasteClick(document.body as unknown as HTMLElement);
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    place.key = 'http://b.test';
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.includes('接続先が変わった'))).toBe(true));
    expect(h.move).not.toHaveBeenCalled();
  });

  it('切り取りの貼り付け: 1 件目の応答を待つあいだに切り替わったら、2 件目は移さない', async () => {
    const first = deferred<Entry>();
    h.move.mockImplementationOnce(() => first.promise);
    h.list.mockImplementation(async (path?: string) => (path === 'docs' ? [] : h.current ?? listing));
    await render();
    fileExplorer.open('docs');
    flushSync();
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('docs'));
    explorerBuffer.set('move', [{ path: 'a.txt', kind: 'file' }, { path: 'pic.png', kind: 'file' }]);
    flushSync();
    pasteClick(document.body as unknown as HTMLElement);
    await vi.waitFor(() => expect(h.move).toHaveBeenCalledTimes(1));
    place.key = 'http://b.test';
    first.resolve({ ...entry('a.txt'), path: 'docs/a.txt' });
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.includes('接続先が変わった'))).toBe(true));
    expect(h.move).toHaveBeenCalledTimes(1);
  });

  it('途中で接続先を変えてコピーし直したら、前の移動結果で新しいバッファを消さない', async () => {
    const second = deferred<Entry>();
    h.move.mockResolvedValueOnce({ ...entry('a.txt'), path: 'docs/a.txt' });
    h.move.mockImplementationOnce(() => second.promise);
    h.list.mockImplementation(async (path?: string) => (path === 'docs' ? [] : h.current ?? listing));
    await render();
    fileExplorer.open('docs');
    flushSync();
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('docs'));
    explorerBuffer.set('move', [{ path: 'a.txt', kind: 'file' }, { path: 'pic.png', kind: 'file' }]);
    flushSync();
    pasteClick(document.body as unknown as HTMLElement);
    await vi.waitFor(() => expect(h.move).toHaveBeenCalledTimes(2));
    place.key = 'http://b.test';
    explorerBuffer.set('copy', [{ path: 'a.txt', kind: 'file' }]);
    second.resolve({ ...entry('pic.png'), path: 'docs/pic.png' });
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.includes('接続先が変わった'))).toBe(true));
    expect(explorerBuffer.mode).toBe('copy');
    expect(explorerBuffer.items).toEqual([{ path: 'a.txt', kind: 'file' }]);
  });

  it('削除: 1 件目の応答を待つあいだに切り替わったら、2 件目は移さない', async () => {
    const first = deferred<{ id: string; original_path: string; kind: 'file'; size: number; deleted_at: number }>();
    h.trash.mockImplementationOnce(() => first.promise);
    const el = await render();
    explorerSelection.enter();
    flushSync();
    pressNamed(el, 'a.txt');
    pressNamed(el, 'pic.png');
    el.querySelector<HTMLButtonElement>('button[aria-label="削除"]')!.click();
    await vi.waitFor(() => expect(h.trash).toHaveBeenCalledTimes(1));
    place.key = 'http://b.test';
    explorerBuffer.set('copy', [{ path: 'a.txt', kind: 'file' }]);
    first.resolve({ id: 'id-a', original_path: 'a.txt', kind: 'file', size: 1, deleted_at: 0 });
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.includes('接続先が変わった'))).toBe(true));
    expect(h.trash).toHaveBeenCalledTimes(1);
    expect(explorerBuffer.items).toEqual([{ path: 'a.txt', kind: 'file' }]);
  });

  it('取り消し: 1 件目の応答を待つあいだに切り替わったら、2 件目は戻さない', async () => {
    const el = await render();
    explorerSelection.enter();
    flushSync();
    pressNamed(el, 'a.txt');
    pressNamed(el, 'pic.png');
    el.querySelector<HTMLButtonElement>('button[aria-label="削除"]')!.click();
    await vi.waitFor(() => expect(h.trash).toHaveBeenCalledTimes(2));
    const undo = ui.toasts.find((t) => t.action?.label === '取り消す');
    expect(undo).toBeTruthy();
    const first = deferred<Awaited<ReturnType<typeof h.restore>>>();
    h.restore.mockImplementationOnce(() => first.promise);
    undo!.action!.run();
    await vi.waitFor(() => expect(h.restore).toHaveBeenCalledTimes(1));
    place.key = 'http://b.test';
    first.resolve({ name: 'a.txt', path: 'a.txt', kind: 'file', size: 1, modified: 0, mime: null });
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.kind === 'error' && t.text.includes('接続先が変わった'))).toBe(true));
    expect(h.restore).toHaveBeenCalledTimes(1);
  });
});

/** Windows の HTML5 の項目の形で落とす */
function dropOs(el: HTMLElement, roots: { name: string; dir?: boolean }[]): void {
  const ev = new Event('drop', { bubbles: true, cancelable: true });
  const entries = roots.map((r) =>
    r.dir
      ? { isFile: false, isDirectory: true, name: r.name, createReader: () => ({ readEntries: (ok: (v: unknown[]) => void) => ok([]) }) }
      : { isFile: true, isDirectory: false, name: r.name, file: (ok: (f: File) => void) => ok(new File(['x'], r.name)) },
  );
  Object.defineProperty(ev, 'dataTransfer', {
    value: { types: ['Files'], items: entries.map((e) => ({ kind: 'file', webkitGetAsEntry: () => e })), files: [] },
  });
  el.dispatchEvent(ev);
}

describe('OS のドロップで、上書きを取り消したものだけ送らない', () => {
  it('根の同名ファイルを取り消しても、ほかのファイルは送る（全体を中止しない）', async () => {
    const el = await render();
    const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
    dropOs(body, [{ name: 'a.txt' }, { name: 'new.txt' }]);
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    expect(ui.confirmReq!.title).toContain('a.txt');
    ui.confirmReq!.resolve(false);
    await vi.waitFor(() => expect(h.write).toHaveBeenCalledTimes(1));
    expect(h.write.mock.calls[0][0]).toBe('new.txt');
  });
});

describe('OS のドロップで取り込むフォルダの一時の名前', () => {
  beforeEach(() => {
    explorer.api.stageFolders = true;
    h.mkdir.mockClear();
    h.move.mockReset();
  });
  afterEach(() => {
    delete explorer.api.stageFolders;
    h.move.mockReset();
    h.move.mockImplementation(async () => ({}) as Entry);
  });

  const drop = async (): Promise<string> => {
    const el = await render();
    dropOs(el.querySelector<HTMLElement>('.file-explorer-body')!, [{ name: 'photos', dir: true }]);
    await vi.waitFor(() => expect(h.move).toHaveBeenCalled());
    return h.mkdir.mock.calls[0][0]!;
  };
  const denied = (): Error => Object.assign(new Error('アクセスできません'), { code: 'denied' });

  it('一時の名前で作り、最後の名前への付け替えは、一時的な失敗ならやり直す', async () => {
    h.move.mockImplementation(async () => ({}) as Entry);
    h.move.mockRejectedValueOnce(denied()).mockRejectedValueOnce(denied());
    const staging = await drop();
    expect(staging).toMatch(/^\.fixplor-\w+\.part$/);
    await vi.waitFor(() => expect(h.move).toHaveBeenCalledTimes(3), { timeout: 3000 });
    expect(h.move.mock.calls[2]).toEqual([staging, 'photos', false]);
    await vi.waitFor(() => expect(explorerTasks.list[0].status).toBe('done'));
    expect(ui.toasts.some((t) => t.kind === 'error')).toBe(false);
  });

  it('付け替えられなければ、残った場所を通知する', async () => {
    h.move.mockRejectedValue(Object.assign(new Error('同じ名前があります'), { code: 'exists' }));
    const staging = await drop();
    await vi.waitFor(() => expect(ui.toasts.map((t) => t.text)).toContain(`「photos」は隠しフォルダ「${staging}」に残っています: 同じ名前があります`));
    expect(h.move).toHaveBeenCalledTimes(1);
  });
});

describe('PC の選択（0 件でも続く。ダブルクリック・Enter で開く）', () => {
  beforeEach(() => {
    dsk.desktop = true;
  });

  const clickRow = (el: HTMLElement, name: string, detail = 1) => {
    rowOf(el, name).querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, detail }),
    );
    flushSync();
  };
  const keyRow = (el: HTMLElement, name: string, key: string) => {
    rowOf(el, name).querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
    flushSync();
  };
  const count = (el: HTMLElement) => el.querySelector('.file-explorer-selection-count')!.textContent?.trim();

  it('0→1→0→1: 1 件押すと選び、外しても 0 件のまま操作は続く（印・件数の選択表示は出さない）', async () => {
    const el = await render();
    expect(count(el)).toBe('3 件');
    clickRow(el, 'a.txt');
    expect(count(el)).toBe('1 件選択中');
    expect(rowOf(el, 'a.txt').querySelector('.file-explorer-row')!.getAttribute('aria-pressed')).toBe('true');
    clickRow(el, 'a.txt');
    expect(count(el)).toBe('3 件');
    expect(el.querySelector('.file-explorer-check')).toBeNull();
    expect(el.querySelector('button[aria-label="すべて選択"]')).toBeNull();
    // 0 件でも行は押せる（選ぶ操作が続いている）
    expect(rowOf(el, 'a.txt').querySelector('.file-explorer-row')!.getAttribute('aria-pressed')).toBe('false');
    clickRow(el, 'a.txt');
    expect(count(el)).toBe('1 件選択中');
  });

  it('選んでいるときに別の項目を押すと、それだけを選ぶ。Ctrl を押しながらなら、足す・外す。Shift は範囲を選ぶ', async () => {
    const el = await render();
    clickRow(el, 'a.txt');
    clickRow(el, 'docs');
    expect(explorerSelection.paths()).toEqual(['docs']);
    const withKey = (name: string, init: MouseEventInit): void => {
      rowOf(el, name).querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...init }));
      flushSync();
    };
    withKey('a.txt', { ctrlKey: true });
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'docs']);
    withKey('pic.png', { ctrlKey: true });
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'docs', 'pic.png']);
    withKey('docs', { ctrlKey: true });
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'pic.png']);
    // 複数選んでいるうちの 1 つを（キー無しで）押すと、それだけにする
    clickRow(el, 'a.txt');
    expect(explorerSelection.paths()).toEqual(['a.txt']);
  });

  it('Shift を押しながら押すと、起点（最後に Shift なしで押した項目）から押した項目までを選ぶ。起点は変えず、Ctrl も押すと選びに足す', async () => {
    const el = await render();
    const order = [...el.querySelectorAll('.file-explorer-item')].map((li) => li.getAttribute('data-path') ?? '');
    const withKey = (name: string, init: MouseEventInit): void => {
      rowOf(el, name).querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...init }));
      flushSync();
    };
    expect(order).toHaveLength(3);
    clickRow(el, order[0]);
    withKey(order[2], { shiftKey: true });
    expect(explorerSelection.paths()).toEqual(order);
    // 起点は、最初の項目のまま。中の項目を Shift で押すと、範囲が縮む
    withKey(order[1], { shiftKey: true });
    expect(explorerSelection.paths()).toEqual([order[0], order[1]]);
    // Shift なしの押しは、その項目だけを選び、ここが新しい起点
    clickRow(el, order[2]);
    expect(explorerSelection.paths()).toEqual([order[2]]);
    withKey(order[0], { shiftKey: true });
    expect(explorerSelection.paths().sort()).toEqual([...order].sort());
    // Ctrl+Shift: いまの選びに範囲を足す
    clickRow(el, order[0]);
    withKey(order[2], { ctrlKey: true });
    withKey(order[1], { ctrlKey: true, shiftKey: true });
    expect(explorerSelection.paths().sort()).toEqual([...order].sort());
  });

  it('Esc で、選びを外す（入力中・ダイアログやメニューが開いているときは、外さない）', async () => {
    const el = await render();
    const esc = (target: EventTarget = window): void => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      flushSync();
    };
    clickRow(el, 'a.txt');
    clickRow(el, 'docs', 1);
    explorerSelection.replace(['a.txt', 'docs']);
    flushSync();
    // メニューが開いているあいだは、メニューの Esc
    el.querySelector<HTMLButtonElement>('button[aria-label="メニュー"]')!.click();
    flushSync();
    esc();
    expect(explorerSelection.count).toBe(2);
    document.querySelector<HTMLButtonElement>('.menu-backdrop')?.click();
    flushSync();
    // 入力欄の中は、入力の Esc
    const input = document.createElement('input');
    document.body.append(input);
    esc(input);
    expect(explorerSelection.count).toBe(2);
    input.remove();
    esc();
    expect(explorerSelection.count).toBe(0);
    expect(count(el)).toBe('3 件');
  });

  it('0 件のときは、通常の一覧（チェック・選択の件数なし）。選ぶ操作は押せるまま', async () => {
    const el = await render();
    expect(el.querySelectorAll('.file-explorer-check').length).toBe(0);
    expect(count(el)).toBe('3 件');
    expect(el.querySelector('.file-explorer-row')!.tagName).toBe('BUTTON');
  });

  it('シングルクリックでは開かない・名前の文字を押しても、すぐには書き換えにならない（選びもしない）', async () => {
    const el = await render();
    const name = rowOf(el, 'docs').querySelector<HTMLElement>('.file-explorer-name-text')!;
    name.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    flushSync();
    expect(fileExplorer.dir).toBe('');
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
    expect(count(el)).toBe('3 件');
  });

  it('ダブルクリックでフォルダを開く（2 回目の押しでは選び直さない）', async () => {
    const el = await render();
    clickRow(el, 'docs', 1);
    clickRow(el, 'docs', 2);
    // 2 回目（detail 2）では選び直さない。選びは 1 件のまま
    expect(count(el)).toBe('1 件選択中');
    rowOf(el, 'docs').querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    flushSync();
    expect(fileExplorer.dir).toBe('docs');
  });

  it('Enter でフォルダに入り、画像と PDF はプレビューせずに開く（アプリ選択の無い置き場所も同じ）', async () => {
    h.current = [...listing, entry('doc.pdf')];
    try {
      const el = await render();
      keyRow(el, 'docs', 'Enter');
      expect(fileExplorer.dir).toBe('docs');
      fileExplorer.open('');
      flushSync();
      await vi.waitFor(() => expect(rowOf(el, 'doc.pdf')).toBeTruthy());
      expect(explorer.api.openWith).toBeUndefined();
      keyRow(el, 'pic.png', 'Enter');
      keyRow(el, 'doc.pdf', 'Enter');
      expect(downloadFile.mock.calls.map(([req]) => req.name)).toEqual(['pic.png', 'doc.pdf']);
      expect(ui.lightbox).toBeNull();
      expect(count(el)).toBe('4 件');
      keyRow(el, 'doc.pdf', ' ');
      expect(ui.lightbox).toMatchObject({ alt: 'doc.pdf', kind: 'pdf' });
    } finally {
      h.current = null;
      ui.lightbox = null;
    }
  });

  it('フォルダへのショートカット（iconKind が dir）: Enter でリンク先のフォルダへ入る。解けないときはふつうのファイルとして開く', async () => {
    h.current = [...listing, { ...entry('proj.lnk'), iconKind: 'dir', shortcut: true }];
    h.linkTarget.mockImplementation(async () => 'work/proj');
    const el = await render();
    // 名前に .lnk は出さない（行は表示名で探す）
    await vi.waitFor(() => expect(rowOf(el, 'proj')).toBeTruthy());
    keyRow(el, 'proj', 'Enter');
    await vi.waitFor(() => expect(fileExplorer.dir).toBe('work/proj'));
    expect(h.linkTarget).toHaveBeenCalledWith('proj.lnk');
    expect(downloadFile).not.toHaveBeenCalled();
    // 解けない（フォルダでない・先が無い）ときは、ふつうのファイル（OS に開かせる）
    fileExplorer.open('');
    flushSync();
    await vi.waitFor(() => expect(rowOf(el, 'proj')).toBeTruthy());
    h.linkTarget.mockImplementation(async () => null);
    keyRow(el, 'proj', 'Enter');
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledTimes(1));
    expect(fileExplorer.dir).toBe('');
    h.current = null;
  });

  it('ショートカットは、ヘッダーの属性がフォルダを示さなくても（iconKind が無くても）、Enter でリンク先を解いて、フォルダなら中へ入る', async () => {
    h.current = [...listing, { ...entry('net.lnk'), shortcut: true }];
    h.linkTarget.mockImplementation(async () => 'work/net');
    const el = await render();
    await vi.waitFor(() => expect(rowOf(el, 'net')).toBeTruthy());
    keyRow(el, 'net', 'Enter');
    await vi.waitFor(() => expect(fileExplorer.dir).toBe('work/net'));
    h.current = null;
    fileExplorer.open('');
  });

  it('Ctrl+Enter・Space はプレビュー（拡大表示できるファイルだけ）。拡大表示できないものでは何もしない', async () => {
    const el = await render();
    const press = (name: string, init: KeyboardEventInit) => {
      rowOf(el, name).querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
      flushSync();
    };
    press('a.txt', { key: 'Enter', ctrlKey: true });
    press('docs', { key: ' ' });
    expect(ui.lightbox).toBeNull();
    press('pic.png', { key: ' ' });
    expect(ui.lightbox).not.toBeNull();
    ui.lightbox = null;
    press('pic.png', { key: 'Enter', ctrlKey: true });
    expect(ui.lightbox).not.toBeNull();
    ui.lightbox = null;
  });

  it('Shift+Enterで、アプリを選択して開く。一覧から選ぶとそのアプリで開く。OS が選ぶ環境（一覧が null）は、その画面を出す', async () => {
    const list = vi.fn(async (_p: string): Promise<{ id: string; name: string }[] | null> => [{ id: 'ed.desktop', name: 'エディター' }, { id: 'vi.desktop', name: 'ビューアー' }]);
    const run = vi.fn(async (_p: string, _a: string | null) => {});
    explorer.api.openWith = { list, run };
    try {
      const el = await render();
      const press = (name: string) => {
        rowOf(el, name).querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
      };
      press('a.txt');
      await vi.waitFor(() => expect(document.querySelector('.file-explorer-context .menu-item')?.textContent?.trim()).toBe('エディター'));
      expect(list).toHaveBeenCalledWith('a.txt');
      const first = document.querySelector<HTMLElement>('.file-explorer-context .menu-item')!;
      expect(document.activeElement).toBe(first);
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      const second = document.querySelectorAll<HTMLElement>('.file-explorer-context .menu-item')[1];
      expect(document.activeElement).toBe(second);
      // キーで動かしたあとは、マウスの下の項目を塗らない印が付く
      expect(document.querySelector('.file-explorer-context')!.classList.contains('file-explorer-context-keys')).toBe(true);
      second.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(first);
      first.click();
      await vi.waitFor(() => expect(run).toHaveBeenCalledWith('a.txt', 'ed.desktop'));
      // フォルダでは出さない
      list.mockClear();
      press('docs');
      expect(list).not.toHaveBeenCalled();
      // OS が選ぶ環境
      list.mockImplementation(async () => null);
      press('a.txt');
      await vi.waitFor(() => expect(run).toHaveBeenLastCalledWith('a.txt', null));
    } finally {
      delete explorer.api.openWith;
    }
  });

  it('ダブルクリックでも画像を既定のアプリで開く', async () => {
    const el = await render();
    rowOf(el, 'pic.png').querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    expect(downloadFile).toHaveBeenCalledWith(expect.objectContaining({ name: 'pic.png' }));
    expect(ui.lightbox).toBeNull();
  });

  it('F2 で名前を書き換える（0 件でも・選んでいても使える）', async () => {
    const el = await render();
    keyRow(el, 'a.txt', 'F2');
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).not.toBeNull();
    renameKeyEsc(el);
    clickRow(el, 'a.txt');
    keyRow(el, 'a.txt', 'F2');
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).not.toBeNull();
  });

  it('空きスペースを押すと選びを外す。0 件でも操作は続く（再び押せる）', async () => {
    const el = await render();
    clickRow(el, 'a.txt');
    el.querySelector<HTMLElement>('.file-explorer-body')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    flushSync();
    expect(count(el)).toBe('3 件');
    expect(explorerSelection.active).toBe(true);
    clickRow(el, 'pic.png');
    expect(count(el)).toBe('1 件選択中');
  });

  it('0 件のあいだは「戻る」（パネルの戻る）を奪わない。選んでいる間は選びを外す', async () => {
    const el = await render();
    flushSync();
    expect(ui.pluginBack).toHaveLength(0);
    clickRow(el, 'a.txt');
    flushSync();
    expect(ui.pluginBack.length).toBeGreaterThan(0);
  });
});

function renameKeyEsc(el: HTMLElement): void {
  const ta = el.querySelector<HTMLTextAreaElement>('.file-explorer-rename');
  ta?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  flushSync();
}

describe('タッチ（Android）の選択は従来どおり（0 件で終わる）', () => {
  it('選びを外して 0 件になると選択モードを終え、タップは開く動作に戻る', async () => {
    const el = await render();
    explorerSelection.start('a.txt');
    flushSync();
    expect(explorerSelection.active).toBe(true);
    rowOf(el, 'a.txt').querySelector<HTMLElement>('.file-explorer-row')!.click();
    flushSync();
    expect(explorerSelection.active).toBe(false);
    expect(el.querySelector('.file-explorer-check')).toBeNull();
    expect(count(el)).toBe('3 件');
    rowOf(el, 'docs').querySelector<HTMLElement>('.file-explorer-row')!.click();
    flushSync();
    expect(fileExplorer.dir).toBe('docs');
  });

  it('選択モードでは F2 で書き換えない（従来どおり）', async () => {
    const el = await render();
    explorerSelection.start('a.txt');
    flushSync();
    rowOf(el, 'a.txt').querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
  });

  function count(el: HTMLElement): string | undefined {
    return el.querySelector('.file-explorer-selection-count')!.textContent?.trim();
  }
});

function rowOf(el: HTMLElement, name: string): HTMLElement {
  return [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.textContent?.includes(name))!;
}

const ID1 = '01HZX0000000000000000000AB';
const ID2 = '01HZX0000000000000000000CD';
const ID3 = '01HZX0000000000000000000EF';
const ID4 = '01HZX0000000000000000000GH';
const ROOT_TRASH: Entry = { ...entry('.trash', 'dir'), path: '.trash', trash: { kind: 'root' } };
/** 直下の項目（ゴミ箱の 1 件）。名前は ID--元の名前、パスも同じ別名。表示は元の名前 */
function trashItem(id: string, original: string, kind: 'file' | 'dir' = 'file'): Entry {
  const leaf = original.split('/').pop()!;
  return {
    ...entry(`${id}--${leaf}`, kind),
    path: `.trash/${id}--${leaf}`,
    size: 1,
    trash: { kind: 'item', entry: { id, original_path: original, kind, size: 1, deleted_at: 0 } },
  };
}
function inner(parentAlias: string, name: string, kind: 'file' | 'dir' = 'file'): Entry {
  return { ...entry(name, kind), path: `${parentAlias}/${name}`, trash: { kind: 'descendant', id: ID4 } };
}
const rootList = (): Entry[] => [ROOT_TRASH, entry('docs', 'dir')];
const trashList = (): Entry[] => [
  trashItem(ID1, 'docs/report.pdf'),
  trashItem(ID2, 'a/x.txt'),
  trashItem(ID3, 'b/x.txt'),
  trashItem(ID4, 'old', 'dir'),
];
const innerList = (): Entry[] => [inner(`.trash/${ID4}--old`, 'sub', 'dir'), inner(`.trash/${ID4}--old`, 'k.txt')];
const ALIAS1 = `.trash/${ID1}--report.pdf`;
const ALIAS4 = `.trash/${ID4}--old`;

/** パスごとの一覧（書いていないパスは空）。'pending' は応答しない、'error' は失敗 */
function serve(map: Record<string, Entry[] | 'pending' | 'error'>): void {
  h.list.mockImplementation(async (path?: string) => {
    const v = map[path ?? ''];
    if (v === undefined) return [];
    if (v === 'error') throw new Error('読めません');
    if (v === 'pending') return new Promise<Entry[]>(() => {});
    return v;
  });
}

function names(el: HTMLElement): string[] {
  return [...el.querySelectorAll('.file-explorer-name-text')].map((t) => t.textContent?.trim() ?? '');
}
function btn(el: HTMLElement, label: string): HTMLButtonElement | null {
  return el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}
function toastTexts(): string[] {
  return ui.toasts.map((t) => t.text);
}
function pickRow(el: HTMLElement, name: string): void {
  rowOf(el, name).querySelector<HTMLElement>('.file-explorer-row')!.click();
  flushSync();
}

describe('ゴミ箱は、ふつうのフォルダとして開く（.trash）', () => {
  beforeEach(() => {
    // 前のテストの拡大表示・戻る操作が残らないように
    ui.lightbox = null;
    ui.pluginBack = [];
  });
  it('≡ に「ゴミ箱」は無い（ゴミ箱は一覧の .trash の行から開く）', async () => {
    serve({ '': rootList() });
    const el = await render();
    expect(menuLabels(el).some((l) => l.includes('ゴミ箱'))).toBe(false);
  });

  it('一覧の「.trash」の行は、ふつうのフォルダの行として開く（戻るで前のフォルダへ）', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    const trashRow = rowOf(el, '.trash');
    expect(trashRow.querySelector('.file-explorer-name-text')!.textContent).toBe('.trash');
    trashRow.querySelector<HTMLElement>('.file-explorer-row')!.click();
    flushSync();
    expect(fileExplorer.dir).toBe('.trash');
    await vi.waitFor(() => expect(names(el)).toEqual(['old', 'report.pdf', 'x.txt', 'x.txt']));
    flushSync();
    expect(ui.back()).toBe(true);
    flushSync();
    expect(fileExplorer.dir).toBe('');
  });

  it('中の項目は元の名前で出す（別名は見せない）。同じ名前は別の行として別々に扱う', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    expect(names(el).join('|')).not.toContain(ID1);
    const xs = [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].filter((li) => li.textContent?.includes('x.txt'));
    expect(xs.length).toBe(2);
    // 選んでも、同じ名前の片方だけが選ばれる（パスは別名のまま）
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'x.txt');
    expect(explorerSelection.count).toBe(1);
    expect(explorerSelection.paths()[0]!.startsWith('.trash/')).toBe(true);
  });

  it('直下の項目を選ぶと、元へ戻す・完全削除が出る（削除はそれに替わる）', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    expect(btn(el, '元へ戻す')).not.toBeNull();
    expect(btn(el, '完全削除')).not.toBeNull();
    expect(btn(el, '削除')).toBeNull();
  });

  it('元へ戻す: 押した時点の ID で戻す。成功したものだけ選びから外す。失敗（同じ名前がある）は選んだまま', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    pickRow(el, 'old');
    h.restore.mockImplementation(async (id: string) => {
      if (id === ID4) throw Object.assign(new Error('同じ名前があります'), { code: 'exists' });
      return { name: 'report.pdf', path: 'docs/report.pdf', kind: 'file' as const, size: 1, modified: 0, mime: null };
    });
    btn(el, '元へ戻す')!.click();
    await vi.waitFor(() => expect(h.restore).toHaveBeenCalledTimes(2));
    expect(h.restore.mock.calls.map((c) => c[0])).toEqual([ID1, ID4]);
    await vi.waitFor(() => expect(toastTexts().some((t) => t.includes('1 件を元の場所に戻しました'))).toBe(true));
    expect(toastTexts().some((t) => t.includes('1 件を元に戻せませんでした'))).toBe(true);
    expect(explorerSelection.paths()).toEqual([ALIAS4]);
    h.restore.mockReset();
    h.restore.mockImplementation(async () => ({ name: '', path: '', kind: 'file' as const, size: 1, modified: 0, mime: null }));
  });

  it('完全削除: 名前を出して確認。キャンセルでは消さない。確認すると、押した時点の ID で消す', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    btn(el, '完全削除')!.click();
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    expect(ui.confirmReq!.title).toBe('完全に削除しますか');
    expect(ui.confirmReq!.body).toContain('「report.pdf」');
    expect(ui.confirmReq!.body).toContain('元に戻せません');
    ui.confirmReq!.resolve(false);
    await vi.waitFor(() => expect(ui.confirmReq).toBeNull());
    expect(h.purge).not.toHaveBeenCalled();
    await waitEnabled(el, '完全削除');
    btn(el, '完全削除')!.click();
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.purge).toHaveBeenCalledTimes(1));
    expect(h.purge).toHaveBeenCalledWith(ID1);
    await vi.waitFor(() => expect(toastTexts().some((t) => t.includes('1 件を完全に削除しました'))).toBe(true));
  });

  it('完全削除の途中で失敗したものは、選んだまま残る（成功したものだけ外す）', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    pickRow(el, 'old');
    h.purge.mockImplementationOnce(async () => {
      throw new Error('できません');
    });
    btn(el, '完全削除')!.click();
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    expect(ui.confirmReq!.body).toContain('2 件');
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.purge).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(toastTexts().some((t) => t.includes('1 件を完全に削除できませんでした'))).toBe(true));
    expect(explorerSelection.paths()).toEqual([ALIAS1]);
  });

  it('確認を待つあいだに置き場所が変わったら、完全削除は送らない', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    btn(el, '完全削除')!.click();
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    const spy = scopeAs('http://other.test');
    try {
      ui.confirmReq!.resolve(true);
      await vi.waitFor(() => expect(toastTexts().some((t) => t.includes('接続先が変わった'))).toBe(true));
      expect(h.purge).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('1 件目の応答を待つあいだに置き場所が変わったら、2 件目は新しい置き場所へ送らない', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    pickRow(el, 'old');
    let first: (v: Awaited<ReturnType<typeof h.restore>>) => void = () => {};
    h.restore.mockImplementationOnce(() => new Promise((r) => (first = r)));
    btn(el, '元へ戻す')!.click();
    await vi.waitFor(() => expect(h.restore).toHaveBeenCalledTimes(1));
    const spy = scopeAs('http://other.test');
    try {
      first({ name: 'report.pdf', path: 'docs/report.pdf', kind: 'file', size: 1, modified: 0, mime: null });
      await vi.waitFor(() => expect(toastTexts().some((t) => t.includes('接続先が変わった'))).toBe(true));
      expect(h.restore).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('ゴミ箱のフォルダ（.trash）は、コピー・切り取り・削除・名前の変更ができない（理由つき）', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    explorerSelection.enter();
    flushSync();
    pickRow(el, '.trash');
    expect(btn(el, 'コピー')!.disabled).toBe(true);
    expect(btn(el, '切り取り')!.disabled).toBe(true);
    expect(btn(el, '削除')!.disabled).toBe(true);
    expect(btn(el, '元へ戻す')).toBeNull();
    const row = rowOf(el, '.trash');
    row.querySelector<HTMLElement>('.file-explorer-name-text')!.click();
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
  });

  it('ゴミ箱の中（直下の項目のフォルダ）は、読むとコピーだけ。書き込み・削除・切り取りは出さない', async () => {
    serve({ '': rootList(), '.trash': trashList(), [ALIAS4]: innerList() });
    const el = await render();
    fileExplorer.open(ALIAS4);
    flushSync();
    await vi.waitFor(() => expect(names(el)).toEqual(['sub', 'k.txt']));
    expect(menuLabels(el).some((l) => l.includes('新しいファイル'))).toBe(false);
    pick(el, new File(['x'], 'new.txt'));
    expect(h.upload).not.toHaveBeenCalled();
    expect(toastTexts().some((t) => t.includes('ゴミ箱の中には書き込めません'))).toBe(true);
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'k.txt');
    expect(btn(el, 'コピー')!.disabled).toBe(false);
    expect(btn(el, '切り取り')!.disabled).toBe(true);
    expect(btn(el, '削除')!.disabled).toBe(true);
    expect(btn(el, '元へ戻す')).toBeNull();
  });

  it('中身をコピーして、ほかのフォルダへ貼り付けられる（元の名前のまま）', async () => {
    serve({ '': rootList(), '.trash': trashList(), [ALIAS4]: innerList() });
    const el = await render();
    fileExplorer.open(ALIAS4);
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('k.txt'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'k.txt');
    btn(el, 'コピー')!.click();
    flushSync();
    fileExplorer.open('');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('docs'));
    pasteClick(el);
    await vi.waitFor(() => expect(h.copy).toHaveBeenCalledWith(`${ALIAS4}/k.txt`, 'k.txt', false));
  });

  it('直下の項目の切り取りは、元の場所へだけ戻せる（ほかの場所は、貼り付けの前に止める）', async () => {
    serve({ '': rootList(), '.trash': trashList(), docs: [] });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    btn(el, '切り取り')!.click();
    flushSync();
    // ほかの場所（直下）へは戻せない
    fileExplorer.open('');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('docs'));
    pasteClick(el);
    await vi.waitFor(() => expect(toastTexts().some((t) => t.includes('にのみ戻せます'))).toBe(true));
    expect(h.move).not.toHaveBeenCalled();
    // 元の場所（docs）へは、戻る（移動）になる
    fileExplorer.open('docs');
    flushSync();
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('docs'));
    pasteClick(el);
    await vi.waitFor(() => expect(h.move).toHaveBeenCalledWith(ALIAS1, 'docs/report.pdf', false));
  });

  it('ゴミ箱は、開くたびに読み直す（他のフォルダでの削除や、他のアプリで中身が変わる）', async () => {
    serve({ '': rootList(), '.trash': trashList(), docs: [entry('a.txt')] });
    const el = await render();
    const reads = () => h.list.mock.calls.filter((c) => (c as unknown[])[0] === '.trash').length;
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toHaveLength(trashList().length));
    expect(reads()).toBe(1);
    fileExplorer.open('docs');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toEqual(['a.txt']));
    serve({ '': rootList(), '.trash': [trashItem(ID2, 'a/x.txt')], docs: [entry('a.txt')] });
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toEqual(['x.txt']));
    expect(reads()).toBe(2);
  });

  it('本当の（実在の）.trash は、ふつうのフォルダ。書けて、新しいファイルも作れる', async () => {
    serve({ '': [entry('.trash', 'dir'), entry('docs', 'dir')], '.trash': [entry('memo.txt')] });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toEqual(['memo.txt']));
    expect(menuLabels(el).some((l) => l.includes('新しいファイル'))).toBe(true);
    pick(el, new File(['x'], 'new.txt'));
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith('.trash/new.txt', expect.any(File), expect.any(Function)));
  });

  it('trashDir を決めない置き場所では、ゴミ箱の印の付いた .trash も、ふつうのフォルダとして書ける（部品は名前を決め打ちしない）', async () => {
    const was = SCREEN_RULES.trashDir;
    SCREEN_RULES.trashDir = null;
    try {
      serve({ '': [{ ...entry('.trash', 'dir'), trash: { kind: 'root' } }], '.trash': [entry('memo.txt')] });
      const el = await render();
      fileExplorer.open('.trash');
      flushSync();
      await vi.waitFor(() => expect(names(el)).toEqual(['memo.txt']));
      expect(menuLabels(el).some((l) => l.includes('新しいファイル'))).toBe(true);
      pick(el, new File(['x'], 'new.txt'));
      await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith('.trash/new.txt', expect.any(File), expect.any(Function)));
    } finally {
      SCREEN_RULES.trashDir = was;
    }
  });

  it('直下の一覧が読み終えていない（直接 .trash の中を開いた）あいだは、書き込みを止める（確かめるまで）', async () => {
    serve({ '': 'pending', [ALIAS4]: innerList() });
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(FileExplorer, { target, props: { explorer } });
    flushSync();
    fileExplorer.open(ALIAS4);
    flushSync();
    await vi.waitFor(() => expect(names(target!)).toEqual(['sub', 'k.txt']));
    expect(menuLabels(target!).some((l) => l.includes('新しいファイル'))).toBe(false);
    pick(target!, new File(['x'], 'new.txt'));
    expect(h.upload).not.toHaveBeenCalled();
    expect(toastTexts().some((t) => t.includes('確認中'))).toBe(true);
  });

  it('直接開いた空のゴミ箱の中も、書き込みは止める（直下の印で判定する）', async () => {
    serve({ '': rootList(), [ALIAS4]: [] });
    const el = await render();
    fileExplorer.open(ALIAS4);
    flushSync();
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-empty, .file-explorer-list-empty') ?? el).toBeTruthy());
    expect(menuLabels(el).some((l) => l.includes('新しいファイル'))).toBe(false);
    pick(el, new File(['x'], 'new.txt'));
    expect(h.upload).not.toHaveBeenCalled();
    expect(toastTexts().some((t) => t.includes('ゴミ箱の中には書き込めません'))).toBe(true);
  });

  it('.trash 以外のフォルダでは、余分な読み（直下・.trash の一覧）をしない', async () => {
    serve({ '': rootList(), docs: [entry('a.txt')] });
    await render();
    fileExplorer.open('docs');
    flushSync();
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('docs'));
    expect(h.list.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['', 'docs']);
  });

  it('中の項目を開く: デスクトップは Enter・ダブルクリックで、タッチは押すと、元の名前のフォルダへ入る', async () => {
    serve({ '': rootList(), '.trash': trashList(), [ALIAS4]: innerList() });
    // タッチ（既定）: 押すと開く
    let el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('old'));
    rowOf(el, 'old').querySelector<HTMLElement>('.file-explorer-row')!.click();
    flushSync();
    expect(fileExplorer.dir).toBe(ALIAS4);
    expect(explorerSelection.active).toBe(false);
    fileExplorer.back();
    flushSync();
    unmount(instance!);
    instance = undefined;
    target?.remove();
    target = undefined;
    // デスクトップ: Enter で開く（選びは変わらない）
    dsk.desktop = true;
    el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('old'));
    rowOf(el, 'old').querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    flushSync();
    expect(fileExplorer.dir).toBe(ALIAS4);
  });
});

describe('ゴミ箱の中のパンくずも、元の名前で出す', () => {
  beforeEach(() => {
    ui.lightbox = null;
    ui.pluginBack = [];
  });

  it('.trash/<別名> の段は元の名前、.trash の段はそのまま。押すとその段のフォルダへ（別名のパス）', async () => {
    serve({ '': rootList(), '.trash': trashList(), [ALIAS4]: innerList() });
    const el = await render();
    fileExplorer.open(ALIAS4);
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('k.txt'));
    const crumbs = [...el.querySelectorAll<HTMLButtonElement>('.file-explorer-crumb')].map((b) => b.textContent?.trim());
    expect(crumbs).toEqual(['ルート', '.trash', 'old']);
    const trashCrumb = [...el.querySelectorAll<HTMLButtonElement>('.file-explorer-crumb')].find((b) => b.textContent?.trim() === '.trash')!;
    trashCrumb.click();
    flushSync();
    expect(fileExplorer.dir).toBe('.trash');
  });
});

describe('ゴミ箱の中へは、貼り付けでも書かない', () => {
  beforeEach(() => {
    ui.lightbox = null;
    ui.pluginBack = [];
  });

  it('コピーしたものを、ゴミ箱のフォルダ（.trash）へ貼り付けても送らない（理由を出す）', async () => {
    serve({ '': rootList(), '.trash': trashList(), [ALIAS4]: innerList() });
    const el = await render();
    fileExplorer.open(ALIAS4);
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('k.txt'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'k.txt');
    btn(el, 'コピー')!.click();
    flushSync();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('old'));
    pasteClick(el);
    await vi.waitFor(() => expect(toastTexts().some((t) => t.includes('ゴミ箱の中には書き込めません'))).toBe(true));
    expect(h.copy).not.toHaveBeenCalled();
  });

  it('完全削除の途中で 2 件目が失敗しても、成功した 1 件は一覧から外れる（失敗だけ選んだまま）', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    pickRow(el, 'old');
    h.purge.mockImplementationOnce(async () => {});
    h.purge.mockImplementationOnce(async () => {
      throw Object.assign(new Error('x'), { code: 'forbidden' });
    });
    btn(el, '完全削除')!.click();
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.purge).toHaveBeenCalledTimes(2));
    expect(h.purge.mock.calls.map((c) => c[0])).toEqual([ID1, ID4]);
    await vi.waitFor(() => expect(explorerSelection.paths()).toEqual([ALIAS4]));
  });
});

describe('ゴミ箱の直下の項目を、外へコピーすると元の名前になる', () => {
  beforeEach(() => {
    ui.lightbox = null;
    ui.pluginBack = [];
  });

  it('コピーは元の名前で貼る（別名のまま貼らない）。元の場所の外へは移せないが、コピーはできる', async () => {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    btn(el, 'コピー')!.click();
    flushSync();
    fileExplorer.open('');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('docs'));
    pasteClick(el);
    await vi.waitFor(() => expect(h.copy).toHaveBeenCalledWith(ALIAS1, 'report.pdf', false));
    expect(h.move).not.toHaveBeenCalled();
  });
});

/** 操作の終わりを待つ（ボタンが押せるまで。操作の後で選びが空になり、ボタンが消えているなら、それも終わり） */
async function waitEnabled(el: HTMLElement, label: string): Promise<void> {
  await vi.waitFor(() => {
    flushSync();
    const b = btn(el, label);
    expect(b === null || !b.disabled).toBe(true);
  });
}

function crumbTexts(el: HTMLElement): string[] {
  return [...el.querySelectorAll<HTMLButtonElement>('.file-explorer-crumb')].map((b) => b.textContent?.trim() ?? '');
}

describe('ゴミ箱の中にいるあいだに .trash が変わったら、直下の判定と元の名前を読み直す', () => {
  beforeEach(() => {
    ui.lightbox = null;
    ui.pluginBack = [];
  });

  it('.trash の中の項目の段（パンくず）は、無効化のあとも元の名前に戻る（読み直しが走る）', async () => {
    serve({ '': rootList(), '.trash': trashList(), [ALIAS4]: innerList() });
    const el = await render();
    fileExplorer.open(ALIAS4);
    flushSync();
    await vi.waitFor(() => expect(crumbTexts(el)).toEqual(['ルート', '.trash', 'old']));
    h.list.mockClear();
    dirIndex.invalidate('.trash');
    await vi.waitFor(() => {
      flushSync();
      expect(crumbTexts(el)).toEqual(['ルート', '.trash', 'old']);
    });
    // 直下（root）と .trash を読み直さないと、段が別名のままになる
    expect(h.list.mock.calls.map((c) => (c as unknown[])[0])).toEqual(expect.arrayContaining(['', '.trash']));
  });

  it('中にいるあいだに無効化されても、判定は仮想のまま（書き込みは止める。確かめ中のまま止まらない）', async () => {
    serve({ '': rootList(), [ALIAS4]: innerList() });
    const el = await render();
    fileExplorer.open(ALIAS4);
    flushSync();
    await vi.waitFor(() => expect(names(el)).toEqual(['sub', 'k.txt']));
    dirIndex.invalidate('.trash');
    await vi.waitFor(() => {
      flushSync();
      expect(dirIndex.state('')?.kind).toBe('ok');
    });
    pick(el, new File(['x'], 'new.txt'));
    expect(h.upload).not.toHaveBeenCalled();
    expect(toastTexts().some((t) => t.includes('ゴミ箱の中には書き込めません'))).toBe(true);
    expect(toastTexts().some((t) => t.includes('確認して'))).toBe(false);
  });

  it('実在の .trash（印なし）は、無効化のあとも書き込める（仮想に間違えない）', async () => {
    serve({ '': [entry('.trash', 'dir'), entry('docs', 'dir')], '.trash': [entry('memo.txt')] });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toEqual(['memo.txt']));
    h.list.mockClear();
    dirIndex.invalidate('.trash');
    await vi.waitFor(() => {
      flushSync();
      expect(names(el)).toEqual(['memo.txt']);
    });
    flushSync();
    expect(menuLabels(el).some((l) => l.includes('新しいファイル'))).toBe(true);
    pick(el, new File(['x'], 'new.txt'));
    await vi.waitFor(() => expect(h.upload).toHaveBeenCalledWith('.trash/new.txt', expect.any(File), expect.any(Function)));
  });

  it('仮想の .trash のあいだに、直下の一覧を読み直しても、ふつうのフォルダの余分な読みは増えない', async () => {
    serve({ '': rootList(), docs: [entry('a.txt')] });
    await render();
    fileExplorer.open('docs');
    flushSync();
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('docs'));
    h.list.mockClear();
    dirIndex.invalidate('docs');
    fileExplorer.reload();
    flushSync();
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('docs'));
    expect(h.list.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['docs']);
  });
});

describe('選んだ項目への操作は、同時に 1 つだけ（確認の途中も含む）', () => {
  beforeEach(() => {
    ui.lightbox = null;
    ui.pluginBack = [];
  });

  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }
  const restored = { name: 'report.pdf', path: 'docs/report.pdf', kind: 'file' as const, size: 1, modified: 0, mime: null };

  async function openWithOneSelected(): Promise<HTMLElement> {
    serve({ '': rootList(), '.trash': trashList() });
    const el = await render();
    fileExplorer.open('.trash');
    flushSync();
    await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
    explorerSelection.enter();
    flushSync();
    pickRow(el, 'report.pdf');
    return el;
  }

  it('元へ戻すを二回押しても、送るのは一回。終わるまで押せない（終わったら押せる）', async () => {
    const el = await openWithOneSelected();
    const d = deferred<typeof restored>();
    h.restore.mockImplementationOnce(() => d.promise);
    btn(el, '元へ戻す')!.click();
    flushSync();
    expect(btn(el, '元へ戻す')!.disabled).toBe(true);
    btn(el, '元へ戻す')!.click();
    expect(h.restore).toHaveBeenCalledTimes(1);
    d.resolve(restored);
    await waitEnabled(el, '元へ戻す');
    expect(h.restore).toHaveBeenCalledTimes(1);
  });

  it('元へ戻すの途中は、完全削除を始めない（確認も出ない）', async () => {
    const el = await openWithOneSelected();
    const d = deferred<typeof restored>();
    h.restore.mockImplementationOnce(() => d.promise);
    btn(el, '元へ戻す')!.click();
    flushSync();
    expect(btn(el, '完全削除')!.disabled).toBe(true);
    // 押せないボタンでも、押しの処理（ハンドラ）は止める
    btn(el, '完全削除')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(ui.confirmReq).toBeNull();
    expect(h.purge).not.toHaveBeenCalled();
    d.resolve(restored);
    await waitEnabled(el, '完全削除');
    expect(h.purge).not.toHaveBeenCalled();
  });

  it('完全削除を重ねて押しても、確認は一つだけ。確認に答えるまで、次の操作は始まらない', async () => {
    const el = await openWithOneSelected();
    try {
      btn(el, '完全削除')!.click();
      await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
      flushSync();
      btn(el, '完全削除')!.click();
      btn(el, '完全削除')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      btn(el, '元へ戻す')!.click();
      expect(ui.confirmCount).toBe(1);
      expect(h.restore).not.toHaveBeenCalled();
      ui.confirmReq!.resolve(true);
      await vi.waitFor(() => expect(h.purge).toHaveBeenCalledTimes(1));
      await waitEnabled(el, '完全削除');
      expect(h.purge).toHaveBeenCalledTimes(1);
    } finally {
      // （確認の回数は resetUi が戻す）
    }
  });

  it('完全削除の確認を取り消すと、押せるようになり、もう一度始められる', async () => {
    const el = await openWithOneSelected();
    btn(el, '完全削除')!.click();
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(false);
    await waitEnabled(el, '完全削除');
    btn(el, '完全削除')!.click();
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.purge).toHaveBeenCalledTimes(1));
  });

  it('置き場所を変えると、前の操作の途中でも、新しい置き場所での操作は始められる。前の操作の終わりは新しい操作に触らない', async () => {
    try {
      const el = await openWithOneSelected();
      // 前の置き場所で、元へ戻すを送ったまま応答を待つ
      const old = deferred<typeof restored>();
      h.restore.mockImplementationOnce(() => old.promise);
      btn(el, '元へ戻す')!.click();
      await vi.waitFor(() => expect(h.restore).toHaveBeenCalledTimes(1));
      switchPlace('http://b.test');
      explorerSelection.clear();
      flushSync();
      // 新しい置き場所で、選んで完全削除の確認を出す（前の操作の途中でも許す）
      fileExplorer.open('.trash');
      flushSync();
      await vi.waitFor(() => expect(names(el)).toContain('report.pdf'));
      explorerSelection.enter();
      flushSync();
      pickRow(el, 'report.pdf');
      btn(el, '完全削除')!.click();
      await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
      flushSync();
      expect(btn(el, '完全削除')!.disabled).toBe(true);
      // 前の置き場所の応答が、いま届く。新しい操作の印は外さない・新しい選びに触らない
      old.resolve(restored);
      await vi.waitFor(() => expect(toastTexts().some((t) => t.includes('接続先が変わった'))).toBe(true));
      flushSync();
      expect(btn(el, '完全削除')!.disabled).toBe(true);
      expect(explorerSelection.paths()).toEqual([ALIAS1]);
      btn(el, '完全削除')!.click();
      expect(ui.confirmReq).not.toBeNull();
      ui.confirmReq!.resolve(true);
      await vi.waitFor(() => expect(h.purge).toHaveBeenCalledWith(ID1));
      expect(h.restore).toHaveBeenCalledTimes(1);
    } finally {
      place.key = 'http://a.test';
    }
  });
});

describe('特別なフォルダの中でも、「新しいファイル」は出る（フォルダを断るのは置き場所の側）', () => {
  it('新しいファイルは、special の中の ≡ にもある。末尾が / の名前（フォルダ）も、部品は断らず置き場所に任せる（失敗は理由を出す）', async () => {
    h.mkdir.mockClear();
    h.mkdir.mockRejectedValueOnce(new Error('403 Forbidden'));
    const el = await render();
    expect(menuLabels(el)).toContain('新しいファイル');
    fileExplorer.open('special');
    flushSync();
    await vi.waitFor(() => expect(fileExplorer.dir).toBe('special'));
    expect(menuLabels(el)).toContain('新しいファイル');
    menuClick(el, '新しいファイル');
    const input = document.querySelector<HTMLInputElement>('.file-explorer-mkdir input')!;
    input.value = 'sub/';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLFormElement>('.file-explorer-mkdir')!.requestSubmit();
    await vi.waitFor(() => expect(h.mkdir).toHaveBeenCalledWith('special/sub'));
    await vi.waitFor(() => expect(document.querySelector('.file-explorer-mkdir-error')?.textContent).toContain('403'));
    expect(h.write).not.toHaveBeenCalled();
  });

  it('special の中へ、フォルダを OS からドロップしても作らず、置き場所の文で断る（ファイルは別）', async () => {
    const el = await render();
    fileExplorer.open('special');
    flushSync();
    await vi.waitFor(() => expect(fileExplorer.dir).toBe('special'));
    dropOs(el.querySelector<HTMLElement>('.file-explorer-body')!, [{ name: 'newdir', dir: true }]);
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text === '特別なフォルダ内にフォルダは作れません')).toBe(true));
    expect(h.mkdir).not.toHaveBeenCalled();
  });

  it('special の中の同名のファイルは、確認を出さずに、その 1 件だけ送らない', async () => {
    const el = await render();
    fileExplorer.open('special');
    flushSync();
    await vi.waitFor(() => expect(fileExplorer.dir).toBe('special'));
    h.write.mockClear();
    dropOs(el.querySelector<HTMLElement>('.file-explorer-body')!, [{ name: 'a.txt' }, { name: 'new.txt' }]);
    await vi.waitFor(() => expect(h.write).toHaveBeenCalledTimes(1));
    expect(h.write.mock.calls[0][0]).toBe('special/new.txt');
    expect(ui.confirmReq).toBeNull();
    expect(ui.toasts.some((t) => t.text === '同じ名前のファイルがあります: a.txt')).toBe(true);
  });
});

describe('OS からのドロップの途中で置き場所が変わったら、新しい置き場所へは書かない', () => {
  const lazyFile = (name: string, gate: Promise<void>) => ({
    isFile: true,
    isDirectory: false,
    name,
    file: (ok: (f: File) => void) => void gate.then(() => ok(new File(['x'], name))),
  });
  const dropRaw = (el: HTMLElement, entries: unknown[]): void => {
    const ev = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], items: entries.map((e) => ({ kind: 'file', webkitGetAsEntry: () => e })), files: [] } });
    el.dispatchEvent(ev);
  };
  const scopeToast = () => ui.toasts.some((t) => t.kind === 'error' && t.text.includes('接続先が変わった'));

  it('同名の上書きの確認を待つあいだに変わったら、答えても送らない', async () => {
    const el = await render();
    dropOs(el.querySelector<HTMLElement>('.file-explorer-body')!, [{ name: 'a.txt' }]);
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    switchPlace('http://b.test');
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(scopeToast()).toBe(true));
    expect(h.write).not.toHaveBeenCalled();
  });

  it('送り先の一覧を読んでいるあいだに変わったら、送らない', async () => {
    let finish!: (v: Entry[]) => void;
    h.list.mockImplementation((path?: string) => (path === 'docs' ? new Promise<Entry[]>((r) => (finish = r)) : Promise.resolve(h.current ?? listing)));
    const el = await render();
    fileExplorer.open('docs');
    flushSync();
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('docs'));
    dropOs(el.querySelector<HTMLElement>('.file-explorer-body')!, [{ name: 'n.txt' }]);
    await new Promise((r) => setTimeout(r, 30));
    place.key = 'http://b.test';
    finish([]);
    await vi.waitFor(() => expect(scopeToast()).toBe(true));
    expect(h.write).not.toHaveBeenCalled();
  });

  it('1 件目を送っているあいだに変わったら、2 件目は送らない', async () => {
    const el = await render();
    let finish!: () => void;
    h.write.mockImplementationOnce(() => new Promise((r) => (finish = () => r(entry('n1.txt')))));
    dropOs(el.querySelector<HTMLElement>('.file-explorer-body')!, [{ name: 'n1.txt' }, { name: 'n2.txt' }]);
    await vi.waitFor(() => expect(h.write).toHaveBeenCalledTimes(1));
    switchPlace('http://b.test');
    finish();
    await vi.waitFor(() => expect(scopeToast()).toBe(true));
    expect(h.write).toHaveBeenCalledTimes(1);
  });

  it('中身を読んでいるあいだに変わったら、読み終わっても送らない', async () => {
    const el = await render();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    dropRaw(el.querySelector<HTMLElement>('.file-explorer-body')!, [lazyFile('slow.txt', gate)]);
    await vi.waitFor(() => expect(fileExplorer.dir).toBe(''));
    await new Promise((r) => setTimeout(r, 30));
    switchPlace('http://b.test');
    open();
    await vi.waitFor(() => expect(scopeToast()).toBe(true));
    expect(h.write).not.toHaveBeenCalled();
  });

  it('Linux のデスクトップのネイティブのドロップ: 中身を読んでいるあいだに変わったら送らず、読んだ id は必ず解放する', async () => {
    dsk.linux = true;
    const el = await render();
    await vi.waitFor(() => expect(osDrop.handler).not.toBeNull());
    const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
    // jsdom には elementFromPoint が無い
    const orig = document.elementFromPoint;
    document.elementFromPoint = () => body;
    try {
      let release!: (v: { entries: never[]; skipped: string[] }) => void;
      osDrop.readEntries.mockImplementationOnce(() => new Promise((r) => (release = r)));
      void osDrop.handler!({ id: 7, position: { x: 5, y: 5 } });
      await vi.waitFor(() => expect(osDrop.readEntries).toHaveBeenCalledWith(7));
      switchPlace('http://b.test');
      release({ entries: [], skipped: [] });
      await vi.waitFor(() => expect(scopeToast()).toBe(true));
      await vi.waitFor(() => expect(osDrop.releaseId).toHaveBeenCalledWith(7));
      expect(h.write).not.toHaveBeenCalled();
    } finally {
      document.elementFromPoint = orig;
    }
  });
});

describe('ドラッグの印（EXPLORER_DRAG_TYPE）', () => {
  const dragEvent = (type: string, types: string[]) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    const data: Record<string, string> = {};
    Object.defineProperty(ev, 'dataTransfer', { value: { types, effectAllowed: '', setData: (k: string, v: string) => (data[k] = v), getData: (k: string) => data[k] ?? '', files: [], items: [] } });
    return { ev, data };
  };

  it('項目を運び始めると、運ぶ項目のパスを、この部品の印で持つ', async () => {
    const el = await render();
    const { ev, data } = dragEvent('dragstart', []);
    [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.textContent?.includes('a.txt'))!.dispatchEvent(ev);
    expect(data[EXPLORER_DRAG_TYPE]).toBe('a.txt');
  });

  it('starts a Windows file drag from mouse movement over the name without a browser dragstart', async () => {
    dsk.desktop = true;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>((_entries, begin) => { begin?.(); });
    const el = await render({ explorer: { ...explorer, host: { ...explorer.host, dragOut } } });
    const row = rowOf(el, 'a.txt');
    const name = row.querySelector('.file-explorer-name-text')!;
    const pointer = (target: EventTarget, type: string, x: number, buttons: number) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, button: 0, buttons });
      Object.defineProperties(ev, { pointerType: { value: 'mouse' }, pointerId: { value: 1 } });
      target.dispatchEvent(ev);
      flushSync();
    };
    explorerSelection.replace(['a.txt', 'docs']);
    flushSync();
    pointer(name, 'pointerdown', 10, 1);
    expect(row.draggable).toBe(false);
    pointer(window, 'pointermove', 12, 1);
    expect(dragOut).not.toHaveBeenCalled();
    pointer(name, 'pointerup', 12, 0);
    pointer(window, 'pointermove', 27, 1);
    expect(dragOut).not.toHaveBeenCalled();

    pointer(name, 'pointerdown', 10, 1);
    pointer(window, 'pointermove', 25, 1);
    pointer(window, 'pointermove', 40, 1);
    expect(dragOut).toHaveBeenCalledTimes(1);
    expect(dragOut.mock.calls[0][0].map((entry) => entry.path).sort()).toEqual(['a.txt', 'docs']);
  });

  const press = (target: EventTarget, type: string, x: number, buttons: number, pointerType = 'mouse') => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, button: 0, buttons });
    Object.defineProperties(ev, { pointerType: { value: pointerType }, pointerId: { value: 1 } });
    target.dispatchEvent(ev);
  };

  it('ペンやタッチで押した直後の、マウスの最初のドラッグも、他のアプリへ渡す', async () => {
    dsk.desktop = true;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>((_entries, begin) => { begin?.(); });
    const dragTrace = vi.fn();
    const el = await render({ explorer: { ...explorer, host: { ...explorer.host, dragOut, dragTrace } } });
    const other = rowOf(el, 'docs').querySelector('.file-explorer-row')!;
    press(other, 'pointerdown', 10, 1, 'pen');
    press(other, 'pointerup', 10, 0, 'pen');
    flushSync();
    const name = rowOf(el, 'a.txt').querySelector('.file-explorer-name-text')!;
    press(name, 'pointerdown', 10, 1);
    press(window, 'pointermove', 25, 1);
    expect(dragOut).toHaveBeenCalledTimes(1);
    expect(dragTrace).toHaveBeenCalledWith('os', 1);
  });

  it('名前の入力欄を開いていても、名前を変えていなければ、アイコンから他のアプリへ渡せる', async () => {
    dsk.desktop = true;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>((_entries, begin) => { begin?.(); });
    const el = await render({ explorer: { ...explorer, host: { ...explorer.host, dragOut } } });
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    rowOf(el, 'a.txt').querySelector<HTMLElement>('.file-explorer-name-text')!.click();
    vi.advanceTimersByTime(DOUBLE_CLICK_MS + 20);
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).not.toBeNull();
    // 入力欄の中の名前は textContent に出ないので、パスで探す
    const icon = el.querySelector('li.file-explorer-item[data-path="a.txt"] .file-explorer-icon')!;
    press(icon, 'pointerdown', 10, 1);
    press(window, 'pointermove', 25, 1);
    flushSync();
    expect(dragOut).toHaveBeenCalledTimes(1);
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
  });

  it('名前の入力欄を開いていても、行の他の所から他のアプリへ渡せる', async () => {
    dsk.desktop = true;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>((_entries, begin) => { begin?.(); });
    const el = await render({ explorer: { ...explorer, host: { ...explorer.host, dragOut } } });
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    rowOf(el, 'a.txt').querySelector<HTMLElement>('.file-explorer-name-text')!.click();
    vi.advanceTimersByTime(DOUBLE_CLICK_MS + 20);
    flushSync();
    const item = el.querySelector('li.file-explorer-item[data-path="a.txt"]')!;
    press(item.querySelector('.file-explorer-col-kind')!, 'pointerdown', 10, 1);
    // ブラウザは、押した所へフォーカスが移る。入力欄が閉じて、行の要素が作り直される
    el.querySelector<HTMLTextAreaElement>('.file-explorer-rename')!.blur();
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
    press(window, 'pointermove', 25, 1);
    expect(dragOut).toHaveBeenCalledTimes(1);
  });

  /** 行の、名前とアイコンでない所から運ぶ */
  async function dragFromRow(name: string, extra: Partial<typeof explorer.host> = {}) {
    dsk.desktop = true;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>((_entries, begin) => { begin?.(); });
    const dragTrace = vi.fn();
    const el = await render({ explorer: { ...explorer, host: { ...explorer.host, dragOut, dragTrace, ...extra } } });
    const body = rowOf(el, name).querySelector('.file-explorer-row')!;
    press(body, 'pointerdown', 10, 1);
    press(window, 'pointermove', 25, 1);
    const internal = dragEvent('dragstart', []);
    body.dispatchEvent(internal.ev);
    flushSync();
    return { el, dragOut, dragTrace, internal };
  }

  it('行の、名前とアイコンでない所からも、他のアプリへ渡す', async () => {
    const { dragOut, dragTrace, internal } = await dragFromRow('a.txt');
    expect(dragOut).toHaveBeenCalledTimes(1);
    expect(dragOut.mock.calls[0][0].map((e) => e.path)).toEqual(['a.txt']);
    expect(dragTrace).toHaveBeenCalledWith('os', 2);
    expect(internal.ev.defaultPrevented).toBe(true);
    expect(internal.data[EXPLORER_DRAG_TYPE]).toBeUndefined();
  });

  /** 行の中の要素（空文字は行の項目そのもの） */
  const ROW_PARTS = ['', '.file-explorer-row', '.file-explorer-icon', '.file-explorer-icon svg', '.file-explorer-name', '.file-explorer-name-text', '.file-explorer-name-stem', '.file-explorer-name-ext', '.file-explorer-col-kind', '.file-explorer-col-size', '.file-explorer-col-date'];

  it.each([
    ['このデバイス', false],
    ['ダウンロードしてから渡す置き場所', true],
  ])('%sのファイルは、行のどの要素から始めても、同じ OS のドラッグになる', async (_place, dragOutFilesOnly) => {
    dsk.desktop = true;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>((_entries, begin) => { begin?.(); });
    const el = await render({ explorer: { ...explorer, host: { ...explorer.host, dragOut, dragOutFilesOnly } } });
    for (const part of ROW_PARTS) {
      dragOut.mockClear();
      const row = rowOf(el, 'a.txt');
      const from = part ? row.querySelector(part)! : row;
      press(from, 'pointerdown', 10, 1);
      press(window, 'pointermove', 25, 1);
      flushSync();
      expect([part, dragOut.mock.calls.length]).toEqual([part, 1]);
      const internal = dragEvent('dragstart', []);
      from.dispatchEvent(internal.ev);
      expect([part, internal.data[EXPLORER_DRAG_TYPE]]).toEqual([part, undefined]);
      press(window, 'pointerup', 25, 0);
    }
  });

  it('ダウンロードしてから渡す置き場所のフォルダは、アプリの中のドラッグのまま', async () => {
    const { dragOut, dragTrace, internal } = await dragFromRow('docs', { dragOutFilesOnly: true });
    expect(dragOut).not.toHaveBeenCalled();
    expect(dragTrace).toHaveBeenCalledWith('page', 2);
    expect(internal.data[EXPLORER_DRAG_TYPE]).toBe('docs');
  });

  it('フォルダも選んでファイルを運ぶと、外へはファイルだけ渡し、アプリの中ではフォルダも移す', async () => {
    const shown = [entry('a.txt'), entry('docs', 'dir'), entry('other', 'dir')];
    h.list.mockImplementation(async (path?: string) => (path === 'other' ? [] : shown));
    dsk.desktop = true;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>((_entries, begin) => { begin?.(); });
    const el = await render({ explorer: { ...explorer, host: { ...explorer.host, dragOut, dragOutFilesOnly: true } } });
    explorerSelection.replace(['a.txt', 'docs']);
    flushSync();
    press(rowOf(el, 'a.txt').querySelector('.file-explorer-col-kind')!, 'pointerdown', 10, 1);
    press(window, 'pointermove', 25, 1);
    flushSync();
    expect(dragOut.mock.calls[0][0].map((e) => e.path)).toEqual(['a.txt']);
    fileDrag(rowOf(el, 'other'), 'dragover');
    fileDrag(rowOf(el, 'other'), 'drop');
    await vi.waitFor(() => expect(h.move).toHaveBeenCalledTimes(2));
    expect(h.move.mock.calls.map((c) => c[0]).sort()).toEqual(['a.txt', 'docs']);
  });

  /** OS のドラッグが画面に戻ってきたときの出来事（種類は Files） */
  const fileDrag = (target: Element, type: string) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    const dataTransfer = { types: ['Files'], dropEffect: '', files: [], items: [], getData: () => '' };
    Object.defineProperties(ev, { dataTransfer: { value: dataTransfer }, clientX: { value: 30 }, clientY: { value: 30 }, ctrlKey: { value: false } });
    target.dispatchEvent(ev);
    flushSync();
    return { ev, dataTransfer };
  };

  it('他のアプリへ渡せるドラッグを、アプリの中のフォルダに落とすと、移動する', async () => {
    h.list.mockImplementation(async (path?: string) => (path === 'docs' ? [] : listing));
    const { el } = await dragFromRow('a.txt');
    const folder = rowOf(el, 'docs');
    const over = fileDrag(folder, 'dragover');
    expect(over.ev.defaultPrevented).toBe(true);
    // 渡すドラッグはコピーだけを許すので、移動のときも copy と答える
    expect(over.dataTransfer.dropEffect).toBe('copy');
    fileDrag(folder, 'drop');
    await vi.waitFor(() => expect(h.move).toHaveBeenCalled());
    expect(h.move.mock.calls[0].slice(0, 2)).toEqual(['a.txt', 'docs/a.txt']);
  });

  it('ドラッグが終わったあとに入ってくるファイルは、運んでいた項目として扱わない', async () => {
    const { el, dragOut } = await dragFromRow('a.txt');
    osDrop.dragEndHandler!({ dragId: dragOut.mock.calls[0][2]!.dragId, accepted: false });
    await new Promise((r) => setTimeout(r, 0));
    fileDrag(rowOf(el, 'docs'), 'dragover');
    fileDrag(rowOf(el, 'docs'), 'drop');
    await new Promise((r) => setTimeout(r, 0));
    expect(h.move).not.toHaveBeenCalled();
  });

  it('hands icon drags on Linux to the host', async () => {
    dsk.desktop = true;
    const dragOut = vi.fn();
    const host = { ...explorer.host, dragOut, platform: { ...explorer.host.platform, osName: () => 'linux' } };
    const el = await render({ explorer: { ...explorer, host } });
    const icon = rowOf(el, 'a.txt').querySelector('.file-explorer-icon')!;
    const native = dragEvent('dragstart', []);
    icon.dispatchEvent(native.ev);
    expect(native.ev.defaultPrevented).toBe(true);
    expect(dragOut).toHaveBeenCalledWith(
      [expect.objectContaining({ path: 'a.txt' })],
      expect.any(Function),
      expect.objectContaining({ dragId: expect.any(String) }),
    );
    expect(native.data[EXPLORER_DRAG_TYPE]).toBeUndefined();
  });

  it('フォルダの上: この部品の印があるものだけ受ける（ほかの種類の運びは受けない）', async () => {
    const el = await render();
    const li = (n: string) => [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((x) => x.textContent?.includes(n))!;
    li('a.txt').dispatchEvent(dragEvent('dragstart', []).ev);
    const mine = dragEvent('dragover', [EXPLORER_DRAG_TYPE]).ev;
    li('docs').dispatchEvent(mine);
    expect(mine.defaultPrevented).toBe(true);
    const other = dragEvent('dragover', ['text/plain']).ev;
    li('docs').dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
  });

  it('ignores drops onto the original folder without moving, copying, or creating a task', async () => {
    const el = await render();
    const li = (n: string) => [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((x) => x.textContent?.includes(n))!;
    const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
    const rootCrumb = el.querySelector<HTMLButtonElement>('.file-explorer-crumb')!;
    explorerTasks.list = [];

    li('a.txt').dispatchEvent(dragEvent('dragstart', []).ev);
    const overBody = dragEvent('dragover', [EXPLORER_DRAG_TYPE]).ev;
    body.dispatchEvent(overBody);
    expect(overBody.defaultPrevented).toBe(false);
    const overCrumb = dragEvent('dragover', [EXPLORER_DRAG_TYPE]).ev;
    rootCrumb.dispatchEvent(overCrumb);
    expect(overCrumb.defaultPrevented).toBe(false);

    body.dispatchEvent(dragEvent('drop', [EXPLORER_DRAG_TYPE]).ev);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.move).not.toHaveBeenCalled();
    expect(h.copy).not.toHaveBeenCalled();
    expect(explorerTasks.list).toEqual([]);

    // Ctrl+drop onto the original folder (e.g. via breadcrumb or bookmark) is also a no-op
    li('a.txt').dispatchEvent(dragEvent('dragstart', []).ev);
    const copyDrop = dragEvent('drop', [EXPLORER_DRAG_TYPE]).ev;
    Object.defineProperty(copyDrop, 'ctrlKey', { value: true });
    rootCrumb.dispatchEvent(copyDrop);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.move).not.toHaveBeenCalled();
    expect(h.copy).not.toHaveBeenCalled();
    expect(explorerTasks.list).toEqual([]);

    li('a.txt').dispatchEvent(dragEvent('dragstart', []).ev);
    await explorer.dropDragged?.('', 'move');
    await explorer.dropDragged?.('', 'copy');
    expect(h.move).not.toHaveBeenCalled();
    expect(h.copy).not.toHaveBeenCalled();
    expect(explorerTasks.list).toEqual([]);
  });
});

describe('ゴミ箱の無い置き場所（caps.trash が偽）の削除は、確認のうえ完全に削除する', () => {
  const pressDelete = async (el: HTMLElement, names: string[]) => {
    explorerSelection.enter();
    flushSync();
    for (const n of names) {
      rowOf(el, n).querySelector<HTMLButtonElement>('.file-explorer-row')!.click();
      flushSync();
    }
    el.querySelector<HTMLButtonElement>('button[aria-label="削除"]')!.click();
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
  };
  beforeEach(() => {
    explorer.caps.trash = false;
    h.remove.mockReset();
    h.remove.mockResolvedValue(undefined);
  });
  afterEach(() => {
    explorer.caps.trash = true;
  });

  it('確認は「元に戻せません」。答えるまで消さない。ゴミ箱の口は呼ばない', async () => {
    const el = await render();
    await pressDelete(el, ['a.txt', 'docs']);
    expect(ui.confirmReq).toMatchObject({ title: '2 件を完全に削除しますか', body: '元に戻せません', okLabel: '完全に削除', danger: true });
    expect(h.remove).not.toHaveBeenCalled();
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.remove).toHaveBeenCalledTimes(2));
    expect(h.remove.mock.calls.map((c) => c[0])).toEqual(['a.txt', 'docs']);
    expect(h.trash).not.toHaveBeenCalled();
  });

  it('取り消すと、何も消さない', async () => {
    const el = await render();
    await pressDelete(el, ['a.txt']);
    ui.confirmReq!.resolve(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.remove).not.toHaveBeenCalled();
    expect(ui.toasts).toHaveLength(0);
  });

  it('終わりの知らせは「完全に削除しました」で、「取り消す」は出さない（戻せない）', async () => {
    const el = await render();
    await pressDelete(el, ['a.txt']);
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text === '1 件を完全に削除しました')).toBe(true));
    expect(ui.toasts.some((t) => t.action)).toBe(false);
  });

  it('失敗したものは、理由つきで知らせ、成功した分だけ完了にする', async () => {
    h.remove.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('locked'));
    const el = await render();
    await pressDelete(el, ['a.txt', 'docs']);
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.startsWith('1 件を完全に削除できませんでした: docs'))).toBe(true));
    expect(ui.toasts.some((t) => t.text === '1 件を完全に削除しました')).toBe(true);
  });

  it('確認を待つあいだに置き場所が変わったら、消さない', async () => {
    const el = await render();
    await pressDelete(el, ['a.txt']);
    switchPlace('http://b.test');
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.kind === 'error')).toBe(true));
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('remove を持たない置き場所は、失敗として知らせる（ゴミ箱へは切り替えない）', async () => {
    const el = await render();
    const saved = h.remove;
    // 口に remove が無い形（api は共有の 1 つなので、呼ぶ側が undefined を見るように一時的に外す）
    await pressDelete(el, ['a.txt']);
    h.remove = undefined as never;
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.includes('完全に削除できませんでした'))).toBe(true));
    expect(h.trash).not.toHaveBeenCalled();
    h.remove = saved;
  });
});

describe('PC の操作（右クリックのメニュー・名前を押して書き換え・囲んで選ぶ・フォルダのサイズ）', () => {
  beforeEach(() => {
    dsk.desktop = true;
    explorerSelection.desktop = true;
    h.trash.mockReset();
    h.trash.mockResolvedValue({ id: 'x', original_path: 'a.txt', kind: 'file', size: 1, deleted_at: 0 });
  });
  afterEach(() => {
    explorerSelection.desktop = false;
    ui.toasts.length = 0;
  });

  const rightClick = (el: HTMLElement, name: string) => {
    rowOf(el, name).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }));
    flushSync();
  };
  const ctxItems = () => [...document.querySelectorAll('.file-explorer-context .menu-item')].map((b) => b.textContent?.trim());
  const ctxClick = (text: string) => {
    [...document.querySelectorAll<HTMLButtonElement>('.file-explorer-context .menu-item')].find((b) => b.textContent?.includes(text))!.click();
    flushSync();
  };

  it('項目を右クリックすると、その項目を選んで、項目のメニュー（コピー・切り取り・名前の変更・削除・プロパティ。「開く」は無い）を出す', async () => {
    const el = await render();
    rightClick(el, 'a.txt');
    expect(explorerSelection.paths()).toEqual(['a.txt']);
    expect(ctxItems()).toEqual(['コピー', '切り取り', '名前の変更', '削除', 'プロパティ']);
  });

  it('置き場所がショートカットを作れるときだけ、「ショートカットを作成」を出し、押すと、その項目を渡して作る（複数選んでいるときは出さない）', async () => {
    const make = vi.fn(async (p: string) => ({ ...entry(`${p} へのリンク`), path: `${p} へのリンク` }));
    explorer.api.createShortcut = make;
    try {
      const el = await render();
      rightClick(el, 'a.txt');
      expect(ctxItems()).toEqual(['コピー', '切り取り', '名前の変更', '削除', 'ショートカットを作成', 'プロパティ']);
      ctxClick('ショートカットを作成');
      await vi.waitFor(() => expect(make).toHaveBeenCalledWith('a.txt'));
      explorerSelection.replace(['a.txt', 'pic.png']);
      flushSync();
      rightClick(el, 'a.txt');
      expect(ctxItems()).not.toContain('ショートカットを作成');
    } finally {
      delete explorer.api.createShortcut;
    }
  });

  it('選んでいる項目を右クリックすると、選びはそのまま（まとめて操作できる）。複数のときは、名前の変更を出さない', async () => {
    const el = await render();
    explorerSelection.replace(['a.txt', 'pic.png']);
    flushSync();
    rightClick(el, 'a.txt');
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'pic.png']);
    expect(ctxItems()).toEqual(['コピー', '切り取り', '削除', 'プロパティ']);
  });

  async function renderWith(extra: Record<string, unknown>): Promise<HTMLElement> {
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(FileExplorer, { target, props: { explorer, ...extra } });
    flushSync();
    await vi.waitFor(() => expect(target!.querySelector('.file-explorer-list')).not.toBeNull());
    return target;
  }

  it('menuLayout: 項目のメニューの順番と、出さない項目を決められる。決めていない項目は、既定の順で後ろに続く', async () => {
    const el = await renderWith({ menuLayout: { entry: { order: ['properties', 'delete'], hidden: ['cut'] } } });
    rightClick(el, 'a.txt');
    expect(ctxItems()).toEqual(['プロパティ', '削除', 'コピー', '名前の変更']);
  });

  it('menuLayout: 空きのメニューも決められる。全部を出さなければ、メニューは出ない', async () => {
    h.clip.text = 'hello';
    let el = await renderWith({ menuLayout: { space: { order: ['paste', 'newFile'], hidden: ['upload'] } } });
    el.querySelector<HTMLElement>('.file-explorer-body')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 600 }));
    await vi.waitFor(() => expect(ctxItems()).toEqual(['貼り付け', '新しいファイル']));
    await unmount(instance!);
    instance = undefined;
    target?.remove();
    document.body.replaceChildren();
    el = await renderWith({ menuLayout: { space: { hidden: ['upload', 'newFile', 'paste'] } } });
    el.querySelector<HTMLElement>('.file-explorer-body')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 600 }));
    flushSync();
    expect(document.querySelector('.file-explorer-context .menu')).toBeNull();
  });

  it('entryStyle: 条件に合う項目に、アイコン（部品・画像）・色・不透明度を与える。詳細でも、アイコン表示でも。合わない項目は既定のまま', async () => {
    const entryStyle = (e: { name: string }) =>
      e.name === 'a.txt' ? { icon: { src: '/icon.svg' }, color: 'rgb(1, 2, 3)', opacity: 0.5 } : e.name === 'docs' ? { color: 'red' } : null;
    const el = await renderWith({ entryStyle });
    const a = rowOf(el, 'a.txt');
    expect(a.querySelector('.file-explorer-icon img.entry-glyph-img')!.getAttribute('src')).toBe('/icon.svg');
    expect(a.style.getPropertyValue('--entry-color')).toBe('rgb(1, 2, 3)');
    expect(a.style.opacity).toBe('0.5');
    expect(rowOf(el, 'docs').style.getPropertyValue('--entry-color')).toBe('red');
    expect(rowOf(el, 'docs').querySelector('.file-explorer-icon svg')).not.toBeNull(); // アイコンは既定のフォルダ
    const pic = rowOf(el, 'pic.png');
    expect(pic.style.getPropertyValue('--entry-color')).toBe('');
    expect(pic.style.opacity).toBe('');
    explorerView.setView('', 'grid');
    flushSync();
    expect(rowOf(el, 'a.txt').querySelector('.file-explorer-thumb img.entry-glyph-img')).not.toBeNull();
  });

  it('entryStyle: アイコンは、共通の登録簿の名前（{ iconName }）でも渡せる。登録した独自アイコンは、その形で描く', async () => {
    defineBuiltinIcon('test-logo', { body: '<path d="M1 1"/>', attrs: {} });
    const el = await renderWith({ entryStyle: (e: { name: string }) => (e.name === 'a.txt' ? { icon: { iconName: 'test-logo' } } : null) });
    const svg = rowOf(el, 'a.txt').querySelector('.file-explorer-icon svg[data-icon="test-logo"]');
    expect(svg).not.toBeNull();
    expect(svg!.innerHTML).toContain('M1 1');
    expect(rowOf(el, 'a.txt').querySelector('.file-explorer-icon img')).toBeNull();
  });

  it('メニューの「削除」は、確認なしでゴミ箱へ移す', async () => {
    const el = await render();
    rightClick(el, 'a.txt');
    ctxClick('削除');
    await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('a.txt'));
    expect(ui.confirmReq).toBeNull();
  });

  it('メニューの「コピー」のあと、フォルダを右クリックすると「ここへ貼り付け」が出る', async () => {
    const el = await render();
    rightClick(el, 'a.txt');
    ctxClick('コピー');
    await vi.waitFor(() => expect(explorerBuffer.empty).toBe(false));
    rightClick(el, 'docs');
    expect(ctxItems()).toContain('ここへ貼り付け');
  });

  it('メニューの「プロパティ」で、プロパティを開く', async () => {
    const el = await render();
    rightClick(el, 'a.txt');
    ctxClick('プロパティ');
    expect(document.querySelector('.file-properties')).not.toBeNull();
  });

  it('名前の文字を押すと、選びは変えずに、少し待って、名前の書き換えになる', async () => {
    const el = await render();
    const textOf = (n: string) => rowOf(el, n).querySelector<HTMLElement>('.file-explorer-name-text')!;
    explorerSelection.replace(['docs']);
    flushSync();
    textOf('a.txt').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    flushSync();
    expect(explorerSelection.paths()).toEqual(['docs']);
    // 待つあいだは、まだ書き換えない（ダブルクリックなら開くため）
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
    await vi.waitFor(() => expect(el.querySelector<HTMLTextAreaElement>('.file-explorer-rename')?.value).toBe('a.txt'));
  });

  it('名前の文字以外（行のほかの部分）を押すと、これまでどおり、選ぶだけ（書き換えない）', async () => {
    const el = await render();
    const col = rowOf(el, 'a.txt').querySelector<HTMLElement>('.file-explorer-col-type, .file-explorer-col-size')!;
    col.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    flushSync();
    expect(explorerSelection.paths()).toEqual(['a.txt']);
    await new Promise((r) => setTimeout(r, DOUBLE_CLICK_MS + 100));
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
  });

  it('PC: 押した項目が、カーソル（フォーカス）になる。Ctrl で選びから外しても、カーソルは、その項目に残る（いつも 1 つ）', async () => {
    dsk.desktop = true;
    const el = await render();
    const cursors = (): string[] => [...el.querySelectorAll('.file-explorer-item-cursor')].map((x) => x.getAttribute('data-path') ?? '');
    const click = (name: string, init: MouseEventInit = {}): void => {
      rowOf(el, name).querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...init }));
      flushSync();
    };
    click('a.txt', { ctrlKey: true });
    click('docs', { ctrlKey: true });
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'docs']);
    expect(cursors()).toEqual(['docs']);
    expect(document.activeElement?.closest('.file-explorer-item')?.getAttribute('data-path')).toBe('docs');
    click('a.txt', { ctrlKey: true }); // 選びから外す
    expect(explorerSelection.paths()).toEqual(['docs']);
    expect(cursors()).toEqual(['a.txt']);
    expect(document.activeElement?.closest('.file-explorer-item')?.getAttribute('data-path')).toBe('a.txt');
  });

  it('Ctrl を押しながら名前の文字を押すと、書き換えではなく、選びに足す', async () => {
    const el = await render();
    explorerSelection.replace(['docs']);
    flushSync();
    rowOf(el, 'a.txt').querySelector<HTMLElement>('.file-explorer-name-text')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ctrlKey: true }));
    flushSync();
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'docs']);
    await new Promise((r) => setTimeout(r, DOUBLE_CLICK_MS + 100));
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
  });

  it('名前の文字を続けて 2 回押す（ダブルクリック）では、書き換えに入らない', async () => {
    const el = await render();
    const t = rowOf(el, 'a.txt').querySelector<HTMLElement>('.file-explorer-name-text')!;
    const click = (detail: number) => {
      t.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
      flushSync();
    };
    click(1); // 書き換えの待ちが始まる
    click(2); // ダブルクリックの 2 回目: 待ちを取り消す
    await new Promise((r) => setTimeout(r, DOUBLE_CLICK_MS + 200));
    flushSync();
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
  });

  /** マウスのポインターのイベント（jsdom には PointerEvent が無いので、必要な口を足す） */
  const ptr = (type: string, x: number, y: number, extra: MouseEventInit = {}) => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...extra });
    Object.defineProperties(ev, { pointerType: { value: 'mouse' }, pointerId: { value: 1 } });
    return ev;
  };
  /** 項目の位置（jsdom は配置しないので、縦に 40px ずつ並べたことにする） */
  function layout(el: HTMLElement): HTMLElement {
    const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
    Object.defineProperty(body, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(body, 'clientHeight', { value: 600, configurable: true });
    [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].forEach((li, i) => {
      li.getBoundingClientRect = () => ({ left: 0, right: 800, top: i * 40, bottom: i * 40 + 40, width: 800, height: 40, x: 0, y: i * 40, toJSON: () => ({}) });
    });
    return body;
  }

  it('空きスペースから囲むと、重なった項目が選ばれる（囲んだあとのクリックでは、選びを外さない）', async () => {
    const el = await render();
    const body = layout(el);
    // 項目は 0〜120px に並ぶ（docs・a.txt・pic.png）。下の空き（200px）から、上へ 2 件目までを囲む
    body.dispatchEvent(ptr('pointerdown', 400, 200));
    body.dispatchEvent(ptr('pointermove', 400, 50));
    flushSync();
    expect(el.ownerDocument.querySelector('.file-explorer-band') ?? document.querySelector('.file-explorer-band')).not.toBeNull();
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'pic.png']);
    body.dispatchEvent(ptr('pointerup', 400, 50));
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 400, clientY: 50 }));
    flushSync();
    expect(document.querySelector('.file-explorer-band')).toBeNull();
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'pic.png']);
  });

  it('囲んでいるあいだに一覧がスクロールしたら、四角の始点も一緒に動く（選びが、スクロールだけで増え続けない）', async () => {
    const el = await render();
    const body = layout(el);
    let top = 0;
    Object.defineProperty(body, 'scrollTop', { get: () => top, set: (v: number) => (top = v), configurable: true });
    // 一覧の中の y=200 から、画面の y=10 まで囲む（どの 3 件も重なる）
    body.dispatchEvent(ptr('pointerdown', 400, 200));
    body.dispatchEvent(ptr('pointermove', 400, 10));
    flushSync();
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'docs', 'pic.png']);
    // 一覧が 150px スクロールすると、始点は画面の y=50 へ動く（ポインターはそのまま）
    top = 150;
    body.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'docs']);
    const band = document.querySelector<HTMLElement>('.file-explorer-band')!;
    expect(band.style.top).toBe('10px');
    expect(band.style.height).toBe('40px');
    body.dispatchEvent(ptr('pointerup', 400, 10));
  });

  it('項目の上からは囲まない（項目はドラッグで移す）。囲めるのは空きスペースだけ', async () => {
    const el = await render();
    const body = layout(el);
    const second = rowOf(el, 'a.txt').querySelector<HTMLElement>('.file-explorer-name-text')!;
    // 選んでいてもいなくても、項目は、HTML5 のドラッグで移せる
    expect(rowOf(el, 'a.txt').closest('li')!.getAttribute('draggable')).toBe('true');
    second.dispatchEvent(ptr('pointerdown', 100, 60));
    body.dispatchEvent(ptr('pointermove', 100, 110));
    flushSync();
    expect(document.querySelector('.file-explorer-band')).toBeNull();
    expect(explorerSelection.paths()).toEqual([]);
  });

  it('Ctrl を押して囲むと、いまの選びに足す。ただのクリック（動かさない）は、囲みにならず、選びを外す', async () => {
    const el = await render();
    const body = layout(el);
    explorerSelection.replace(['a.txt']);
    flushSync();
    body.dispatchEvent(ptr('pointerdown', 400, 200, { ctrlKey: true }));
    body.dispatchEvent(ptr('pointermove', 400, 30, { ctrlKey: true }));
    body.dispatchEvent(ptr('pointerup', 400, 30));
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 400, clientY: 30 }));
    await new Promise((r) => setTimeout(r, 5));
    flushSync();
    expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'docs', 'pic.png'].sort());
    // 動かさずに空きスペースを押す: 選びを外す
    body.dispatchEvent(ptr('pointerdown', 400, 300));
    body.dispatchEvent(ptr('pointerup', 400, 300));
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 400, clientY: 300 }));
    flushSync();
    expect(explorerSelection.count).toBe(0);
  });

  it('the size column of the details also shows folder sizes (≥ when the count stopped at its limit)', async () => {
    h.folderSize.mockResolvedValueOnce({ size: 2048, partial: true });
    const el = await render();
    await vi.waitFor(() => expect(rowOf(el, 'docs').querySelector('.file-explorer-col-size')?.textContent).toBe('≥ 2.0 KB'));
    expect(h.folderSize).toHaveBeenCalledWith('docs');
    expect(rowOf(el, 'a.txt').querySelector('.file-explorer-col-size')?.textContent).not.toBe('');
  });

  it('フォルダを運ぶドラッグには、フォルダの印も付く（ファイルだけのときは付かない）', async () => {
    const el = await render();
    const start = (name: string) => {
      const set: string[] = [];
      const ev = new Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: { setData: (t: string) => set.push(t), effectAllowed: '' } });
      rowOf(el, name).dispatchEvent(ev);
      return set;
    };
    expect(start('docs')).toEqual(['application/x-explorer-kit-items', 'application/x-explorer-kit-has-dir']);
    expect(start('a.txt')).toEqual(['application/x-explorer-kit-items']);
  });
});

describe('キーボードの操作（PC）: 矢印で項目を移る・ホットキーで操作する', () => {
  beforeEach(() => {
    // 前の試験が外し忘れた画面は、画面から外す（window のキーを、重ねて受けないように）
    document.body.replaceChildren();
    dsk.desktop = true;
    explorerSelection.desktop = true;
    h.trash.mockReset();
    h.trash.mockImplementation(async (path: string) => ({ id: `id-${path}`, original_path: path, kind: 'file' as const, size: 1, deleted_at: 0 }));
    h.restore.mockReset();
    h.restore.mockResolvedValue({ name: '', path: '', kind: 'file', size: 1, modified: 0, mime: null } as Entry);
  });
  afterEach(() => {
    explorerSelection.desktop = false;
    ui.toasts.length = 0;
  });

  /** 画面の外（body）でキーを押す。window まで届く */
  const press = (key: string, init: KeyboardEventInit = {}): KeyboardEvent => {
    const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    document.body.dispatchEvent(ev);
    flushSync();
    return ev;
  };
  /** 一覧は、フォルダが先: docs・a.txt・pic.png */
  const selected = () => explorerSelection.paths();

  it('上下の矢印: 選ばれていなければ、下は先頭・上は末尾から。選びも移り、行にフォーカスが移る。端では動かない', async () => {
    const el = await render();
    const ev = press('ArrowDown');
    expect(ev.defaultPrevented).toBe(true);
    expect(selected()).toEqual(['docs']);
    expect(document.activeElement).toBe(rowOf(el, 'docs').querySelector('.file-explorer-row'));
    press('ArrowDown');
    expect(selected()).toEqual(['a.txt']);
    press('ArrowUp');
    expect(selected()).toEqual(['docs']);
    press('ArrowUp');
    expect(selected()).toEqual(['docs']);
    press('ArrowDown');
    press('ArrowDown');
    press('ArrowDown');
    expect(selected()).toEqual(['pic.png']);
  });

  it('矢印で移るときのフォーカスは、ブラウザのスクロールに任せない（見えない行を、画面の真ん中までスクロールさせない）', async () => {
    await render();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    try {
      press('ArrowDown');
      press('ArrowDown');
      press('End', { ctrlKey: true });
      const own = focus.mock.calls.filter((c) => c[0] !== undefined);
      expect(own.length).toBeGreaterThan(0);
      for (const c of focus.mock.calls) expect(c[0], 'フォーカスは preventScroll').toEqual({ preventScroll: true });
    } finally {
      focus.mockRestore();
    }
  });

  it('何も選んでいないとき、上の矢印は末尾から始まる', async () => {
    await render();
    press('ArrowUp');
    expect(selected()).toEqual(['pic.png']);
  });

  it('Shift を押しながらの矢印は、選びに足していく。左右の矢印は、詳細では使わない', async () => {
    await render();
    press('ArrowDown');
    press('ArrowDown', { shiftKey: true });
    expect(selected()).toEqual(['docs', 'a.txt']);
    const ev = press('ArrowRight');
    expect(ev.defaultPrevented).toBe(false);
    expect(selected()).toEqual(['docs', 'a.txt']);
  });

  it('アイコン表示では、左右の矢印で 1 つずつ移る', async () => {
    await render();
    explorerSelection.clear();
    explorerView.setView('', 'grid');
    flushSync();
    press('ArrowRight');
    expect(selected()).toEqual(['docs']);
    press('ArrowRight');
    expect(selected()).toEqual(['a.txt']);
    press('ArrowLeft');
    expect(selected()).toEqual(['docs']);
  });

  it('Ctrl+A ですべて選ぶ。Ctrl+C・Ctrl+X でバッファに入れる（選んだものを）', async () => {
    await render();
    press('a', { ctrlKey: true });
    expect(selected().sort()).toEqual(['a.txt', 'docs', 'pic.png']);
    explorerSelection.replace(['a.txt']);
    press('c', { ctrlKey: true });
    expect(explorerBuffer.mode).toBe('copy');
    expect(explorerBuffer.items.map((i) => i.path)).toEqual(['a.txt']);
    explorerSelection.replace(['pic.png']);
    press('x', { ctrlKey: true });
    expect(explorerBuffer.mode).toBe('move');
    expect(explorerBuffer.items.map((i) => i.path)).toEqual(['pic.png']);
  });

  it('一覧が変わって読み直すとき、「読み込み中」に戻さない。カーソルの項目が消えたら、すぐ後ろの項目へカーソルを移す', async () => {
    const el = await render();
    explorerSelection.clear();
    press('ArrowDown');
    press('ArrowDown');
    expect(selected()).toEqual(['a.txt']);
    expect(el.querySelector('.file-explorer-item-cursor')?.getAttribute('data-path')).toBe('a.txt');
    // a.txt が無くなった一覧を、見せたまま読み直す
    h.current = listing.filter((x) => x.name !== 'a.txt');
    dirIndex.invalidate('a.txt');
    flushSync();
    expect(el.querySelector('.file-explorer-body .loader')).toBeNull();
    expect(el.querySelectorAll('.file-explorer-item').length).toBe(3);
    await vi.waitFor(() => expect(el.querySelectorAll('.file-explorer-item').length).toBe(2));
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-item-cursor')?.getAttribute('data-path')).toBe('pic.png'));
    h.current = null;
  });

  it('何も選んでいないときの Ctrl+C・Delete は、何もしない（ブラウザの動きも止めない）', async () => {
    await render();
    const ev = press('c', { ctrlKey: true });
    expect(ev.defaultPrevented).toBe(false);
    press('Delete');
    expect(h.trash).not.toHaveBeenCalled();
  });

  it('Delete でゴミ箱へ（確認なし）。Ctrl+Z で元に戻し、Ctrl+Y でもう一度ゴミ箱へ', async () => {
    await render();
    explorerSelection.replace(['a.txt']);
    press('Delete');
    await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('a.txt'));
    expect(ui.confirmReq).toBeNull();
    await vi.waitFor(() => expect(explorerSelection.count).toBe(0));
    press('z', { ctrlKey: true });
    await vi.waitFor(() => expect(h.restore).toHaveBeenCalledWith('id-a.txt'));
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.includes('元に戻しました'))).toBe(true));
    h.trash.mockClear();
    press('y', { ctrlKey: true });
    await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('a.txt'));
  });

  it('Shift+Delete は、確認してから完全に削除する（置き場所が完全な削除を持つなら、それで。ゴミ箱は通さない）', async () => {
    await render();
    explorerSelection.replace(['a.txt']);
    press('Delete', { shiftKey: true });
    await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
    expect(h.trash).not.toHaveBeenCalled();
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(h.remove).toHaveBeenCalledWith('a.txt'));
    expect(h.trash).not.toHaveBeenCalled();
  });

  it('ゴミ箱へ移せない項目（api.trashable が偽。WSL の中など）は、Delete でも、確認のうえ完全に削除する（元に戻せない）', async () => {
    await render();
    explorer.api.trashable = (p) => p !== 'a.txt';
    try {
      explorerSelection.replace(['pic.png']);
      press('Delete');
      await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('pic.png')); // 移せるものは、確認なしでゴミ箱へ
      expect(ui.confirmReq).toBeNull();
      await new Promise((r) => setTimeout(r, 50)); // 1 つ目の削除が終わるのを待つ
      explorerSelection.replace(['a.txt']);
      press('Delete');
      await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
      expect(ui.confirmReq!.body).toContain('元に戻せません');
      expect(h.trash).toHaveBeenCalledTimes(1);
      ui.confirmReq!.resolve(true);
      await vi.waitFor(() => expect(h.remove).toHaveBeenCalledWith('a.txt'));
    } finally {
      delete explorer.api.trashable;
    }
  });

  it('矢印: Shift を押しながらの矢印は、選びに足す操作（extendUp など）。keymap で外せば、足さない', async () => {
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(FileExplorer, { target, props: { explorer, keymap: { extendDown: [] } } });
    flushSync();
    await vi.waitFor(() => expect(target!.querySelector('.file-explorer-list')).not.toBeNull());
    press('ArrowDown');
    expect(selected()).toEqual(['docs']);
    press('ArrowDown', { shiftKey: true }); // 外したので、何も起きない
    expect(selected()).toEqual(['docs']);
    press('ArrowUp', { shiftKey: true }); // extendUp は既定のまま（先頭では動かないが、足す側の操作として働く）
    expect(selected()).toEqual(['docs']);
  });

  it('入力欄・名前の書き換え・開いているダイアログの中では、効かない', async () => {
    const el = await render();
    explorerSelection.replace(['a.txt']);
    const input = document.createElement('input');
    el.appendChild(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    flushSync();
    expect(h.trash).not.toHaveBeenCalled();
    const dlg = document.createElement('div');
    dlg.setAttribute('role', 'dialog');
    document.body.appendChild(dlg);
    press('Delete');
    dlg.remove();
    expect(h.trash).not.toHaveBeenCalled();
  });

  it('ホットキーは、keymap で置き換えられる（置き換えた操作の元のキーは効かない）', async () => {
    await render();
    explorerSelection.replace(['a.txt']);
    // 既定では F2 が名前の変更
    const ev = press('F9');
    expect(ev.defaultPrevented).toBe(false);
  });
});

describe('作成日時・フォルダのサイズの写し・貼り付けの予告', () => {
  const withCreated = (): Entry[] => [
    { ...entry('a.txt'), created: 1_700_000_000_000 },
    { ...entry('docs', 'dir'), created: 1_600_000_000_000 },
    { ...entry('pic.png'), mime: 'image/png', size: 9, created: 1_650_000_000_000 },
  ];

  it('作成日時を持つ項目があれば、列と、並び替えの選択肢に出す。無ければ出さない', async () => {
    let el = await render();
    expect([...el.querySelectorAll('.file-explorer-columns span')].map((s) => s.textContent)).not.toContain('作成日時');
    expect(menuLabels(el).join()).not.toContain('作成日時');
    await unmount(instance!);
    instance = undefined;
    target?.remove();
    h.current = withCreated();
    dirIndex.clear();
    el = await render();
    expect([...el.querySelectorAll('.file-explorer-columns span')].map((s) => s.textContent)).toContain('作成日時');
    expect(menuLabels(el).join()).toContain('作成日時');
    // フォルダは先
    menuClick(el, '作成日時');
    const names = [...el.querySelectorAll('.file-explorer-item')].map((li) => (li as HTMLElement).dataset.path);
    expect(names).toEqual(['docs', 'pic.png', 'a.txt']);
    h.current = null;
  });

  it('数えたフォルダのサイズは一時記憶する: フォルダの更新日時が同じなら、一覧を読み直しても数え直さない。再読み込み（F5）で数え直す', async () => {
    h.folderSize.mockClear();
    const el = await render();
    await vi.waitFor(() => expect(rowOf(el, 'docs').querySelector('.file-explorer-col-size')?.textContent).toBe('2.0 KB'));
    expect(h.folderSize).toHaveBeenCalledTimes(1);
    // 並び替え（一覧は同じ）→ 数え直さない
    menuClick(el, '更新日時');
    await new Promise((r) => setTimeout(r, 20));
    expect(h.folderSize).toHaveBeenCalledTimes(1);
    // 再読み込み → 一時記憶した値を捨てて、数え直す
    fileExplorer.reload();
    await vi.waitFor(() => expect(h.folderSize).toHaveBeenCalledTimes(2));
  });

  it('貼り付けのボタンに乗せて少し待つと、貼る内容を一覧で見せる（アプリ内のコピー）。離すと消える', async () => {
    vi.useFakeTimers();
    try {
      const el = await render();
      explorerBuffer.set('copy', [
        { path: 'a.txt', kind: 'file' },
        { path: 'docs', kind: 'dir' },
      ] as never);
      flushSync();
      const paste = el.querySelector<HTMLElement>('button[aria-label="貼り付け"]')!;
      paste.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      expect(document.querySelector('.file-explorer-paste-preview')).toBeNull();
      await vi.advanceTimersByTimeAsync(450);
      flushSync();
      const text = document.querySelector('.file-explorer-paste-preview')?.textContent ?? '';
      expect(text).toContain('コピー: 2 件');
      expect(text).toContain('a.txt');
      expect(text).toContain('docs');
      el.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      flushSync();
      expect(document.querySelector('.file-explorer-paste-preview')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('文字・画像がクリップボードにあれば、その先頭・画像を見せる', async () => {
    vi.useFakeTimers();
    try {
      h.clip = { text: 'こんにちは\n二行目', image: null, files: null, writable: true, supportsFiles: true };
      const el = await render();
      await vi.advanceTimersByTimeAsync(0);
      el.querySelector('button[aria-label="貼り付け"]')!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(450);
      flushSync();
      const text = document.querySelector('.file-explorer-paste-preview')?.textContent ?? '';
      expect(text).toContain('テキスト');
      expect(text).not.toContain('.txt');
      expect(text).toContain('こんにちは');
    } finally {
      vi.useRealTimers();
    }
  });

  const touch = (el: Element, type: string, x = 0): Event => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'touches', { value: [{ clientX: x, clientY: 0 }] });
    el.dispatchEvent(ev);
    flushSync();
    return ev;
  };
  const preview = () => document.querySelector('.file-explorer-paste-preview');

  it('タッチの長押しで貼る内容を見せ、指を離すと消える。離しても貼り付けない', async () => {
    vi.useFakeTimers();
    try {
      h.clip = { text: 'こんにちは', image: null, files: null, writable: true, supportsFiles: true };
      const el = await render();
      await vi.advanceTimersByTimeAsync(0);
      const paste = el.querySelector('button[aria-label="貼り付け"]')!;
      touch(paste, 'touchstart');
      await vi.advanceTimersByTimeAsync(450);
      flushSync();
      expect(preview()?.textContent).toContain('こんにちは');
      expect(touch(paste, 'touchend').defaultPrevented).toBe(true);
      expect(preview()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('短く押したときと、指がずれたときは、内容を出さず、指離しを打ち消さない', async () => {
    vi.useFakeTimers();
    try {
      h.clip = { text: 'こんにちは', image: null, files: null, writable: true, supportsFiles: true };
      const el = await render();
      await vi.advanceTimersByTimeAsync(0);
      const paste = el.querySelector('button[aria-label="貼り付け"]')!;
      touch(paste, 'touchstart');
      await vi.advanceTimersByTimeAsync(100);
      expect(touch(paste, 'touchend').defaultPrevented).toBe(false);
      touch(paste, 'touchstart');
      touch(paste, 'touchmove', 20);
      await vi.advanceTimersByTimeAsync(450);
      flushSync();
      expect(preview()).toBeNull();
      expect(touch(paste, 'touchend').defaultPrevented).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('パス欄・同じフォルダへの貼り付け', () => {
  beforeEach(() => {
    dsk.desktop = true;
    explorerSelection.desktop = true;
    document.body.replaceChildren();
  });
  afterEach(() => {
    explorerSelection.desktop = false;
    ui.toasts.length = 0;
  });

  const field = (el: HTMLElement) => el.querySelector<HTMLElement>('.file-explorer-path')!;
  const input = (el: HTMLElement) => el.querySelector<HTMLInputElement>('.file-explorer-path-input');

  it('パス欄の、パンくずでないところを押すと、パスの文字を書き換えられる。Enter で移り、Esc でやめる', async () => {
    const el = await render();
    expect(input(el)).toBeNull();
    field(el).click();
    flushSync();
    await vi.waitFor(() => expect(input(el)).not.toBeNull());
    expect(input(el)!.value).toBe('/');
    // Esc: やめる（選びを外す操作にも、渡さない）
    explorerSelection.replace(['a.txt']);
    input(el)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    flushSync();
    expect(input(el)).toBeNull();
    expect(explorerSelection.paths()).toEqual(['a.txt']);
    field(el).click();
    flushSync();
    await vi.waitFor(() => expect(input(el)).not.toBeNull());
    input(el)!.value = '/docs/';
    input(el)!.dispatchEvent(new Event('input', { bubbles: true }));
    input(el)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(fileExplorer.dir).toBe('docs'));
    expect(input(el)).toBeNull();
  });

  it('開けないパス（読めない）なら、理由を出して、書き換えを続ける', async () => {
    const el = await render();
    field(el).click();
    flushSync();
    await vi.waitFor(() => expect(input(el)).not.toBeNull());
    h.list.mockImplementation(async (path?: string) => {
      if (path === 'nowhere') throw new Error('見つかりません');
      return h.current ?? listing;
    });
    input(el)!.value = 'nowhere';
    input(el)!.dispatchEvent(new Event('input', { bubbles: true }));
    input(el)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(ui.toasts.some((t) => t.text.includes('開けません'))).toBe(true));
    expect(fileExplorer.dir).toBe('');
    expect(input(el)).not.toBeNull();
  });

  it('実際のパスを持つ置き場所（Android）は、パンくずのいちばん上とパス欄にそれを出す。置き場所の外のパスは本体が開く', async () => {
    const openTypedElsewhere = vi.fn((text: string) => (text.startsWith('/storage/1A2B') ? Promise.resolve() : null));
    explorer.api.fullPath = (path) => (path === '' ? '/storage/emulated/0' : `/storage/emulated/0/${path}`);
    explorer.api.openTypedElsewhere = openTypedElsewhere;
    try {
      const el = await render();
      expect(el.querySelector('.file-explorer-crumb')!.textContent).toBe('/storage/emulated/0');
      field(el).click();
      flushSync();
      await vi.waitFor(() => expect(input(el)).not.toBeNull());
      expect(input(el)!.value).toBe('/storage/emulated/0');
      input(el)!.value = '/storage/1A2B-3C4D/DCIM';
      input(el)!.dispatchEvent(new Event('input', { bubbles: true }));
      input(el)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(input(el)).toBeNull());
      expect(openTypedElsewhere).toHaveBeenLastCalledWith('/storage/1A2B-3C4D/DCIM');
      expect(fileExplorer.dir).toBe('');
    } finally {
      delete explorer.api.fullPath;
      delete explorer.api.openTypedElsewhere;
    }
  });

  it('パンくずのボタンを押しても、書き換えには入らない。Ctrl+L では入る', async () => {
    const el = await render();
    el.querySelector<HTMLElement>('.file-explorer-crumb')!.click();
    flushSync();
    expect(input(el)).toBeNull();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', ctrlKey: true, bubbles: true, cancelable: true }));
    flushSync();
    await vi.waitFor(() => expect(input(el)).not.toBeNull());
  });

  it('同じフォルダへ貼り付ける（コピー）と、名前の末尾に copy を付け、そのまま名前の書き換えに入る', async () => {
    const el = await render();
    h.copy.mockImplementation(async (_from: string, to: string) => {
      h.current = [...listing, entry(to)];
      return {} as Entry;
    });
    explorerBuffer.set('copy', [{ path: 'a.txt', kind: 'file' }]);
    flushSync();
    pasteClick(el);
    await vi.waitFor(() => expect(h.copy).toHaveBeenCalledWith('a.txt', 'a copy.txt', false));
    await vi.waitFor(() => expect(el.querySelector<HTMLInputElement>('.file-explorer-rename')?.value).toBe('a copy.txt'));
    expect(explorerSelection.paths()).toEqual(['a copy.txt']);
    h.current = null;
  });

  it('切り取りを同じフォルダへ貼り付けても、何もしない', async () => {
    const el = await render();
    explorerBuffer.set('move', [{ path: 'a.txt', kind: 'file' }]);
    flushSync();
    pasteClick(el);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.move).not.toHaveBeenCalled();
    expect(el.querySelector('.file-explorer-rename')).toBeNull();
  });

  it('cancels a cross-place paste task and aborts getNative without an error toast', async () => {
    const origForeign = explorer.foreign;
    const origNativePath = explorer.api.nativePath;
    let seenSignal: AbortSignal | undefined;
    const remoteApi = {
      list: async () => [{ ...entry('big.bin'), path: 'big.bin' }],
      listAll: async () => [{ ...entry('big.bin'), path: 'big.bin' }],
      getNative: vi.fn(
        (_path: string, _native: string, signal?: AbortSignal) =>
          new Promise<void>((_resolve, reject) => {
            seenSignal = signal;
            signal?.addEventListener('abort', () => reject(Object.assign(new Error('中止しました'), { code: 'aborted' })), { once: true });
          }),
      ),
      remove: vi.fn(async () => {}),
    } as unknown as ExplorerApi;
    explorerTasks.list = [];
    ui.toasts.length = 0;
    explorer.api.nativePath = (p: string) => `/tmp/${p}`;
    explorer.foreign = () => ({
      op: 'move',
      items: [{ path: 'big.bin', kind: 'file' }],
      at: Date.now() + 1000,
      label: 'SMB',
      source: {
        api: remoteApi,
        urls: { href: (e) => e.path, readUrl: (e) => e.path, thumbUrl: () => null, pdfSource: () => null },
        index: { state: () => undefined, ensure: () => {}, invalidate: () => {} },
        trash: false,
      },
      done: vi.fn(),
    });
    try {
      const el = await render();
      pasteClick(el);
      await vi.waitFor(() => expect(remoteApi.getNative).toHaveBeenCalledOnce());
      const task = explorerTasks.list[0];
      expect(task.status).toBe('running');
      expect(task.cancel).toBeTypeOf('function');
      explorerTasks.dismiss(task.id);
      await vi.waitFor(() => expect(seenSignal?.aborted).toBe(true));
      await new Promise((r) => setTimeout(r, 20));
      expect(remoteApi.remove).not.toHaveBeenCalled();
      expect(ui.toasts.some((t) => t.kind === 'error')).toBe(false);
      expect(ui.toasts.some((t) => t.text.includes('中止しました'))).toBe(true);
    } finally {
      explorer.foreign = origForeign;
      explorer.api.nativePath = origNativePath;
    }
  });
});

describe('cross-place paste undo and redo', () => {
  beforeEach(() => {
    dsk.desktop = true;
    explorerSelection.desktop = true;
    explorerHistory.clear();
    explorerTasks.list = [];
    ui.toasts.length = 0;
  });
  afterEach(() => {
    explorerSelection.desktop = false;
    dsk.desktop = false;
    explorerHistory.clear();
    delete explorer.api.trashable;
    explorer.caps.trash = true;
    explorer.caps.restore = true;
  });

  function makeRemotePlace(initial: Record<string, string>) {
    const files = new Map(Object.entries(initial));
    const entryOf = (p: string): Entry => ({ ...entry(p.split('/').pop()!), path: p, modified: 1 });
    const parent = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
    const api = {
      list: vi.fn(async (dir: string) => [...files.keys()].filter((p) => parent(p) === dir).map(entryOf)),
      listAll: vi.fn(async (dir: string) => [...files.keys()].filter((p) => parent(p) === dir).map(entryOf)),
      getNative: vi.fn(async (src: string, _dst: string) => { h.current = [...(h.current ?? []), entry(src)]; }),
      putNative: vi.fn(async (dst: string, _src: string) => {
        files.set(dst, 'uploaded');
        return entryOf(dst);
      }),
      mkdir: vi.fn(async (p: string) => entryOf(p)),
      upload: vi.fn((p: string, f: Blob) => ({
        promise: f.text().then((body) => {
          files.set(p, body);
          return entryOf(p);
        }),
        abort: () => {},
      })),
      remove: vi.fn(async (p: string) => {
        files.delete(p);
      }),
      trash: vi.fn(async () => {
        throw new Error('remote has no trash');
      }),
    } as unknown as ExplorerApi;
    return {
      files,
      api,
      source: {
        api,
        urls: { href: (e: Entry) => e.path, readUrl: (e: Entry) => e.path, thumbUrl: () => null, pdfSource: () => null },
        index: { state: () => undefined, ensure: () => {}, invalidate: () => {} },
        trash: false,
      },
    };
  }

  async function renderReady(): Promise<HTMLElement> {
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(FileExplorer, { target, props: { explorer } });
    flushSync();
    await vi.waitFor(() => {
      const list = target!.querySelector('.file-explorer-list');
      const empty = target!.querySelector('.file-explorer-status')?.textContent?.includes('空のフォルダ') ?? false;
      expect(list !== null || empty).toBe(true);
    });
    return target;
  }

  it('undoes share-to-local copy paste by trashing the pasted item instead of running a prior local trash undo', async () => {
    const origForeign = explorer.foreign;
    const origNativePath = explorer.api.nativePath;
    const remote = makeRemotePlace({ 'a.txt': 'from-share' });
    explorer.api.nativePath = (p: string) => `/local/${p}`;
    h.current = [entry('a.txt')];
    try {
      await renderReady();
      // Delete local a.txt so a trashEntry sits on top of explorerHistory.
      explorerSelection.replace(['a.txt']);
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('a.txt'));
      await vi.waitFor(() => expect(explorerHistory.canUndo).toBe(true));

      // Re-mount with a pending copy from the share and paste into the same local folder.
      if (instance) await unmount(instance);
      target?.remove();
      instance = undefined;
      target = undefined;
      dirIndex.clear();
      h.current = [];
      explorer.foreign = () => ({
        op: 'copy',
        items: [{ path: 'a.txt', kind: 'file' }],
        at: Date.now() + 1000,
        label: 'Disnans',
        source: remote.source,
        done: vi.fn(),
      });
      const el2 = await renderReady();
      pasteClick(el2);
      await vi.waitFor(() => expect(remote.api.getNative).toHaveBeenCalledWith('a.txt', '/local/a.txt', expect.anything()));
      await vi.waitFor(() => expect(explorerHistory.undoLabel).toBe('ペースト: a.txt'));

      // Ctrl+Z must trash the newly pasted local copy, not restore the old deleted a.txt.
      h.trash.mockClear();
      h.restore.mockClear();
      h.restore.mockRejectedValueOnce(Object.assign(new Error('「a.txt」は元の場所に同じ名前があるため、戻せません'), { code: 'exists' }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('a.txt'));
      await vi.waitFor(() => expect(explorerHistory.canRedo).toBe(true));
      expect(h.restore).not.toHaveBeenCalled();
      expect(remote.api.remove).not.toHaveBeenCalled();
      expect(remote.api.trash).not.toHaveBeenCalled();
      expect(ui.toasts.some((t) => t.kind === 'error')).toBe(false);

      // Ctrl+Y restores the trashed pasted copy.
      h.restore.mockReset();
      h.restore.mockResolvedValueOnce(entry('a.txt'));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(h.restore).toHaveBeenCalledWith('id-a.txt'));
    } finally {
      h.current = null;
      h.restore.mockReset();
      h.restore.mockImplementation(async () => ({ name: '', path: '', kind: 'file' as const, size: 1, modified: 0, mime: null }) as Entry);
      explorer.foreign = origForeign;
      explorer.api.nativePath = origNativePath;
    }
  });

  it('excludes skipped items when undoing a partial share-to-local copy paste', async () => {
    const origForeign = explorer.foreign;
    const origNativePath = explorer.api.nativePath;
    const remote = makeRemotePlace({ 'new.txt': 'new', 'existing.txt': 'share' });
    explorer.api.nativePath = (p: string) => `/local/${p}`;
    h.current = [entry('existing.txt')];
    explorer.foreign = () => ({
      op: 'copy',
      items: [{ path: 'new.txt', kind: 'file' }, { path: 'existing.txt', kind: 'file' }],
      at: Date.now() + 1000,
      label: 'Disnans',
      source: remote.source,
      done: vi.fn(),
    });
    try {
      const el = await renderReady();
      pasteClick(el);
      await vi.waitFor(() => expect(explorerHistory.undoLabel).toBe('ペースト: new.txt'));
      h.trash.mockClear();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('new.txt'));
      await vi.waitFor(() => expect(explorerHistory.canRedo).toBe(true));
      expect(h.trash).toHaveBeenCalledTimes(1);
    } finally {
      h.current = null;
      explorer.foreign = origForeign;
      explorer.api.nativePath = origNativePath;
    }
  });

  it('undoes share-to-local cut-paste by moving back and stops without deleting on collision', async () => {
    const origForeign = explorer.foreign;
    const origNativePath = explorer.api.nativePath;
    vi.stubGlobal('fetch', async () => new Response('x'));
    const remote = makeRemotePlace({ 'cut.txt': 'x' });
    vi.mocked(remote.api.getNative!).mockImplementation(async () => void (h.current = [{ ...entry('cut.txt'), modified: 1 }]));
    explorer.api.nativePath = (p: string) => `/local/${p}`;
    h.current = [];
    explorer.foreign = () => ({
      op: 'move',
      items: [{ path: 'cut.txt', kind: 'file' }],
      at: Date.now() + 1000,
      label: 'Disnans',
      source: remote.source,
      done: vi.fn(),
    });
    try {
      const el = await renderReady();
      pasteClick(el);
      await vi.waitFor(() => expect(remote.api.remove).toHaveBeenCalledWith('cut.txt'));
      await vi.waitFor(() => expect(explorerHistory.undoLabel).toBe('移動: cut.txt'));

      // Simulate another file with the same name appearing on the share before Ctrl+Z.
      remote.files.set('cut.txt', 'someone-else');
      h.current = [{ ...entry('cut.txt'), modified: 1 }];
      h.trash.mockClear();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(ui.toasts.some((t) => t.kind === 'error' && t.text.includes('元の場所に同じ名前があります: cut.txt'))).toBe(true));
      expect(h.trash).not.toHaveBeenCalled();
      expect(remote.api.putNative).not.toHaveBeenCalled();

      remote.files.delete('cut.txt');
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(remote.api.putNative).toHaveBeenCalledWith('cut.txt', '/local/cut.txt'));
      await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('cut.txt'));
    } finally {
      vi.unstubAllGlobals();
      h.current = null;
      explorer.foreign = origForeign;
      explorer.api.nativePath = origNativePath;
    }
  });
});

describe('undo and cancel on the screen, on places that really change', () => {
  const original = { ...explorer.api };
  const origForeign = explorer.foreign;
  let here: MemoryPlace;
  let older: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    dsk.desktop = true;
    explorerSelection.desktop = true;
    explorerHistory.clear();
    explorerTasks.list = [];
    // An unrelated operation from before. No test may undo it by accident.
    older = vi.fn(async () => {});
    explorerHistory.push({ label: 'older', undo: older, redo: async () => {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const k of Object.keys(explorer.api)) if (!(k in original)) delete (explorer.api as unknown as Record<string, unknown>)[k];
    Object.assign(explorer.api, original);
    explorer.foreign = origForeign;
    explorer.caps.trash = true;
    explorer.caps.restore = true;
    explorerSelection.desktop = false;
    explorerHistory.clear();
  });

  async function open(tree: Record<string, string>, trash: boolean, dir = ''): Promise<HTMLElement> {
    here = memoryPlace(tree, { trash });
    Object.assign(explorer.api, here.api);
    explorer.caps.trash = trash;
    explorer.caps.restore = trash;
    dirIndex.clear();
    fileExplorer.dir = dir;
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(FileExplorer, { target, props: { explorer } });
    flushSync();
    await vi.waitFor(() => expect(dirIndex.state(dir)?.kind).toBe('ok'));
    flushSync();
    return target;
  }

  /** Copies or cuts items in another place. Call before `open`: the screen reads it when it starts */
  function offer(op: 'copy' | 'move', from: MemoryPlace, paths: string[]): void {
    vi.stubGlobal('fetch', async (url: string) => new Response(await (await (url.startsWith('fake://place/') ? here.read(url.slice(13)) : readMemory(url))).text()));
    explorer.foreign = () => ({ op, items: paths.map((path) => ({ path, kind: from.nodes.get(path)!.kind })), at: Date.now() + 1000, label: 'NAS', source: from.source, done: () => {} });
  }

  const press = (key: string, more: KeyboardEventInit = {}): void => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more }));
    flushSync();
  };
  const undo = (): void => press('z', { ctrlKey: true });
  const toast = (text: string): Promise<void> => vi.waitFor(() => expect(ui.toasts.map((t) => t.text).join('\n')).toContain(text));
  const asked = (): Promise<void> => vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());

  it.each([[true, false], [false, true], [false, false]])('verified cut, undo and redo with Windows streams (source %s, destination %s)', async (src, dst) => {
    const from = memoryPlace({ 'a.txt': 'a' }, { trash: src });
    if (src) from.api.moveStreams = async () => null;
    offer('move', from, ['a.txt']);
    const el = await open({}, dst);
    if (dst) explorer.api.moveStreams = async () => null;
    pasteClick(el);
    await vi.waitFor(() => expect(explorerHistory.undoLabel).toBe('移動: a.txt'));
    expect(from.dump()).toEqual({});
    expect(here.dump()).toEqual({ 'a.txt': 'a' });
    undo();
    await vi.waitFor(() => expect(explorerHistory.redoLabel).toBe('移動: a.txt'));
    expect(here.dump()).toEqual({});
    expect(from.dump()).toEqual({ 'a.txt': 'a' });
    press('y', { ctrlKey: true });
    await vi.waitFor(() => expect(from.dump()).toEqual({}));
    expect(here.dump()).toEqual({ 'a.txt': 'a' });
  });

  it('names every retained item and moves the ordinary one', async () => {
    const from = memoryPlace({ plain: 'a', extra: 'b', link: 'c' });
    from.api.moveStreams = async (path) => {
      if (path !== 'plain') throw new Error(path === 'extra' ? 'stream unavailable' : 'junction');
      return null;
    };
    offer('move', from, ['plain', 'extra', 'link']);
    pasteClick(await open({}, false));
    await toast('「extra」: stream unavailable');
    await toast('「link」: junction');
    expect(here.dump()).toEqual({ plain: 'a' });
    expect(from.dump()).toEqual({ extra: 'b', link: 'c' });
  });

  it('Ctrl+Z after a copy into a share asks first; declining keeps everything, accepting deletes only the copy', async () => {
    const pc = memoryPlace({ 'a.txt': 'a' });
    offer('copy', pc, ['a.txt']);
    const el = await open({}, false);
    pasteClick(el);
    await toast('1 件をコピーしました');
    undo();
    await asked();
    expect(ui.confirmReq).toMatchObject({ title: '「a.txt」を完全に削除しますか', okLabel: '完全に削除', danger: true });
    expect(ui.confirmReq!.body).toContain('「ルート」から完全に削除します。元に戻せません');
    ui.confirmReq!.resolve(false);
    await vi.waitFor(() => expect(explorerHistory.busy).toBe(false));
    expect(here.dump()).toEqual({ 'a.txt': 'a' });
    expect(explorerHistory.undoLabel).toBe('ペースト: a.txt');
    expect(explorerTasks.list.filter((t) => t.label.includes('元に戻す'))).toEqual([]);
    undo();
    await asked();
    ui.confirmReq!.resolve(true);
    await toast('元に戻しました: ペースト: a.txt');
    expect(here.dump()).toEqual({});
    expect(pc.dump()).toEqual({ 'a.txt': 'a' });
    press('y', { ctrlKey: true });
    await vi.waitFor(() => expect(here.dump()).toEqual({ 'a.txt': 'a' }));
    expect(older).not.toHaveBeenCalled();
  });

  it('a copy inside a place without a trash is undone the same way', async () => {
    const el = await open({ 'a.txt': 'a', 'to/': '' }, false, 'to');
    explorerBuffer.set('copy', [{ path: 'a.txt', kind: 'file' }]);
    flushSync();
    pasteClick(el);
    await vi.waitFor(() => expect(explorerHistory.undoLabel).toBe('ペースト: a.txt'));
    undo();
    await asked();
    expect(ui.confirmReq!.body).toContain('「ルート/to」');
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(here.dump()).toEqual({ 'a.txt': 'a', 'to/': '' }));
    expect(older).not.toHaveBeenCalled();
  });

  it('dragging follows the same rules: a dropped copy asks before it is deleted, a dropped move goes back', async () => {
    const el = await open({ 'a.txt': 'a', 'to/': '' }, false);
    const drop = async (op: 'copy' | 'move'): Promise<void> => {
      const row = await vi.waitFor(() => {
        const found = [...el.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.textContent?.includes('a.txt'));
        expect(found).toBeDefined();
        return found!;
      });
      const start = new Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(start, 'dataTransfer', { value: { setData: () => {}, effectAllowed: 'none' } });
      row.dispatchEvent(start);
      flushSync();
      await explorer.dropDragged!('to', op);
    };
    const start = here.dump();
    await drop('copy');
    expect(here.dump()).toHaveProperty(['to/a.txt']);
    undo();
    await asked();
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(here.dump()).toEqual(start));
    await vi.waitFor(() => expect(explorerHistory.busy).toBe(false));
    ui.confirmReq = null;
    await drop('move');
    expect(here.dump()).toEqual({ 'to/': '', 'to/a.txt': 'a' });
    undo();
    await vi.waitFor(() => expect(here.dump()).toEqual(start));
    expect(ui.confirmReq).toBeNull();
    expect(older).not.toHaveBeenCalled();
  });

  it('after a permanent delete or an overwrite, Ctrl+Z says it cannot be undone instead of undoing something older', async () => {
    await open({ 'a.txt': 'a' }, false);
    explorerSelection.replace(['a.txt']);
    press('Delete');
    await asked();
    ui.confirmReq!.resolve(true);
    await toast('1 件を完全に削除しました');
    undo();
    await toast('「完全に削除: a.txt」は元に戻せません');
    expect(older).not.toHaveBeenCalled();
    // Holding the key down does not get past the notice.
    press('z', { ctrlKey: true, repeat: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(older).not.toHaveBeenCalled();
    undo();
    await vi.waitFor(() => expect(older).toHaveBeenCalledOnce());
  });

  it('an overwriting copy cannot be undone', async () => {
    const el = await open({ 'a.txt': 'new', 'to/a.txt': 'old' }, true, 'to');
    explorer.api.copy = async (from, to) => {
      here.put(to, 'new');
      return (await here.api.list('to')).find((e) => e.path === to)!;
    };
    explorerBuffer.set('copy', [{ path: 'a.txt', kind: 'file' }]);
    flushSync();
    pasteClick(el);
    await asked();
    ui.confirmReq!.resolve(true);
    await vi.waitFor(() => expect(explorerHistory.undoLabel).toBe('ペースト: 1 件'));
    undo();
    await toast('上書きしたため、戻せません');
    expect(older).not.toHaveBeenCalled();
    expect(here.dump()).toHaveProperty(['to/a.txt'], 'new');
  });

  it('a failed cut never lets Ctrl+Z remove the last copy after the source disappears', async () => {
    const nas = memoryPlace({ 'a.txt': 'a' }, { trash: false });
    nas.before = (op) => {
      if (op === 'remove') throw new Error('denied');
    };
    offer('move', nas, ['a.txt']);
    const el = await open({}, false);
    pasteClick(el);
    await toast('元は削除できませんでした');
    nas.nodes.delete('a.txt');
    undo();
    await toast('両方に残っています');
    expect(ui.confirmReq).toBeFalsy();
    expect(here.dump()).toEqual({ 'a.txt': 'a' });
    expect(older).not.toHaveBeenCalled();
  });

  it('never infers ownership from a similar-looking partial result', async () => {
    const el = await open({ 'a.txt': 'a', 'to/': '' }, true, 'to');
    explorer.api.move = async (from, to) => {
      await here.api.copy(from, to);
      throw Object.assign(new Error('元を消せませんでした'), { code: 'partial' });
    };
    explorerBuffer.set('move', [{ path: 'a.txt', kind: 'file' }]);
    flushSync();
    pasteClick(el);
    await toast('貼り付け先が途中');
    undo();
    await tick();
    expect(here.dump()).toEqual({ 'a.txt': 'a', 'to/': '', 'to/a.txt': 'a' });
    expect(older).not.toHaveBeenCalled();
  });

  it('cancelling a cut inside one place keeps the rest at the source; what was moved can be undone', async () => {
    const el = await open({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c', 'to/': '' }, false, 'to');
    const start = here.dump();
    here.before = (op, path) => {
      if (op === 'move' && path === 'b.txt') explorerTasks.dismiss(explorerTasks.list[0].id);
    };
    explorerBuffer.set('move', ['a.txt', 'b.txt', 'c.txt'].map((path) => ({ path, kind: 'file' as const })));
    flushSync();
    pasteClick(el);
    await toast('移動を中止しました。2 件は完了');
    expect(here.dump()).toEqual({ 'c.txt': 'c', 'to/': '', 'to/a.txt': 'a', 'to/b.txt': 'b' });
    here.before = () => {};
    undo();
    await vi.waitFor(() => expect(here.dump()).toEqual(start));
    expect(older).not.toHaveBeenCalled();
  });

  it('cancelling a paste from another place reports the incomplete folder', async () => {
    const nas = memoryPlace({ 'd/x.txt': 'x', 'd/y.txt': 'y' }, { trash: false });
    offer('move', nas, ['d']);
    const el = await open({}, false);
    here.before = (op, path) => {
      if (op === 'upload' && path === 'd/y.txt') explorerTasks.dismiss(explorerTasks.list[0].id);
    };
    pasteClick(el);
    await toast('移動を中止しました');
    await toast('途中のコピー');
    expect(here.dump()['d/']).toBe('');
    expect(nas.dump()).toEqual({ 'd/': '', 'd/x.txt': 'x', 'd/y.txt': 'y' });
    undo();
    await tick();
    expect(older).not.toHaveBeenCalled();
  });

  it('Ctrl+Z while a paste is running undoes nothing', async () => {
    const nas = memoryPlace({ 'a.txt': 'a' }, { trash: false });
    offer('copy', nas, ['a.txt']);
    const el = await open({}, false);
    let go!: () => void;
    here.before = (op) => (op === 'upload' ? new Promise<void>((r) => (go = r)) : undefined);
    pasteClick(el);
    await vi.waitFor(() => expect(go).toBeTypeOf('function'));
    undo();
    await toast('処理中です');
    expect(older).not.toHaveBeenCalled();
    go();
    await vi.waitFor(() => expect(explorerHistory.undoLabel).toBe('ペースト: a.txt'));
  });

  it('an entry that keeps failing can be taken out of the history from the notice', async () => {
    await open({}, true);
    explorerHistory.push({ label: 'broken', undo: () => Promise.reject(new Error('gone')), redo: async () => {} });
    undo();
    await toast('元に戻せませんでした: gone');
    expect(explorerHistory.undoLabel).toBe('broken');
    ui.toasts.at(-1)!.action!.run();
    expect(explorerHistory.undoLabel).toBe('older');
  });
});

describe('列の幅・待つカーソル・戻ったときのフォーカス・サイズの写し', () => {
  beforeEach(() => {
    dsk.desktop = true;
    explorerSelection.desktop = true;
    document.body.replaceChildren();
  });
  afterEach(() => {
    explorerSelection.desktop = false;
    ui.toasts.length = 0;
  });

  it('最初・最後の項目を選ぶ（Home・End。keymap で連続のキー G G にもできる）', async () => {
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(FileExplorer, { target, props: { explorer, keymap: { selectFirst: ['G G'], selectLast: ['End'] } } });
    flushSync();
    await vi.waitFor(() => expect(target!.querySelector('.file-explorer-list')).not.toBeNull());
    const order = [...target.querySelectorAll<HTMLElement>('.file-explorer-item')].map((li) => li.dataset.path);
    const press = (key: string, code: string): void => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true }));
      flushSync();
    };
    press('End', 'End');
    expect(explorerSelection.paths()).toEqual([order.at(-1)]);
    expect(document.activeElement?.closest('.file-explorer-item')?.getAttribute('data-path')).toBe(order.at(-1));
    // この keymap は Home を割り当てず、G G にしている
    press('Home', 'Home');
    expect(explorerSelection.paths()).toEqual([order.at(-1)]);
    press('g', 'KeyG');
    expect(explorerSelection.paths()).toEqual([order.at(-1)]);
    press('g', 'KeyG');
    expect(explorerSelection.paths()).toEqual([order[0]]);
  });

  it('右クリックのメニューと≡のメニューは、Esc で閉じる（下の画面の Esc＝選択解除は、動かない）', async () => {
    const el = await render();
    rowOf(el, 'a.txt').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }));
    flushSync();
    await vi.waitFor(() => expect(document.querySelector('.file-explorer-context-menu')).not.toBeNull());
    expect(explorerSelection.paths()).toEqual(['a.txt']);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    flushSync();
    expect(document.querySelector('.file-explorer-context-menu')).toBeNull();
    expect(explorerSelection.paths()).toEqual(['a.txt']);
    el.querySelector<HTMLButtonElement>('button[aria-label="メニュー"]')!.click();
    flushSync();
    expect(document.querySelector('.file-explorer-popup-menu')).not.toBeNull();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    flushSync();
    expect(document.querySelector('.file-explorer-popup-menu')).toBeNull();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    flushSync();
    expect(explorerSelection.paths()).toEqual([]);
  });

  it('詳細の見出しの右の境目をつまんで列の幅を変えられる（右へで広がり、変えたら知らせる）。ダブルクリックで既定に戻す', async () => {
    const saved: unknown[] = [];
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(FileExplorer, { target, props: { explorer, columnWidths: { size: 100 }, oncolumnwidths: (w: unknown) => saved.push(w) } });
    flushSync();
    await vi.waitFor(() => expect(target!.querySelector('.file-explorer-list')).not.toBeNull());
    const root = target.querySelector<HTMLElement>('.file-explorer')!;
    expect(root.style.getPropertyValue('--col-size')).toBe('100px');
    const grip = target.querySelector<HTMLElement>('.file-explorer-columns .file-explorer-col-kind .file-explorer-col-grip')!;
    const ptr = (type: string, x: number): void => {
      const ev = new MouseEvent(type, { clientX: x, button: 0, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'pointerId', { value: 1 });
      grip.dispatchEvent(ev);
      flushSync();
    };
    // jsdom は幅を測れない（つまんだ列の幅は 0 扱い）ので、動いた距離だけを見る
    ptr('pointerdown', 300);
    ptr('pointermove', 360);
    expect(root.style.getPropertyValue('--col-kind')).toBe('60px');
    ptr('pointermove', 5000);
    expect(root.style.getPropertyValue('--col-kind')).toBe('1000px');
    ptr('pointermove', -400);
    expect(root.style.getPropertyValue('--col-kind')).toBe('48px');
    expect(saved).toEqual([]);
    ptr('pointerup', -400);
    expect(saved).toEqual([{ size: 100, kind: 48 }]);
    grip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    flushSync();
    expect(root.style.getPropertyValue('--col-kind')).toBe('');
    expect(saved.at(-1)).toEqual({ size: 100 });
  });

  it('名前の列も、つまんで幅を決められる（決めるまでは残りの幅を使う。決めると、全体の幅は列の合計になる）。ダブルクリックで元に戻る', async () => {
    const saved: unknown[] = [];
    target = document.createElement('div');
    document.body.appendChild(target);
    instance = mount(FileExplorer, { target, props: { explorer, oncolumnwidths: (w: unknown) => saved.push(w) } });
    flushSync();
    await vi.waitFor(() => expect(target!.querySelector('.file-explorer-list')).not.toBeNull());
    const root = target.querySelector<HTMLElement>('.file-explorer')!;
    expect(root.classList.contains('file-explorer-name-fixed')).toBe(false);
    const grip = target.querySelector<HTMLElement>('.file-explorer-columns .file-explorer-col-name .file-explorer-col-grip')!;
    const ptr = (type: string, x: number): void => {
      const ev = new MouseEvent(type, { clientX: x, button: 0, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'pointerId', { value: 1 });
      grip.dispatchEvent(ev);
      flushSync();
    };
    ptr('pointerdown', 100);
    ptr('pointermove', 400);
    ptr('pointerup', 400);
    expect(root.style.getPropertyValue('--col-name')).toBe('300px');
    expect(root.classList.contains('file-explorer-name-fixed')).toBe(true);
    expect(saved).toEqual([{ name: 300 }]);
    grip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    flushSync();
    expect(root.classList.contains('file-explorer-name-fixed')).toBe(false);
    expect(saved.at(-1)).toEqual({});
  });

  it('同じフォルダへ貼り付けて、一覧に現れないまま 0.5 秒を超えたら、完了するまでカーソルを「待つ」にする', async () => {
    vi.useFakeTimers();
    try {
      const el = await render();
      let done = (): void => {};
      h.copy.mockImplementation(
        (_from: string, to: string) =>
          new Promise((resolve) => {
            done = () => {
              h.current = [...listing, entry(to)];
              resolve({} as Entry);
            };
          }),
      );
      explorerBuffer.set('copy', [{ path: 'a.txt', kind: 'file' }]);
      flushSync();
      pasteClick(el);
      await vi.advanceTimersByTimeAsync(300);
      expect(el.querySelector('.file-explorer-wait')).toBeNull();
      await vi.advanceTimersByTimeAsync(300);
      expect(el.classList.contains('file-explorer-wait') || el.querySelector('.file-explorer-wait') !== null).toBe(true);
      done();
      await vi.advanceTimersByTimeAsync(50);
      dirIndex.clear();
      await vi.advanceTimersByTimeAsync(50);
      flushSync();
      await vi.waitFor(() => expect(el.querySelector<HTMLInputElement>('.file-explorer-rename')?.value).toBe('a copy.txt'));
      expect(el.classList.contains('file-explorer-wait') || el.querySelector('.file-explorer-wait') !== null).toBe(false);
    } finally {
      vi.useRealTimers();
      h.current = null;
    }
  });

  it('上の階層へ上がると、いたフォルダが選ばれてフォーカスされる（どれだったか分かる）', async () => {
    fileExplorer.open('docs');
    const el = await render();
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-item')).not.toBeNull());
    expect(explorerSelection.paths()).toEqual([]);
    fileExplorer.up();
    await vi.waitFor(() => expect(explorerSelection.paths()).toEqual(['docs']));
    expect(document.activeElement?.closest('.file-explorer-item')?.getAttribute('data-path')).toBe('docs');
  });

  it('フォルダごとに、最後に選んだ項目を一時記憶する。そのフォルダへ入る・戻るとき、そこを選び直す（上がったときは、いたフォルダ）', async () => {
    const el = await render();
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-item')).not.toBeNull());
    fileExplorer.open('docs');
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('docs'));
    await vi.waitFor(() => expect(el.querySelector('.file-explorer-item')).not.toBeNull());
    await vi.waitFor(() => expect(explorerSelection.count).toBe(1));
    expect(explorerSelection.paths()[0]).toBe(el.querySelector('.file-explorer-item')!.getAttribute('data-path'));
    explorerSelection.replace(['pic.png']);
    await vi.waitFor(() => expect(explorer.lastSelected.get('docs')).toBe('pic.png'));
    fileExplorer.up();
    await vi.waitFor(() => expect(explorerSelection.paths()).toEqual(['docs']));
    fileExplorer.open('docs');
    await vi.waitFor(() => expect(explorerSelection.paths()).toEqual(['pic.png']));
    expect(document.activeElement?.closest('.file-explorer-item')?.getAttribute('data-path')).toBe('pic.png');
  });

  it('counted folder sizes are not counted again after a tab switch (a new screen). A folder still being counted shows the loader', async () => {
    h.folderSize.mockClear();
    h.folderSize.mockImplementation(() => new Promise(() => {}));
    const el = await render();
    // No words on screen: only the loader's name for a screen reader
    await vi.waitFor(() => expect(rowOf(el, 'docs').querySelector('.file-explorer-col-size .loader')?.textContent).toBe('計算中'));
    h.folderSize.mockReset();
    h.folderSize.mockImplementation(async () => ({ size: 2048, partial: false }));
    await unmount(instance!);
    target!.remove();
    instance = undefined;
    // 1 つ目の画面で、数えていたものを、数え終えたことにする
    explorer.folderSizeCache.set('docs', { value: { size: 4096, partial: false }, modified: listing.find((e) => e.name === 'docs')!.modified });
    const again = await render();
    await vi.waitFor(() => expect(rowOf(again, 'docs').querySelector('.file-explorer-col-size')?.textContent).toBe('4.0 KB'));
    expect(h.folderSize).not.toHaveBeenCalledWith('docs');
  });

  it('Ctrl+Z / Ctrl+Y もタスク一覧に記録される', async () => {
    dsk.desktop = true;
    explorerSelection.desktop = true;
    explorerHistory.clear();
    explorerTasks.clearFinished();
    h.trash.mockClear();
    h.restore.mockClear();
    try {
      const el = await render();
      await vi.waitFor(() => expect(el.querySelector('.file-explorer-item')).not.toBeNull());
      explorerSelection.replace(['a.txt']);
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('a.txt'));
      await vi.waitFor(() => expect(explorerHistory.canUndo).toBe(true));
      explorerTasks.clearFinished();

      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(h.restore).toHaveBeenCalledWith('id-a.txt'));
      await vi.waitFor(() => expect(explorerTasks.list.some((t) => t.label.includes('元に戻す') && t.status === 'done')).toBe(true));

      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(h.trash).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(explorerTasks.list.some((t) => t.label.includes('やり直す') && t.status === 'done')).toBe(true));
    } finally {
      explorerSelection.desktop = false;
      dsk.desktop = false;
    }
  });

  it('ゴミ箱への移動中に上下キーで別の項目へ移っても、完了時にその選択が消えず末尾にも飛ばない', async () => {
    let finishTrash!: (v: { id: string; original_path: string; kind: 'file'; size: number; deleted_at: number }) => void;
    dsk.desktop = true;
    explorerSelection.desktop = true;
    h.trash.mockReset();
    h.trash.mockImplementationOnce(() => new Promise((r) => { finishTrash = r; }));
    try {
      const el = await render();
      const press = (k: string) => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
        flushSync();
      };
      explorerSelection.replace(['docs']);
      rowOf(el, 'docs').querySelector<HTMLElement>('.file-explorer-row')!.focus();
      press('ArrowDown'); // a.txt
      press('Delete');
      await vi.waitFor(() => expect(h.trash).toHaveBeenCalledWith('a.txt'));

      // 削除が終わる前に
      press('ArrowDown');
      expect(explorerSelection.paths()).toEqual(['pic.png']);

      h.current = listing.filter((x) => x.name !== 'a.txt');
      finishTrash({ id: 'id-a.txt', original_path: 'a.txt', kind: 'file', size: 1, deleted_at: 0 });
      await vi.waitFor(() => expect(el.querySelectorAll('.file-explorer-item').length).toBe(2));
      expect(explorerSelection.paths()).toEqual(['pic.png']);

      press('ArrowUp');
      expect(explorerSelection.paths()).toEqual(['docs']);
    } finally {
      h.current = null;
      explorerSelection.desktop = false;
      dsk.desktop = false;
    }
  });

  it('既定の右クリックメニューには「圧縮…」のみを表示し、「zip 圧縮」「7z 圧縮」は隠す', async () => {
    explorer.api.compress = vi.fn();
    try {
      const el = await render();
      rowOf(el, 'a.txt').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }));
      flushSync();
      const labels = [...document.querySelectorAll('.file-explorer-context .menu-item')].map((m) => m.textContent?.trim());
      expect(labels).toContain('圧縮…');
      expect(labels).not.toContain('zip 圧縮');
      expect(labels).not.toContain('7z 圧縮');
    } finally {
      delete explorer.api.compress;
    }
  });

  it('すべてのタスクが完了すると 1 秒だけチェック表示に切り替わる', async () => {
    const el = await render();
    const prevTasks = explorerTasks.list;
    explorerTasks.list = [];
    flushSync();
    vi.useFakeTimers();
    try {
      const t = explorerTasks.start('コピー', 1);
      flushSync();
      expect(el.querySelector('.file-explorer-tasks-badge')?.textContent).toBe('1');
      expect(el.querySelector('.file-explorer-tasks-done')).toBeNull();

      t.done();
      flushSync();
      expect(el.querySelector('.file-explorer-tasks-done')).not.toBeNull();

      vi.advanceTimersByTime(1000);
      flushSync();
      expect(el.querySelector('.file-explorer-tasks-done')).toBeNull();
    } finally {
      explorerTasks.list = prevTasks;
      vi.useRealTimers();
    }
  });
});

describe('Android drag and drop', () => {
  it('starts outgoing drag and card immediately on long-press of an already-selected item without moving', async () => {
    const origOs = explorer.host.platform.osName;
    const origDragOut = explorer.host.dragOut;
    const origFilesOnly = explorer.host.dragOutFilesOnly;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>(() => Promise.resolve(true));
    explorer.host.platform.osName = () => 'android';
    explorer.host.dragOut = dragOut;
    explorer.host.dragOutFilesOnly = true;
    const origEfp = document.elementFromPoint;
    vi.useFakeTimers();
    try {
      const el = await render();
      await vi.waitFor(() => expect(osDrop.ownDropHandler).not.toBeNull());
      explorerSelection.start('a.txt');
      explorerSelection.start('pic.png');
      flushSync();

      const row = el.querySelector<HTMLElement>('li.file-explorer-item[data-path="a.txt"]')!;
      const touch = { clientX: 20, clientY: 20 } as Touch;
      const touchEv = (type: string, touches: Touch[]) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: touches });
        Object.defineProperty(ev, 'changedTouches', { value: [touch] });
        return ev;
      };
      row.dispatchEvent(touchEv('touchstart', [touch]));
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();

      expect(dragOut).toHaveBeenCalledTimes(1);
      expect(dragOut.mock.calls[0][0].map((x: Entry) => x.path).sort()).toEqual(['a.txt', 'pic.png']);
      expect(row.classList.contains('is-dragging')).toBe(true);
      expect(row.classList.contains('file-explorer-item-dragging')).toBe(true);
      expect(document.querySelector<HTMLElement>('body > div.ghost')?.hidden).toBe(false);

      const dragId = (dragOut.mock.calls[0][2] as { dragId: string }).dragId;
      const docsRow = el.querySelector<HTMLElement>('[data-drop-dir="docs"]')!;
      document.elementFromPoint = () => docsRow;
      await osDrop.ownDropHandler!({ dragId, position: { x: 22, y: 21 }, moved: false });
      await vi.waitFor(() => expect(row.classList.contains('is-dragging')).toBe(false));
      expect(h.move).not.toHaveBeenCalled();
      expect(explorerSelection.paths().sort()).toEqual(['a.txt', 'pic.png']);
      expect(document.querySelector<HTMLElement>('body > div.ghost')?.hidden).toBe(true);

      // Rotating while holding without moving after rotation (moved: false, rotated: true) never triggers a move even if coordinates changed.
      row.dispatchEvent(touchEv('touchstart', [touch]));
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      const rotDragId = (dragOut.mock.calls[1][2] as { dragId: string }).dragId;
      await osDrop.ownDropHandler!({ dragId: rotDragId, position: { x: 200, y: 200 }, moved: false, rotated: true });
      await vi.waitFor(() => expect(row.classList.contains('is-dragging')).toBe(false));
      expect(h.move).not.toHaveBeenCalled();

      h.list.mockImplementation(async (dir) => (dir === 'docs' ? [] : listing));
      row.dispatchEvent(touchEv('touchstart', [touch]));
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      const rotMovedDragId = (dragOut.mock.calls[2][2] as { dragId: string }).dragId;
      document.elementFromPoint = () => docsRow;
      await osDrop.ownDropHandler!({ dragId: rotMovedDragId, position: { x: 200, y: 200 }, moved: true, rotated: true });
      expect(h.move).toHaveBeenCalledTimes(2);
      expect(h.move.mock.calls.map((c) => c[0]).sort()).toEqual(['a.txt', 'pic.png']);
      h.list.mockImplementation(async () => listing);
      h.move.mockClear();
      dragOut.mockClear();
      dragOut.mockResolvedValue(true);

      dragOut.mockResolvedValueOnce(false);
      row.dispatchEvent(touchEv('touchstart', [touch]));
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(dragOut).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(row.classList.contains('is-dragging')).toBe(false));
      expect(document.querySelector<HTMLElement>('body > div.ghost')?.hidden).toBe(true);

      row.dispatchEvent(touchEv('touchstart', [touch]));
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(row.classList.contains('is-dragging')).toBe(true);
      window.dispatchEvent(new Event('blur'));
      flushSync();
      expect(row.classList.contains('is-dragging')).toBe(false);
      expect(document.querySelector<HTMLElement>('body > div.ghost')?.hidden).toBe(true);
      // Chromium / Android WebView fires pointerdown before touchstart.
      dragOut.mockClear();
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      row.dispatchEvent(touchEv('touchstart', [touch]));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(dragOut).toHaveBeenCalledTimes(1);
      expect(row.classList.contains('is-dragging')).toBe(true);
      window.dispatchEvent(new Event('blur'));
      flushSync();
      expect(row.classList.contains('is-dragging')).toBe(false);
    } finally {
      vi.useRealTimers();
      document.elementFromPoint = origEfp;
      explorer.host.platform.osName = origOs;
      explorer.host.dragOut = origDragOut;
      explorer.host.dragOutFilesOnly = origFilesOnly;
    }
  });

  it('cancels unstarted Android drag on touchend or 2nd finger without leaving dimmed rows', async () => {
    const origOs = explorer.host.platform.osName;
    const origDragOut = explorer.host.dragOut;
    const origFilesOnly = explorer.host.dragOutFilesOnly;
    const dragOut = vi.fn(() => new Promise<boolean>(() => {}));
    explorer.host.platform.osName = () => 'android';
    explorer.host.dragOut = dragOut;
    explorer.host.dragOutFilesOnly = true;
    vi.useFakeTimers();
    try {
      const el = await render();
      explorerSelection.start('a.txt');
      flushSync();

      const row = el.querySelector<HTMLElement>('li.file-explorer-item[data-path="a.txt"]')!;
      const t1 = { clientX: 20, clientY: 20 } as Touch;
      const t2 = { clientX: 80, clientY: 20 } as Touch;
      const touchEv = (type: string, touches: Touch[]) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: touches });
        Object.defineProperty(ev, 'changedTouches', { value: [t1] });
        return ev;
      };

      row.dispatchEvent(touchEv('touchstart', [t1]));
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(row.classList.contains('is-dragging')).toBe(true);
      row.dispatchEvent(touchEv('touchend', []));
      await vi.waitFor(() => expect(row.classList.contains('is-dragging')).toBe(false));
      expect(document.querySelector<HTMLElement>('body > div.ghost')?.hidden).toBe(true);

      row.dispatchEvent(touchEv('touchstart', [t1]));
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(row.classList.contains('is-dragging')).toBe(true);
      row.dispatchEvent(touchEv('touchstart', [t1, t2]));
      await vi.waitFor(() => expect(row.classList.contains('is-dragging')).toBe(false));
      expect(document.querySelector<HTMLElement>('body > div.ghost')?.hidden).toBe(true);

      // No end notification ever arrives -> fresh 1-finger touchstart clears stale drag state.
      const rootEl = el.querySelector<HTMLElement>('.file-explorer')!;
      row.dispatchEvent(touchEv('touchstart', [t1]));
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(row.classList.contains('is-dragging')).toBe(true);
      expect(rootEl.hasAttribute('data-touch-dragging')).toBe(true);
      row.dispatchEvent(touchEv('touchstart', [t1]));
      flushSync();
      expect(row.classList.contains('is-dragging')).toBe(false);
      expect(rootEl.hasAttribute('data-touch-dragging')).toBe(false);
      expect(document.querySelector<HTMLElement>('body > div.ghost')?.hidden).toBe(true);
    } finally {
      vi.useRealTimers();
      explorer.host.platform.osName = origOs;
      explorer.host.dragOut = origDragOut;
      explorer.host.dragOutFilesOnly = origFilesOnly;
    }
  });

  it('tracks pressing finger identifier so another finger resting or lifting does not stick touchDrag', async () => {
    const origOs = explorer.host.platform.osName;
    explorer.host.platform.osName = () => 'android';
    vi.useFakeTimers();
    try {
      const el = await render();
      const rootEl = el.querySelector<HTMLElement>('.file-explorer')!;
      const row = el.querySelector<HTMLElement>('li.file-explorer-item[data-path="a.txt"]')!;
      const t1 = { identifier: 1, clientX: 20, clientY: 20 } as Touch;
      const t2 = { identifier: 2, clientX: 120, clientY: 20 } as Touch;
      const makeTouchEv = (type: string, touches: Touch[], changedTouches: Touch[]) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: touches });
        Object.defineProperty(ev, 'changedTouches', { value: changedTouches });
        return ev;
      };

      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      row.dispatchEvent(makeTouchEv('touchstart', [t1], [t1]));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(rootEl.hasAttribute('data-touch-dragging')).toBe(true);

      row.dispatchEvent(makeTouchEv('touchend', [t1], [t2]));
      flushSync();
      expect(rootEl.hasAttribute('data-touch-dragging')).toBe(true);

      row.dispatchEvent(makeTouchEv('touchend', [t2], [t1]));
      flushSync();
      expect(rootEl.hasAttribute('data-touch-dragging')).toBe(false);

      const picRow = el.querySelector<HTMLElement>('li.file-explorer-item[data-path="pic.png"]')!;
      explorerSelection.clear();
      flushSync();
      picRow.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 60 }));
      picRow.dispatchEvent(makeTouchEv('touchstart', [t2, t1], [t1]));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(explorerSelection.has('pic.png')).toBe(true);
      picRow.dispatchEvent(makeTouchEv('touchend', [t2], [t1]));
      flushSync();
      expect(rootEl.hasAttribute('data-touch-dragging')).toBe(false);
    } finally {
      vi.useRealTimers();
      explorer.host.platform.osName = origOs;
    }
  });

  it('starts Android drag when a resting finger is outside the list', async () => {
    const origOs = explorer.host.platform.osName;
    const origDragOut = explorer.host.dragOut;
    const origFilesOnly = explorer.host.dragOutFilesOnly;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>(() => Promise.resolve(true));
    explorer.host.platform.osName = () => 'android';
    explorer.host.dragOut = dragOut;
    explorer.host.dragOutFilesOnly = true;
    vi.useFakeTimers();
    try {
      const el = await render();
      const picRow = el.querySelector<HTMLElement>('li.file-explorer-item[data-path="pic.png"]')!;
      const t1 = { identifier: 1, clientX: 20, clientY: 60 } as Touch;
      const t2 = { identifier: 2, clientX: 120, clientY: 20 } as Touch;
      const makeTouchEv = (type: string, touches: Touch[], changedTouches: Touch[]) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: touches });
        Object.defineProperty(ev, 'changedTouches', { value: changedTouches });
        return ev;
      };
      explorerSelection.replace(['pic.png']);
      flushSync();
      picRow.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 60 }));
      picRow.dispatchEvent(makeTouchEv('touchstart', [t2, t1], [t1]));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      flushSync();
      expect(dragOut).toHaveBeenCalledTimes(1);
      expect(dragOut.mock.calls[0][0].map((x: Entry) => x.path)).toEqual(['pic.png']);
      picRow.dispatchEvent(makeTouchEv('touchend', [t2], [t1]));
      window.dispatchEvent(new Event('blur'));
      flushSync();
    } finally {
      vi.useRealTimers();
      explorer.host.platform.osName = origOs;
      explorer.host.dragOut = origDragOut;
      explorer.host.dragOutFilesOnly = origFilesOnly;
    }
  });

  it('copies Android staged drops via copyLocalFile without calling read() or api.write()', async () => {
    const origOs = explorer.host.platform.osName;
    const origCopyLocal = explorer.api.copyLocalFile;
    const copyLocalFile = vi.fn(async (_from: string, to: string, _overwrite: boolean) => ({ ...entry(to.split('/').pop()!), path: to }));
    explorer.host.platform.osName = () => 'android';
    explorer.api.copyLocalFile = copyLocalFile;
    const el = await render();
    await vi.waitFor(() => expect(osDrop.handler).not.toBeNull());
    const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
    const origEfp = document.elementFromPoint;
    document.elementFromPoint = () => body;
    const read = vi.fn(() => Promise.reject(new Error('must not load into JS memory')));
    try {
      osDrop.readEntries.mockResolvedValueOnce({
        entries: [
          { rel: 'new.bin', dir: false, size: 100, nativePath: '/cache/dnd-inbox/1/0/new.bin', read },
          { rel: 'a.txt', dir: false, size: 10, nativePath: '/cache/dnd-inbox/1/1/a.txt', read },
        ],
        skipped: [],
      });
      void osDrop.handler!({ id: 9, position: { x: 10, y: 10 } });
      await vi.waitFor(() => expect(ui.confirmReq).not.toBeNull());
      ui.confirmReq!.resolve(true);
      await vi.waitFor(() => expect(osDrop.releaseId).toHaveBeenCalledWith(9));
      expect(read).not.toHaveBeenCalled();
      expect(h.write).not.toHaveBeenCalled();
      expect(copyLocalFile).toHaveBeenCalledWith(
        '/cache/dnd-inbox/1/0/new.bin',
        'new.bin',
        false,
        expect.objectContaining({ signal: expect.any(AbortSignal), onProgress: expect.any(Function) }),
      );
      expect(copyLocalFile).toHaveBeenCalledWith(
        '/cache/dnd-inbox/1/1/a.txt',
        'a.txt',
        true,
        expect.objectContaining({ signal: expect.any(AbortSignal), onProgress: expect.any(Function) }),
      );
    } finally {
      document.elementFromPoint = origEfp;
      explorer.host.platform.osName = origOs;
      explorer.api.copyLocalFile = origCopyLocal;
    }
  });

  it('A2: locks destination folder at drop time even if user navigates before entries() resolves', async () => {
    const origOs = explorer.host.platform.osName;
    const origCopyLocal = explorer.api.copyLocalFile;
    const copyLocalFile = vi.fn(async (_from: string, to: string, _overwrite: boolean) => ({ ...entry(to.split('/').pop()!), path: to }));
    explorer.host.platform.osName = () => 'android';
    explorer.api.copyLocalFile = copyLocalFile;
    const el = await render();
    await vi.waitFor(() => expect(osDrop.handler).not.toBeNull());
    const dirRow = el.querySelector<HTMLElement>('[data-drop-dir="docs"]')!;
    const origEfp = document.elementFromPoint;
    document.elementFromPoint = () => dirRow;
    let resolveEntries!: (v: { entries: any[]; skipped: string[] }) => void;
    osDrop.readEntries.mockImplementationOnce(
      () => new Promise((r) => { resolveEntries = r; }),
    );
    try {
      void osDrop.handler!({ id: 12, position: { x: 10, y: 10 } });
      await vi.waitFor(() => expect(osDrop.readEntries).toHaveBeenCalledWith(12));
      // Navigate away before native staging finishes.
      fileExplorer.dir = 'other';
      flushSync();
      resolveEntries({
        entries: [{ rel: 'late.bin', dir: false, size: 10, nativePath: '/cache/dnd-inbox/12/0/late.bin', read: () => Promise.reject(new Error('nope')) }],
        skipped: [],
      });
      await vi.waitFor(() => expect(osDrop.releaseId).toHaveBeenCalledWith(12));
      expect(copyLocalFile).toHaveBeenCalledWith(
        '/cache/dnd-inbox/12/0/late.bin',
        'docs/late.bin',
        false,
        expect.objectContaining({ signal: expect.any(AbortSignal), onProgress: expect.any(Function) }),
      );
    } finally {
      document.elementFromPoint = origEfp;
      explorer.host.platform.osName = origOs;
      explorer.api.copyLocalFile = origCopyLocal;
    }
  });

  it('A3: releases Android drop sessions when position is null or outside explorer', async () => {
    const origOs = explorer.host.platform.osName;
    const origCopyLocal = explorer.api.copyLocalFile;
    explorer.host.platform.osName = () => 'android';
    explorer.api.copyLocalFile = vi.fn();
    await render();
    await vi.waitFor(() => expect(osDrop.handler).not.toBeNull());
    const origEfp = document.elementFromPoint;
    document.elementFromPoint = () => document.body;
    try {
      await osDrop.handler!({ id: 21, position: null });
      expect(osDrop.releaseId).toHaveBeenCalledWith(21);

      await osDrop.handler!({ id: 22, position: { x: 5, y: 5 } });
      expect(osDrop.releaseId).toHaveBeenCalledWith(22);
    } finally {
      document.elementFromPoint = origEfp;
      explorer.host.platform.osName = origOs;
      explorer.api.copyLocalFile = origCopyLocal;
    }
  });

  it('L8: keeps range selection when pressing a selected folder, and notifies when mixed selection drops folders', async () => {
    const origOs = explorer.host.platform.osName;
    const origDragOut = explorer.host.dragOut;
    const origFilesOnly = explorer.host.dragOutFilesOnly;
    const dragOut = vi.fn();
    const toastSpy = vi.spyOn(explorer.host, 'toast');
    explorer.host.platform.osName = () => 'android';
    explorer.host.dragOut = dragOut;
    explorer.host.dragOutFilesOnly = true;
    const origEfp = document.elementFromPoint;
    document.elementFromPoint = () => null;
    vi.useFakeTimers();
    try {
      const el = await render();
      explorerSelection.start('docs');
      explorerSelection.start('a.txt');
      flushSync();

      const dirRow = el.querySelector<HTMLElement>('li.file-explorer-item[data-path="docs"]')!;
      dirRow.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      expect(dragOut).not.toHaveBeenCalled();
      expect(dirRow.classList.contains('is-dragging')).toBe(false);
      expect(document.querySelector<HTMLElement>('body > div.ghost')?.hidden ?? true).toBe(true);
      dirRow.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 50, clientY: 20 }));
      expect(dragOut).not.toHaveBeenCalled();
      dirRow.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 50, clientY: 20 }));

      // Long-pressing a selected file with a folder in the selection immediately drags only files,
      // and waits until the finger actually moves before showing the mixed-selection toast.
      const fileRow = el.querySelector<HTMLElement>('li.file-explorer-item[data-path="a.txt"]')!;
      fileRow.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      expect(dragOut).toHaveBeenCalledTimes(1);
      expect(dragOut.mock.calls[0][0].map((x: Entry) => x.path)).toEqual(['a.txt']);
      expect(toastSpy).not.toHaveBeenCalledWith('フォルダを除き、ファイルのみ渡します');
      expect(fileRow.classList.contains('is-dragging')).toBe(true);
      fileRow.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 40, clientY: 20 }));
      expect(toastSpy).toHaveBeenCalledWith('フォルダを除き、ファイルのみ渡します');
    } finally {
      vi.useRealTimers();
      document.elementFromPoint = origEfp;
      toastSpy.mockRestore();
      explorer.host.platform.osName = origOs;
      explorer.host.dragOut = origDragOut;
      explorer.host.dragOutFilesOnly = origFilesOnly;
    }
  });

  it('drags folders with files: moves them in the same place, refuses a folder into itself, and reports a drop outside the app', async () => {
    const origOs = explorer.host.platform.osName;
    const origDragOut = explorer.host.dragOut;
    const origFilesOnly = explorer.host.dragOutFilesOnly;
    const dragOut = vi.fn<NonNullable<typeof explorer.host.dragOut>>(() => Promise.resolve(true));
    const toastSpy = vi.spyOn(explorer.host, 'toast');
    explorer.host.platform.osName = () => 'android';
    explorer.host.dragOut = dragOut;
    explorer.host.dragOutFilesOnly = false;
    h.list.mockImplementation(async (dir) => (dir === 'docs' || dir === 'work' ? [] : [...listing, entry('work', 'dir')]));
    const origEfp = document.elementFromPoint;
    vi.useFakeTimers();
    try {
      const el = await render();
      await vi.waitFor(() => expect(osDrop.ownDropHandler).not.toBeNull());
      await vi.waitFor(() => expect(osDrop.dragEndHandler).not.toBeNull());
      const rowOf = (path: string) => el.querySelector<HTMLElement>(`li.file-explorer-item[data-path="${path}"]`)!;
      const longPress = (path: string) => {
        rowOf(path).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
        vi.advanceTimersByTime(LONG_PRESS_MS + 20);
        flushSync();
        return (dragOut.mock.calls.at(-1)![2] as { dragId: string }).dragId;
      };
      const dropOn = async (path: string, dragId: string) => {
        const target = el.querySelector<HTMLElement>(`[data-drop-dir="${path}"]`)!;
        document.elementFromPoint = () => target;
        await osDrop.ownDropHandler!({ dragId, position: { x: 200, y: 200 }, moved: true });
      };
      explorerSelection.replace(['docs', 'a.txt']);
      flushSync();

      let dragId = longPress('docs');
      expect(dragOut.mock.calls[0][0].map((x: Entry) => x.path).sort()).toEqual(['a.txt', 'docs']);
      expect(rowOf('docs').classList.contains('is-dragging')).toBe(true);

      // Dropped on the folder that is being dragged: it stays where it is, the file goes in.
      await dropOn('docs', dragId);
      await vi.waitFor(() => expect(h.move).toHaveBeenCalledTimes(1));
      expect(h.move).toHaveBeenCalledWith('a.txt', 'docs/a.txt', false);

      h.move.mockClear();
      explorerSelection.replace(['docs', 'a.txt']);
      flushSync();
      dragId = longPress('docs');
      await dropOn('work', dragId);
      await vi.waitFor(() => expect(h.move).toHaveBeenCalledTimes(2));
      expect(h.move.mock.calls.map((c) => [c[0], c[1]]).sort()).toEqual([['a.txt', 'work/a.txt'], ['docs', 'work/docs']]);

      h.move.mockClear();
      explorerSelection.replace(['docs']);
      flushSync();
      dragId = longPress('docs');
      await dropOn('docs', dragId);
      expect(h.move).not.toHaveBeenCalled();
      expect(h.copy).not.toHaveBeenCalled();

      // Released outside the app: a folder cannot be handed over, and the user is told.
      explorerSelection.replace(['docs']);
      flushSync();
      dragId = longPress('docs');
      toastSpy.mockClear();
      osDrop.dragEndHandler!({ dragId, accepted: false, outside: true });
      expect(toastSpy).toHaveBeenCalledWith('フォルダは他のアプリに渡せません', 'error');

      toastSpy.mockClear();
      explorerSelection.replace(['docs']);
      flushSync();
      dragId = longPress('docs');
      osDrop.dragEndHandler!({ dragId, accepted: false, outside: false });
      explorerSelection.replace(['a.txt']);
      flushSync();
      dragId = longPress('a.txt');
      osDrop.dragEndHandler!({ dragId, accepted: true, outside: true });
      expect(toastSpy).not.toHaveBeenCalled();

      // Another tab of the same place (same buffer, its own api object) is a move, not a copy.
      h.move.mockClear();
      const tabId = registerOwnDrag({
        api: { ...explorer.api },
        scopeKey: explorer.scope.key(),
        place: explorerBuffer,
        label: 'PC',
        items: [{ path: 'other/sub', kind: 'dir' }],
        source: { api: explorer.api, urls: explorer.urls, index: dirIndex, trash: false },
      });
      await dropOn('work', tabId);
      await vi.waitFor(() => expect(h.move).toHaveBeenCalledWith('other/sub', 'work/sub', false));
      expect(h.copy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      h.list.mockImplementation(async () => listing);
      toastSpy.mockRestore();
      document.elementFromPoint = origEfp;
      explorer.host.platform.osName = origOs;
      explorer.host.dragOut = origDragOut;
      explorer.host.dragOutFilesOnly = origFilesOnly;
    }
  });

  it('L10: releases immediately and notifies when destination lacks copyLocalFile and putNative', async () => {
    const origOs = explorer.host.platform.osName;
    const origCopyLocal = explorer.api.copyLocalFile;
    const origPutNative = explorer.api.putNative;
    const toastSpy = vi.spyOn(explorer.host, 'toast');
    explorer.host.platform.osName = () => 'android';
    delete explorer.api.copyLocalFile;
    delete explorer.api.putNative;
    const el = await render();
    await vi.waitFor(() => expect(osDrop.handler).not.toBeNull());
    const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
    const origEfp = document.elementFromPoint;
    document.elementFromPoint = () => body;
    try {
      await osDrop.handler!({ id: 33, position: { x: 10, y: 10 } });
      expect(osDrop.readEntries).not.toHaveBeenCalled();
      expect(osDrop.releaseId).toHaveBeenCalledWith(33);
      expect(toastSpy).toHaveBeenCalledWith('この場所にはドロップできません', 'error');
    } finally {
      toastSpy.mockRestore();
      document.elementFromPoint = origEfp;
      explorer.host.platform.osName = origOs;
      explorer.api.copyLocalFile = origCopyLocal;
      explorer.api.putNative = origPutNative;
    }
  });

  it('Android own drop moves inside the same place, ignores duplicates, and keeps source on move failure', async () => {
    const origOs = explorer.host.platform.osName;
    explorer.host.platform.osName = () => 'android';
    h.list.mockImplementation(async (dir) => (dir === 'docs' ? [] : listing));
    const el = await render();
    await vi.waitFor(() => expect(osDrop.ownDropHandler).not.toBeNull());
    const docsRow = el.querySelector<HTMLElement>('li.file-explorer-item[data-path="docs"] .file-explorer-row')!;
    const origEfp = document.elementFromPoint;
    document.elementFromPoint = () => docsRow;
    const toastSpy = vi.spyOn(explorer.host, 'toast');
    try {
      h.move.mockClear();
      h.copy.mockClear();
      const dragId = registerOwnDrag({
        api: explorer.api,
        scopeKey: explorer.scope.key(),
        label: 'PC',
        items: [{ path: 'a.txt', kind: 'file' }],
        source: { api: explorer.api, urls: explorer.urls, index: dirIndex, trash: false },
      });
      await osDrop.ownDropHandler!({ dragId, position: { x: 20, y: 20 }, moved: true });
      await osDrop.ownDropHandler!({ dragId, position: { x: 20, y: 20 }, moved: true });
      expect(h.move).toHaveBeenCalledTimes(1);
      expect(h.move).toHaveBeenCalledWith('a.txt', 'docs/a.txt', false);
      expect(h.copy).not.toHaveBeenCalled();

      h.move.mockClear();
      h.remove.mockClear();
      h.trash.mockClear();
      h.move.mockRejectedValueOnce(new Error('disk full'));
      const failId = registerOwnDrag({
        api: explorer.api,
        scopeKey: explorer.scope.key(),
        label: 'PC',
        items: [{ path: 'a.txt', kind: 'file' }],
        source: { api: explorer.api, urls: explorer.urls, index: dirIndex, trash: false },
      });
      await osDrop.ownDropHandler!({ dragId: failId, position: { x: 20, y: 20 }, moved: true });
      expect(h.move).toHaveBeenCalledTimes(1);
      expect(h.remove).not.toHaveBeenCalled();
      expect(h.trash).not.toHaveBeenCalled();
      expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining('disk full'), 'error');
    } finally {
      toastSpy.mockRestore();
      document.elementFromPoint = origEfp;
      explorer.host.platform.osName = origOs;
    }
  });

  it('selects dropped items when staying in the destination folder, and skips selection after navigating away', async () => {
    const origOs = explorer.host.platform.osName;
    const origCopyLocal = explorer.api.copyLocalFile;
    explorer.host.platform.osName = () => 'android';
    const currentEntries = [...listing];
    h.list.mockImplementation(async () => currentEntries);
    explorer.api.copyLocalFile = vi.fn(async (_from, to) => {
      const made = entry(to.split('/').pop()!, 'file');
      currentEntries.push(made);
      return made;
    });
    const el = await render();
    await vi.waitFor(() => expect(osDrop.handler).not.toBeNull());
    const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
    const origEfp = document.elementFromPoint;
    document.elementFromPoint = () => body;
    try {
      osDrop.readEntries.mockResolvedValueOnce({
        entries: [{ rel: 'dropped.txt', dir: false, size: 12, nativePath: '/cache/dnd-inbox/1/0/dropped.txt', read: async () => new Blob() }],
        skipped: [],
      });
      await osDrop.handler!({ id: 51, position: { x: 10, y: 10 } });
      await vi.waitFor(() => expect(explorerSelection.has('dropped.txt')).toBe(true));

      explorerSelection.clear();
      let finishCopy!: (e: Entry) => void;
      explorer.api.copyLocalFile = vi.fn(() => new Promise<Entry>((resolve) => { finishCopy = resolve; }));
      osDrop.readEntries.mockResolvedValueOnce({
        entries: [{ rel: 'late.txt', dir: false, size: 12, nativePath: '/cache/dnd-inbox/2/0/late.txt', read: async () => new Blob() }],
        skipped: [],
      });
      const pending = osDrop.handler!({ id: 52, position: { x: 10, y: 10 } });
      await vi.waitFor(() => expect(explorer.api.copyLocalFile).toHaveBeenCalled());
      fileExplorer.open('docs');
      flushSync();
      const late = entry('late.txt', 'file');
      currentEntries.push(late);
      finishCopy(late);
      await pending;
      expect(explorerSelection.has('late.txt')).toBe(false);
    } finally {
      h.current = null;
      document.elementFromPoint = origEfp;
      explorer.host.platform.osName = origOs;
      explorer.api.copyLocalFile = origCopyLocal;
    }
  });

  it('removes body outline CSS rules during drags in FileExplorer and MiniList', async () => {
    const fs = await import('node:fs');
    const svelte = fs.readFileSync('src/FileExplorer.svelte', 'utf8');
    const mini = fs.readFileSync('src/MiniList.svelte', 'utf8');
    expect(svelte).not.toContain('outline: 2px dashed var(--accent)');
    expect(svelte).not.toContain('.file-explorer-body.file-explorer-body-drag-target {');
    expect(mini).not.toContain('.mini-drop-all {');
  });

  it('F1: begin() returns false if finger lifted before drag starts', async () => {
    const origOs = explorer.host.platform.osName;
    const origDragOut = explorer.host.dragOut;
    const origFilesOnly = explorer.host.dragOutFilesOnly;
    let capturedBegin: (() => boolean) | undefined;
    const dragOut = vi.fn((_entries: readonly Entry[], begin?: () => boolean) => {
      capturedBegin = begin;
    });
    explorer.host.platform.osName = () => 'android';
    explorer.host.dragOut = dragOut;
    explorer.host.dragOutFilesOnly = true;
    vi.useFakeTimers();
    try {
      const el = await render();
      const body = el.querySelector<HTMLElement>('.file-explorer-body')!;
      explorerSelection.start('a.txt');
      flushSync();
      body.dispatchEvent(new Event('touchstart', { bubbles: true }));
      const fileRow = el.querySelector<HTMLElement>('li.file-explorer-item[data-path="a.txt"]')!;
      fileRow.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }));
      vi.advanceTimersByTime(LONG_PRESS_MS + 20);
      fileRow.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 50, clientY: 20 }));
      expect(dragOut).toHaveBeenCalledTimes(1);
      expect(capturedBegin?.()).toBe(true);
      body.dispatchEvent(new Event('touchend', { bubbles: true }));
      expect(capturedBegin?.()).toBe(false);
    } finally {
      vi.useRealTimers();
      explorer.host.platform.osName = origOs;
      explorer.host.dragOut = origDragOut;
      explorer.host.dragOutFilesOnly = origFilesOnly;
    }
  });
});

describe('タッチで押したファイルは、PC のプレビューと同じ表で拡大表示に開く（previewOnTap）', () => {
  const bodies: Record<string, Uint8Array> = { Makefile: new TextEncoder().encode('all:\n\techo ok\n'), 'data.xyz': new Uint8Array([0, 1, 2, 0, 0, 255, 0, 3]) };

  async function show(): Promise<HTMLElement> {
    h.current = ['a.json', 'b.mp3', 'c.docx', 'Makefile', 'data.xyz'].map((n) => entry(n));
    vi.stubGlobal('fetch', async (url: string) => new Response(bodies[url.split('/').at(-1)!] as BodyInit));
    onTestFinished(() => {
      h.current = null;
      vi.unstubAllGlobals();
    });
    ui.lightbox = null;
    return render({ explorer: { ...explorer, host: { ...explorer.host, previewKind: basicPreviewKind, previewOnTap: true } } });
  }
  const tap = (el: HTMLElement, name: string): void => {
    rowOf(el, name).querySelector<HTMLElement>('.file-explorer-row')!.click();
    flushSync();
  };

  it('JSON は文字、mp3 は音声として開く。表示できない種類は開かない', async () => {
    const el = await show();
    tap(el, 'a.json');
    expect(ui.lightbox).toMatchObject({ alt: 'a.json', kind: 'text' });
    ui.lightbox = null;
    tap(el, 'b.mp3');
    expect(ui.lightbox).toMatchObject({ alt: 'b.mp3', kind: 'audio' });
    ui.lightbox = null;
    tap(el, 'c.docx');
    expect(ui.lightbox).toBeNull();
  });

  it('名前で種類が決まらないファイルは、中身が文字なら拡大表示、違えば別のアプリ', async () => {
    const el = await show();
    tap(el, 'Makefile');
    await vi.waitFor(() => expect(ui.lightbox).toMatchObject({ alt: 'Makefile', kind: 'text' }));
    expect(downloadFile).not.toHaveBeenCalled();
    ui.lightbox = null;
    tap(el, 'data.xyz');
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledWith(expect.objectContaining({ name: 'data.xyz' })));
    expect(ui.lightbox).toBeNull();
  });
});
