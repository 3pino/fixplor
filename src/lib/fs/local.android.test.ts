import { describe, expect, it, vi } from 'vitest';
import { androidStoragePath, createLocalFs, type Call } from './local';

// Android: 置き場所のいちばん上は内部ストレージ。ゴミ箱は、その直下の .fixplor-trash（画面の仮想のフォルダ）
vi.mock('@3pino/app-kit-web/core/platform', () => ({ isAndroid: () => true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => `asset://${p}` }));

const ROOT = '/storage/emulated/0';

type Answers = Record<string, unknown>;
function fake(answers: Answers = {}) {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const call: Call = async (cmd, args) => {
    calls.push([cmd, args as Record<string, unknown> | undefined]);
    if (cmd === 'fs_start_dir') return ROOT as never;
    if (cmd in answers) return answers[cmd] as never;
    return undefined as never;
  };
  return { call, calls };
}

describe('このデバイス（Android）', () => {
  it('画面のいちばん上は内部ストレージ。OS のパスはその中の相対', async () => {
    const { call, calls } = fake({ fs_list: [] });
    const fs = await createLocalFs({ call });
    expect(fs.start).toBe('');
    await fs.api.list('Download');
    expect(calls.at(-1)).toEqual(['fs_list', { path: `${ROOT}/Download` }]);
    expect(fs.osPath('Download')).toBe(`${ROOT}/Download`);
    expect(fs.osPath('')).toBe(ROOT);
    expect(fs.fromOsPath(`${ROOT}/Download/a`)).toBe('Download/a');
  });

  it('ゴミ箱の印は、いちばん上の一覧に出る（隠しフォルダでも）', async () => {
    const { call } = fake({ fs_list: [] });
    const fs = await createLocalFs({ call });
    const top = await fs.api.list('');
    expect(top.find((e) => e.name === '.fixplor-trash')?.trash).toEqual({ kind: 'root' });
    expect(fs.rules.trashDir).toBe('.fixplor-trash');
    expect(fs.caps).toEqual({ restore: true, trash: true });
  });

  it('ゴミ箱の中身は fs_trash_list の答えを、画面の形にする', async () => {
    const { call } = fake({
      fs_trash_list: [
        { id: '0001-000001', original_path: `${ROOT}/Download/a.txt`, kind: 'file', size: 5, deleted_at: 1000 },
        { id: '0001-000000', original_path: `${ROOT}/a.txt`, kind: 'file', size: 4, deleted_at: 900 },
      ],
    });
    const fs = await createLocalFs({ call });
    const items = await fs.api.list('.fixplor-trash');
    // Items of one name are told apart (a listing is keyed by name); the screen shows the name from original_path
    expect(items.map((e) => e.name)).toEqual(['0001-000001', '0001-000000']);
    expect(items[0]).toMatchObject({ path: '.fixplor-trash/0001-000001', trash: { kind: 'item', entry: { id: '0001-000001', original_path: 'Download/a.txt' } } });
  });

  it('戻す・完全に消すは Rust の id で呼ぶ（戻したあとは fs_stat の形）', async () => {
    const { call, calls } = fake({ fs_trash_restore: `${ROOT}/Download/a.txt`, fs_stat: { name: 'a.txt', path: `${ROOT}/Download/a.txt`, kind: 'file', size: 5, modified: 1, hidden: false, readonly: false, symlink: false } });
    const fs = await createLocalFs({ call });
    const back = await fs.api.restore('0001-000001');
    expect(back.path).toBe('Download/a.txt');
    expect(calls.find((c) => c[0] === 'fs_trash_restore')?.[1]).toEqual({ volume: ROOT, id: '0001-000001' });
    await fs.api.purge('0001-000001');
    expect(calls.at(-1)).toEqual(['fs_trash_purge', { volume: ROOT, id: '0001-000001' }]);
  });

  it('削除は fs_trash（アプリの中のゴミ箱）。完全な削除は、ゴミ箱の中のものだけ', async () => {
    const { call, calls } = fake();
    const fs = await createLocalFs({ call });
    await fs.api.trash('Download/a.txt');
    expect(calls.at(-1)).toEqual(['fs_trash', { path: `${ROOT}/Download/a.txt` }]);
  });
});

describe('パスの表示と入力（Android。実際のパス）', () => {
  const SD_ROOT = '/storage/1A2B-3C4D';

  it('打ったパスを、保存領域とその中に分ける', () => {
    expect(androidStoragePath('/storage/emulated/0/')).toEqual({ volume: ROOT, dir: '' });
    expect(androidStoragePath(' /storage/emulated/0/Download/a b ')).toEqual({ volume: ROOT, dir: 'Download/a b' });
    expect(androidStoragePath('/sdcard/DCIM')).toEqual({ volume: ROOT, dir: 'DCIM' });
    expect(androidStoragePath('/storage/self/primary')).toEqual({ volume: ROOT, dir: '' });
    expect(androidStoragePath(`${SD_ROOT}/DCIM/../Music/`)).toEqual({ volume: SD_ROOT, dir: 'Music' });
    for (const text of ['/storage', '/storage/emulated', '/storage/emulated/10/a', '/storage/self', '/Download', 'storage/emulated/0', 'Download']) {
      expect(androidStoragePath(text), text).toBeNull();
    }
  });

  it('見せるパスは OS のパス。そのパスを打っても、相対の入力でも移れる', async () => {
    const { call } = fake();
    const fs = await createLocalFs({ call });
    expect(fs.api.fullPath!('')).toBe(ROOT);
    expect(fs.api.fullPath!('Download/a')).toBe(`${ROOT}/Download/a`);
    expect(fs.shownPath('Download')).toBe(`${ROOT}/Download`);
    expect(fs.api.resolveInputPath!(`${ROOT}/Download`, 'x')).toBe('Download');
    expect(fs.api.resolveInputPath!('Download', 'x')).toBe('Download');
    expect(fs.api.resolveInputPath!('./a', 'x')).toBe('x/a');
    expect(fs.api.resolveInputPath!('~/a', 'x')).toBe('a');
  });

  it('別の保存領域のパスは、本体がその置き場所で開く', async () => {
    const openElsewhere = vi.fn(async () => {});
    const { call } = fake();
    const internal = await createLocalFs({ call, openElsewhere });
    expect(internal.api.openTypedElsewhere!(`${ROOT}/Download`)).toBeNull();
    expect(internal.api.openTypedElsewhere!('Download')).toBeNull();
    await internal.api.openTypedElsewhere!(`${SD_ROOT}/DCIM`);
    expect(openElsewhere).toHaveBeenLastCalledWith(SD_ROOT, 'DCIM');
    const sd = await createLocalFs({ call, volume: SD_ROOT, openElsewhere });
    expect(sd.api.fullPath!('DCIM')).toBe(`${SD_ROOT}/DCIM`);
    expect(sd.api.resolveInputPath!(`${SD_ROOT}/DCIM`, '')).toBe('DCIM');
    await sd.api.openTypedElsewhere!('/storage/emulated/0');
    expect(openElsewhere).toHaveBeenLastCalledWith(ROOT, '');
  });
});

describe('フォルダへジャンプ（Android）', () => {
  it('デバイス全体のインデックスが無くても、ネットワークの候補を Rust で並べられる', async () => {
    const { call, calls } = fake({ fs_jump_search: { hits: [{ key: 'network-index:net\nfolder/a', path: '', score: 0 }], index: { state: 'none', count: 0 } } });
    const fs = await createLocalFs({ call });
    const item = { key: 'network-index:net\nfolder/a', place: 'net', dir: 'folder/a', names: ['a'], freq: null };
    const req = { words: ['a'], items: [item], anchors: [], local: 'local', index: false, exclude: [], limit: 5 };
    expect(await fs.jumpSearch(req, 'j')).toEqual({ hits: [{ key: item.key, dir: null, score: 0 }], index: { state: 'none', count: 0 } });
    expect(calls.at(-1)).toEqual(['fs_jump_search', { job: 'j', req }]);
  });
});

describe('フォルダのインデックス（Android には無い）', () => {
  it('Rust を呼ばず、様子は null', async () => {
    const { call, calls } = fake();
    const fs = await createLocalFs({ call });
    calls.length = 0;
    expect(await fs.dirIndexStatus()).toBeNull();
    expect(await fs.gitRoot('a/b')).toBeNull();
    expect(await fs.api.linkTarget?.('a/x.lnk')).toBeNull();
    expect(await fs.dirIndexDefaults()).toEqual([]);
    await fs.dirIndexConfigure(['a'], true);
    expect(calls).toEqual([]);
  });
});

describe('SD カード（/storage/<uuid>。別の置き場所）', () => {
  const SD_ROOT = '/storage/1A2B-3C4D';

  it('根はその SD カード。ゴミ箱は無い（削除は完全に消す）', async () => {
    const { call, calls } = fake({ fs_list: [] });
    const fs = await createLocalFs({ call, volume: SD_ROOT });
    expect(fs.caps).toEqual({ restore: false, trash: false });
    expect(fs.rules.trashDir).toBeNull();
    calls.length = 0;
    await fs.api.list("DCIM").catch(() => {});
    expect(calls.at(-1)).toEqual(['fs_list', { path: `${SD_ROOT}/DCIM` }]);
    await fs.api.remove!('DCIM/a.jpg');
    expect(calls.at(-1)).toEqual(['fs_remove', { path: `${SD_ROOT}/DCIM/a.jpg` }]);
  });

  it('内部ストレージの一覧には SD カードを出さない。SD の一覧は、差した SD カードだけ', async () => {
    const places = [
      { kind: 'volume', path: '/storage/emulated/0', name: '内部ストレージ' },
      { kind: 'volume', path: '/storage/1A2B-3C4D', name: 'SD カード（1A2B-3C4D）' },
    ];
    const { call } = fake({ fs_places: places });
    const fs = await createLocalFs({ call });
    expect((await fs.volumes()).map((v) => v.path)).toEqual([SD_ROOT]);
    expect((await fs.places()).map((p) => p.path)).not.toContain(SD_ROOT);
  });
});
