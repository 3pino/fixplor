// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

const dep = vi.hoisted(() => ({ check: vi.fn(), link: vi.fn(async (_u: string) => {}) }));
vi.mock('../lib/dependencies', async (orig) => ({ ...(await orig<typeof import('../lib/dependencies')>()), checkDependency: dep.check, openLink: dep.link }));

import DependencySettings from './DependencySettings.svelte';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

let app: ReturnType<typeof mount> | undefined;
const copied: string[] = [];

beforeEach(() => {
  document.body.innerHTML = '';
  copied.length = 0;
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => void copied.push(t) }, configurable: true });
  dep.check.mockReset();
  dep.link.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  if (app) void unmount(app);
  app = undefined;
});

const show = async (os: 'windows' | 'linux'): Promise<void> => {
  app = mount(DependencySettings, { target: document.body, props: { os } });
  await settle();
};
const row = (id: string): HTMLElement => document.querySelector<HTMLElement>(`[data-dependency="${id}"]`)!;

describe('設定の「依存」', () => {
  it('未インストールのものは「未インストール」と、インストールコマンド（この OS 向け）。コピーするとチェックに変わり 1 秒後に戻る。一括インストールコマンドも出る', async () => {
    dep.check.mockResolvedValue(null);
    await show('linux');
    expect(row('fd').textContent).toContain('未インストール');
    expect(row('fd').textContent).toContain('fd (fdfind)');
    expect(row('fd').textContent).toContain('フォルダをより高速に検索');
    expect(row('rg').textContent).toContain('rg (ripgrep)');
    expect(row('rg').textContent).toContain('ファイル内テキストをより高速に検索');
    expect(row('fd').querySelector('.dep-command')!.textContent).toBe('sudo apt install fd-find');
    expect(document.querySelector('.dep-note')).toBeNull();
    expect(document.querySelector('.dep-bulk-command')!.textContent).toBe('sudo apt install fd-find && sudo apt install ripgrep');

    vi.useFakeTimers();
    const copyBtn = row('fd').querySelector('.dep-copy') as HTMLElement;
    copyBtn.click();
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(copied).toEqual(['sudo apt install fd-find']);
    expect(copyBtn.classList.contains('dep-copy-done')).toBe(true);
    expect(copyBtn.querySelector('.lucide-check')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(999);
    flushSync();
    expect(copyBtn.classList.contains('dep-copy-done')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    flushSync();
    expect(copyBtn.classList.contains('dep-copy-done')).toBe(false);
    expect(copyBtn.querySelector('.lucide-copy')).not.toBeNull();

    const bulkBtn = document.querySelector('.dep-bulk-copy') as HTMLElement;
    bulkBtn.click();
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(copied).toEqual(['sudo apt install fd-find', 'sudo apt install fd-find && sudo apt install ripgrep']);
    expect(bulkBtn.classList.contains('dep-copy-done')).toBe(true);
    expect(bulkBtn.querySelector('.lucide-check')).not.toBeNull();
  });

  it('fd あるいは fdfind や rg がインストール済みのときは、名前と版を出し、一括インストールコマンドは出さない。GitHub を開ける。もう一度確認できる', async () => {
    dep.check.mockResolvedValue({ command: 'fdfind', version: 'fdfind 10.3.0' });
    await show('windows');
    expect(row('fd').textContent).toContain('インストール済み（fdfind 10.3.0）');
    expect(document.querySelector('.dep-bulk-command')).toBeNull();
    expect(document.querySelector('.deps-bulk')!.textContent).toContain('すべてインストール済み');
    (row('fd').querySelector('.dep-link') as HTMLElement).click();
    expect(dep.link).toHaveBeenCalledWith('https://github.com/sharkdp/fd');
    // アンインストールしたあとに、もう一度確認すると、変わる
    dep.check.mockResolvedValue(null);
    (document.querySelector('.dep-recheck') as HTMLElement).click();
    await settle();
    expect(row('fd').textContent).toContain('未インストール');
    expect(document.querySelector('.dep-bulk-command')!.textContent).toBe('winget install sharkdp.fd; winget install BurntSushi.ripgrep.MSVC');
  });

  it('確認できなかったときは、そう出す（未インストール扱いにはしない）', async () => {
    dep.check.mockRejectedValue(new Error('x'));
    await show('windows');
    expect(row('fd').textContent).toContain('確認できませんでした');
    expect(document.querySelector('.dep-bulk-command')).toBeNull();
  });
});
