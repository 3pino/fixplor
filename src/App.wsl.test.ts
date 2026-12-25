// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { FsEntry } from './lib/fs/types';

// The whole app on a fake Windows device with a WSL distribution. Rust is replaced by a tree in memory,
// keyed by OS paths written with `/`.
const fake = vi.hoisted(() => {
  const tree = new Map<string, 'file' | 'dir'>();
  const calls: [string, unknown][] = [];
  const key = (os: string): string => os.replaceAll('\\', '/').replace(/\/+$/, '');
  const entry = (path: string): FsEntry => ({
    name: path.slice(path.lastIndexOf('/') + 1), path: path.replaceAll('/', '\\'), kind: tree.get(path)!, size: tree.get(path) === 'dir' ? null : 4, modified: 1_700_000_000_000,
    hidden: false, readonly: false, symlink: false,
  });
  const invoke = async (cmd: string, args?: Record<string, string>): Promise<unknown> => {
    calls.push([cmd, args]);
    switch (cmd) {
      case 'fs_start_dir': return 'C:\\Users\\me';
      case 'fs_places': return [{ kind: 'home', path: 'C:\\Users\\me', name: '' }, { kind: 'volume', path: 'C:\\', name: 'C:' }, { kind: 'volume', path: '\\\\wsl$\\Ubuntu\\', name: 'WSL: Ubuntu' }];
      case 'fs_list': {
        const dir = key(args!.path);
        if (tree.get(dir) !== 'dir') throw { code: 'not_found', message: args!.path };
        return [...tree.keys()].filter((p) => p !== dir && p.slice(0, p.lastIndexOf('/')) === dir).map(entry);
      }
      case 'fs_path_variables': return {};
      case 'fs_launch_dirs': return [];
      case 'fs_search_cancel': return false;
      default: throw { code: 'unsupported', message: cmd };
    }
  };
  return { tree, calls, invoke };
});
vi.mock('@tauri-apps/api/core', () => ({ Channel: class { onmessage: (b: unknown) => void = () => {}; }, invoke: fake.invoke, convertFileSrc: (p: string, proto = 'asset') => `${proto}://localhost/${encodeURIComponent(p)}` }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));

import App from './App.svelte';
import { bookmarks } from './lib/bookmarks.svelte';
import { settings } from './lib/settings.svelte';
import { visits } from './lib/visits.svelte';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

let app: ReturnType<typeof mount> | undefined;
let target: HTMLElement;
let copied: string[] = [];

beforeEach(() => {
  localStorage.clear();
  bookmarks.reload();
  visits.reload();
  settings.showHidden = false;
  settings.dirs = {};
  settings.views = { hidden: ['parents', 'preview'], swipe: 'places' };
  localStorage.clear();
  copied = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => void copied.push(t) }, configurable: true });
  fake.calls.length = 0;
  fake.tree.clear();
  for (const p of ['C:', 'C:/Users', 'C:/Users/me', '//wsl$/Ubuntu', '//wsl$/Ubuntu/home', '//wsl$/Ubuntu/home/sanpino', '//wsl$/Ubuntu/home/sanpino/repos', '//wsl$/Ubuntu/home/sanpino/repos/My App']) fake.tree.set(p, 'dir');
  fake.tree.set('//wsl$/Ubuntu/home/sanpino/repos/メモ.txt', 'file');
  target = document.createElement('div');
  document.body.append(target);
});
afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
  document.body.innerHTML = '';
});

const start = async (): Promise<void> => {
  app = mount(App, { target });
  await settle();
};
const names = (): string[] => [...target.querySelectorAll('.file-explorer-name-text')].map((n) => n.textContent ?? '');
const crumbs = (): string[] => [...target.querySelectorAll('.file-explorer-crumb')].map((c) => c.textContent ?? '');
const tab = (): HTMLButtonElement => target.querySelector<HTMLButtonElement>('.tab-active .tab-main')!;
const press = async (key: string, init: KeyboardEventInit = { ctrlKey: true }): Promise<void> => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  await settle();
};
const pathInput = (): HTMLInputElement => target.querySelector<HTMLInputElement>('.file-explorer-path-input')!;
const editPath = async (): Promise<HTMLInputElement> => {
  target.querySelector<HTMLElement>('.file-explorer-path')!.click();
  await settle();
  return pathInput();
};
const typePath = async (text: string): Promise<void> => {
  const input = await editPath();
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await settle();
};
const repos = '\\\\wsl.localhost\\Ubuntu\\home\\sanpino\\repos';

describe('WSL on Windows', () => {
  it('shows and copies the full `\\\\wsl.localhost` path in the path field, breadcrumbs, tab and clipboard', async () => {
    await start();
    await typePath(repos);
    expect(crumbs()).toEqual(['PC', '\\\\wsl.localhost\\Ubuntu', 'home', 'sanpino', 'repos']);
    expect(names()).toEqual(['My App', 'メモ.txt']);
    expect(fake.calls.filter(([c]) => c === 'fs_list').at(-1)?.[1]).toEqual({ path: '\\\\wsl$\\Ubuntu\\home\\sanpino\\repos' });
    expect(tab().title).toBe(repos);
    expect((await editPath()).value).toBe(repos);
    pathInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle();
    await press('Escape', {});
    await press('C', { ctrlKey: true, shiftKey: true });
    expect(copied.at(-1)).toBe(repos);
    [...target.querySelectorAll<HTMLElement>('.file-explorer-item')].find((li) => li.textContent?.includes('メモ'))!.querySelector<HTMLElement>('.file-explorer-row')!.click();
    await settle();
    await press('C', { ctrlKey: true, shiftKey: true });
    expect(copied.at(-1)).toBe(`${repos}\\メモ.txt`);
    // saved tabs keep the `\\wsl$` form, so they open as before
    expect(JSON.parse(localStorage.getItem('fixplor.tabs')!).tabs[0].dir).toBe('\\\\wsl$\\Ubuntu/home/sanpino/repos');
  });

  it('the drive list and the root of a distribution use the `\\\\wsl.localhost` name', async () => {
    await start();
    await typePath('//wsl$/Ubuntu');
    expect(crumbs()).toEqual(['PC', '\\\\wsl.localhost\\Ubuntu']);
    expect(tab().textContent?.trim()).toBe('Ubuntu');
    expect(tab().title).toBe('\\\\wsl.localhost\\Ubuntu');
    target.querySelector<HTMLElement>('.file-explorer-crumb')!.click();
    await settle();
    // names starting with `\\` sort first, as before
    expect(names()).toEqual(['\\\\wsl.localhost\\Ubuntu', 'C:']);
  });
});
