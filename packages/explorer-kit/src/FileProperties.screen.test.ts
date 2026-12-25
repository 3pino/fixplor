// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { readFileSync } from 'node:fs';
import FileProperties from './FileProperties.svelte';
import FilePropertiesHost from './test-support/FilePropertiesHost.svelte';
import type { Entry, ExplorerApi } from './types';
import { explorer, fileActionRun, h } from './test-support/screen.svelte';

// プロパティの画面（読むだけ）。置き場所・本体は、メモリの中の偽物（test-support/screen.svelte.ts）

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;
afterEach(async () => {
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
  h.size.mockReset();
  h.size.mockImplementation(async () => ({ size: 12345, files: 3, dirs: 1 }));
  h.clip = { text: null, image: null, files: null, writable: true, supportsFiles: true };
  fileActionRun.mockClear();
});

const base: Entry = { name: 'a.txt', path: 'docs/a.txt', kind: 'file', size: 2048, modified: 1_700_000_000_000, mime: 'text/plain' };

function open(entry: Entry, onclose: () => void = () => {}): string {
  target = document.createElement('div');
  document.body.appendChild(target);
  instance = mount(FileProperties, { target, props: { explorer, entry, onclose } });
  flushSync();
  return document.body.textContent ?? '';
}

describe('プロパティ（読むだけ）', () => {
  it('名前・パス・種類（MIME）・サイズ・更新日時を出す。作成日時は出さない（置き場所が持たない）', () => {
    const text = open(base);
    expect(text).toContain('docs/a.txt');
    expect(text).toContain('TXT');
    expect(text).toContain('text/plain');
    expect(text).toContain('2.0 KB');
    expect(text).not.toContain('作成日時');
  });

  it('フォルダは計算中になり、サイズ取得後は件数を出す', async () => {
    open({ ...base, name: 'docs', path: 'docs', kind: 'dir', size: 0, mime: null, modified: 0 });
    expect(document.body.textContent).toContain('計算中');
    await vi.waitFor(() => expect(document.body.textContent).toContain('12,345'));
    expect(document.body.textContent).toContain('3 ファイル');
  });

  it('置き場所が足した項目の欄（部品が知らないもの）は出さない', () => {
    const text = open({ ...base, path: 'special/a.txt', extra_id: 'F1', other: 'M1' } as typeof base);
    expect(text).not.toContain('F1');
    expect(text).not.toContain('M1');
  });

  it('名前・パスを押すとコピーする（サイズ・更新日時は押せない）', async () => {
    open(base);
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.file-properties-copy')];
    expect(buttons.map((b) => b.textContent)).toEqual(['a.txt', 'docs/a.txt']);
    buttons[1].click();
    await vi.waitFor(() => expect(h.clip.text).toBe('docs/a.txt'));
  });

  it('見出し（名前・パスなど）は選べない', () => {
    const src = readFileSync('src/FileProperties.svelte', 'utf8');
    expect(src).toMatch(/\.file-properties dt \{[^}]*user-select: none/);
  });

  it('本体の操作（host.fileAction）は、ファイルにだけ出す。押すと、ファイルの名前を渡して閉じる', () => {
    const onclose = vi.fn();
    open(base, onclose);
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('本体の操作'))!;
    btn.click();
    expect(onclose).toHaveBeenCalled();
    expect(fileActionRun).toHaveBeenCalledWith(expect.objectContaining({ path: 'docs/a.txt' }), 'a.txt');
  });

  it('フォルダには本体の操作を出さない', () => {
    const text = open({ ...base, name: 'docs', path: 'docs', kind: 'dir', size: 0, mime: null });
    expect(text).not.toContain('本体の操作');
  });
});

describe('置き場所が持つ情報', () => {
  const text = (): string => document.body.textContent ?? '';
  const press = (label: string): void => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!.click();
  function show(extra: Partial<ExplorerApi>, entry: Entry = base, entries?: Entry[]): void {
    target = document.createElement('div');
    document.body.appendChild(target);
    const withExtra = { ...explorer, api: { ...explorer.api, ...extra } };
    instance = mount(FileProperties, { target, props: { explorer: withExtra, entry, entries, onclose: () => {} } });
    flushSync();
  }

  it('ファイルのサイズは、本体の操作が無くてもすぐ出る', () => {
    show({});
    expect(text()).toContain('2,048 バイト');
    expect(text()).not.toContain('計算中');
  });

  it('取れた項目のみを出す', async () => {
    show({ properties: async () => ({ path: '/home/me/docs/a.txt', remote: false, accessed: 1_700_000_000_000, sizeOnDisk: 4096, readonly: true, owner: 'me', mode: 'r--r--r-- (444)', openWith: 'Editor' }) });
    await vi.waitFor(() => expect(text()).toContain('r--r--r-- (444)'));
    for (const part of ['/home/me/docs/a.txt', 'アクセス日時', '4,096 バイト', '読み取り専用', '所有者', 'Editor']) expect(text()).toContain(part);
    for (const part of ['グループ', 'リンク先', '使用量', 'SHA-256', '不明']) expect(text()).not.toContain(part);
  });

  it('shows and copies the path the place writes its own way, also for the folder of several items', async () => {
    const displayPath = (p: string) => `\\\\host\\${p.replaceAll('/', '\\')}`;
    show({ displayPath, properties: async () => ({ path: '/os/docs/a.txt', remote: false }) });
    const copyButtons = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.file-properties-copy')];
    await vi.waitFor(() => expect(copyButtons().map((b) => b.textContent)).toEqual(['a.txt', '\\\\host\\docs\\a.txt']));
    copyButtons()[1].click();
    await vi.waitFor(() => expect(h.clip.text).toBe('\\\\host\\docs\\a.txt'));
    await unmount(instance!);
    target!.remove();
    show({ displayPath }, base, [base, { ...base, name: 'b.txt', path: 'docs/b.txt' }]);
    expect(copyButtons().map((b) => b.textContent)).toEqual(['\\\\host\\docs']);
  });

  it('ドライブは使用量と空きを出し、中は数えない', async () => {
    show({ properties: async () => ({ remote: false, volume: { total: 4096, free: 1024, fsType: 'ext4' } }) }, { ...base, name: 'C:', path: 'C:', kind: 'dir', size: 0, mime: null });
    await vi.waitFor(() => expect(text()).toContain('ext4'));
    expect(text()).toContain('3,072 バイト');
    expect(h.size).not.toHaveBeenCalled();
  });

  it('ネットワークの場所の中身は、ボタンを押すまで読まない', async () => {
    const fetched = vi.fn(async () => new Response(new Uint8Array([71, 73, 70, 56, 57, 97, 10, 0, 20, 0, ...new Array(22).fill(0)]), { status: 206 }));
    vi.stubGlobal('fetch', fetched);
    show({}, { ...base, name: 'a.gif', path: 'a.gif', size: 32, mime: null });
    expect(fetched).not.toHaveBeenCalled();
    press('詳細を読み込む');
    await vi.waitFor(() => expect(text()).toContain('10 × 20'));
    vi.unstubAllGlobals();
  });

  it('ハッシュは押したときのみ計算し、中止できる', async () => {
    let stopped: AbortSignal | undefined;
    const hash = vi.fn((_path: string, on: { progress(n: number): void; signal: AbortSignal }) => {
      stopped = on.signal;
      on.progress(1024);
      return new Promise<string>(() => {});
    });
    show({ hash });
    expect(hash).not.toHaveBeenCalled();
    press('計算');
    flushSync();
    expect(text()).toContain('50%');
    press('中止');
    flushSync();
    expect(stopped?.aborted).toBe(true);
    expect(text()).toContain('計算');
  });

  it('複数は合計を途中から出し、閉じると数えるのを止める', async () => {
    let signal: AbortSignal | undefined;
    const docs: Entry = { ...base, name: 'docs', path: 'x/docs', kind: 'dir', size: 0, mime: null };
    show(
      {
        sizeLive: (_paths, on) => {
          signal = on.signal;
          on.progress({ size: 500, files: 2, dirs: 0 });
          return new Promise(() => {});
        },
      },
      docs,
      [docs, { ...base, path: 'x/a.txt' }],
    );
    expect(text()).toContain('2 項目');
    expect(text()).toContain('500 バイト');
    expect(text()).toContain('2 ファイル');
    await unmount(instance!);
    instance = undefined;
    expect(signal?.aborted).toBe(true);
  });

  it('sizeLive が無い置き場所では、項目ごとに数えて足す', async () => {
    const docs: Entry = { ...base, name: 'docs', path: 'docs', kind: 'dir', size: 0, mime: null };
    show({}, docs, [docs, base]);
    await vi.waitFor(() => expect(text()).toContain('14,393 バイト'));
    expect(text()).toContain('4 ファイル・2 フォルダ');
  });
});

describe('フォルダサイズの stale ガード', () => {
  it('A→B→A の完了順逆転で最初の A のレスポンスを無視し、最後の A のレスポンスを表示する', async () => {
    // サイズの呼び出し順: A1(pending)→B(resolved immediately)→A2(pending)。完了順: B → A1(stale) → A2(accepted)
    let resolveA1!: (v: { size: number; files: number; dirs: number }) => void;
    let resolveA2!: (v: { size: number; files: number; dirs: number }) => void;
    h.size
      .mockImplementationOnce(() => new Promise((r) => { resolveA1 = r; }))
      .mockResolvedValueOnce({ size: 999, files: 1, dirs: 0 })
      .mockImplementationOnce(() => new Promise((r) => { resolveA2 = r; }));

    const dirA: Entry = { ...base, name: 'docs', path: 'docs', kind: 'dir', size: 0, mime: null, modified: 0 };
    const dirB: Entry = { ...base, name: 'sub', path: 'sub', kind: 'dir', size: 0, mime: null, modified: 0 };

    // 1 つのプロパティを開いたまま、見る項目を A → B → A と切り替える
    target = document.createElement('div');
    document.body.appendChild(target);
    const host = mount(FilePropertiesHost, { target, props: { explorer, entry: dirA } });
    instance = host;
    flushSync();
    expect(document.body.textContent).toContain('計算中');

    host.show(dirB);
    flushSync();
    await vi.waitFor(() => expect(document.body.textContent).toContain('999'));

    host.show(dirA);
    flushSync();

    // A1 のレスポンスを今届ける（stale: 切り替えで世代が進んでいる）。出ない
    resolveA1({ size: 1111, files: 5, dirs: 2 });
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(document.body.textContent).not.toContain('5 ファイル');
    expect(document.body.textContent).toContain('計算中');

    // A2 のレスポンス（採用）
    resolveA2({ size: 2222, files: 7, dirs: 3 });
    await vi.waitFor(() => expect(document.body.textContent).toContain('7 ファイル'));
    expect(document.body.textContent).not.toContain('5 ファイル');
  });
});

describe('ゴミ箱の項目（直下）は、元の名前と元の場所で出す', () => {
  const ID = '01HZX0000000000000000000AB';
  const trashed: Entry = {
    name: `${ID}--report.pdf`,
    path: `.trash/${ID}--report.pdf`,
    kind: 'file',
    size: 2048,
    modified: 1_700_000_000_000,
    mime: 'application/pdf',
    trash: { kind: 'item', entry: { id: ID, original_path: 'docs/report.pdf', kind: 'file', size: 2048, deleted_at: 0 } },
  };

  it('名前は元の名前、パスは別名のまま、元の場所を別に出す', () => {
    const text = open(trashed);
    expect(text).toContain('report.pdf');
    expect(text).toContain(`.trash/${ID}--report.pdf`);
    expect(text).toContain('元の場所');
    expect(text).toContain('docs/report.pdf');
    expect(document.querySelector('.file-properties-copy')?.textContent?.trim()).toBe('report.pdf');
  });

  it('ふつうの項目には「元の場所」を出さない', () => {
    const text = open(base);
    expect(text).not.toContain('元の場所');
  });
});
