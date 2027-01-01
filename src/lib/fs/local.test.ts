import { describe, expect, it, vi } from 'vitest';
import { createLocalFs, openHref, pathOfOpenHref, toFsError, type Call } from './local';
import { FsError, type FsEntry } from './types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => `asset://${p}` }));

const raw = (path: string, over: Partial<FsEntry> = {}): FsEntry => ({
  name: path.split(/[\\/]/).pop()!, path, kind: 'file', size: 3, modified: 5, hidden: false, readonly: false, symlink: false, ...over,
});

function fake(answers: Record<string, unknown>, start = '/home/me') {
  const calls: unknown[][] = [];
  const call: Call = async (cmd, args, headers) => {
    calls.push(headers ? [cmd, args, headers] : [cmd, args]);
    if (cmd === 'fs_start_dir') return start as never;
    const a = answers[cmd];
    if (a instanceof Error || (typeof a === 'object' && a !== null && 'code' in a)) throw a;
    return a as never;
  };
  return { call, calls };
}

it('ゴミ箱から戻せなかった理由は、UTF-8 でない名前を読める形にして出す', async () => {
  // 「テスト.txt」 in Shift_JIS, as `fs/name.rs` sends it
  const name = `${[0x83, 0x65, 0x83, 0x58, 0x83, 0x67].map((b) => String.fromCodePoint(b < 0x80 ? b : 0x10fe00 + b)).join('')}.txt`;
  const { call } = fake({ fs_os_trash_restore_many: [{ error: `元の場所に同じ名前があります: ${name}` }] });
  const fs = await createLocalFs({ call });
  expect(await fs.api.restoreMany!(['id'])).toEqual([{ error: '元の場所に同じ名前があります: テスト.txt' }]);
});

it('Windows の入力欄とジャンプは、同じフォルダの変数を解く', async () => {
  const { call } = fake({ fs_path_variables: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming', TEMP: 'D:\\tmp' } }, 'C:\\Users\\me');
  const fs = await createLocalFs({ call });
  expect(fs.variablePath('%appdata%')).toBe('C:/Users/me/AppData/Roaming');
  expect(fs.api.resolveInputPath?.('%APPDATA%\\\\my app//notes/', fs.start)).toBe('C:/Users/me/AppData/Roaming/my app/notes');
  expect(fs.variablePath('%TEMP%/a/../b')).toBe('D:/tmp/b');
  expect(fs.variablePath('%UNKNOWN%')).toBeNull();
  expect(fs.variablePath('%TEMP%not-a-path')).toBeNull();
});

describe('このデバイスの置き場所（POSIX）', () => {
  it('画面のパスを OS のパスに直して呼び、答えを画面のパスに直す', async () => {
    const { call, calls } = fake({ fs_list: [raw('/home/me/a.txt'), raw('/home/me/sub', { kind: 'dir', size: null, modified: null })], fs_move: raw('/home/me/b.txt') });
    const fs = await createLocalFs({ call });
    expect([fs.windows, fs.start]).toEqual([false, 'home/me']);
    expect(await fs.api.list('home/me')).toEqual([
      { name: 'a.txt', path: 'home/me/a.txt', kind: 'file', size: 3, modified: 5, mime: null },
      { name: 'sub', path: 'home/me/sub', kind: 'dir', size: 0, modified: 0, mime: null },
    ]);
    expect((await fs.api.move('home/me/a.txt', 'home/me/b.txt')).path).toBe('home/me/b.txt');
    expect(calls.slice(1)).toEqual([
      ['fs_list', { path: '/home/me' }],
      ['fs_move', { from: '/home/me/a.txt', to: '/home/me/b.txt', overwrite: false }],
    ]);
  });

  it('起動で渡されたフォルダを画面のパスにし、読めないときは空にする', async () => {
    const a = await createLocalFs({ call: fake({ fs_launch_dirs: ['/home/me/docs', '/tmp'] }).call });
    expect(await a.takeLaunchDirs()).toEqual(['home/me/docs', 'tmp']);
    const b = await createLocalFs({ call: fake({ fs_launch_dirs: new FsError('io', 'x') }).call });
    expect(await b.takeLaunchDirs()).toEqual([]);
  });

  it('フォルダのインデックスの様子は、そのまま', async () => {
    const status = { building: true, count: 12 };
    const { call, calls } = fake({ fs_dir_index_status: status });
    const fs = await createLocalFs({ call });
    expect(await fs.dirIndexStatus()).toEqual(status);
    expect(calls.slice(1)).toEqual([['fs_dir_index_status', undefined]]);
  });

  it('ジャンプの探索: 依頼を Rust へ渡し、見つけたフォルダは OS のパス → 画面のパスに戻す（候補はキーのまま）', async () => {
    const hits = [
      { key: 'visit:a', path: '', score: 2 },
      { key: '', path: '/home/me/docs', score: 1.5 },
      { key: '', path: '/home/me/docs/doc.txt', file: true, score: 0 },
    ];
    const { call, calls } = fake({ fs_jump_search: { hits, more: true, index: { state: 'first', count: 3 } } });
    const fs = await createLocalFs({ call });
    const req = { words: ['doc'], items: [], anchors: [], local: 'local', index: true, exclude: [], limit: 10 };
    expect(await fs.jumpSearch(req, 'j1')).toEqual({
      hits: [
        { key: 'visit:a', dir: null, score: 2 },
        { key: '', dir: 'home/me/docs', score: 1.5 },
        { key: '', dir: 'home/me/docs/doc.txt', file: true, score: 0 },
      ],
      more: true,
      index: { state: 'first', count: 3 },
    });
    expect(calls.slice(1)).toEqual([['fs_jump_search', { job: 'j1', req }]]);
  });

  it('中止は、動いていなくても失敗にしない', async () => {
    const { call, calls } = fake({ fs_search_cancel: new FsError('io', 'x') });
    const fs = await createLocalFs({ call });
    await expect(fs.cancelJob('j1')).resolves.toBeUndefined();
    expect(calls.at(-1)).toEqual(['fs_search_cancel', { job: 'j1' }]);
  });

  it('gitRoot: .git があるいちばん近いフォルダ（自分自身も含む）を返す。無ければ null。読めないところは「無い」とする', async () => {
    const stats: string[] = [];
    const make = (hasGit: string[]) => {
      stats.length = 0;
      const call: Call = async (cmd, args) => {
        if (cmd === 'fs_start_dir') return '/home/me' as never;
        if (cmd !== 'fs_stat') return undefined as never;
        const path = (args as { path: string }).path;
        stats.push(path);
        if (hasGit.includes(path)) return raw(path, { kind: 'dir' }) as never;
        throw new FsError(path.includes('/denied') ? 'denied' : 'not_found', 'x');
      };
      return createLocalFs({ call });
    };
    expect(await (await make(['/home/me/work/.git'])).gitRoot('home/me/work/app/src')).toBe('home/me/work');
    expect(stats).toEqual(['/home/me/work/app/src/.git', '/home/me/work/app/.git', '/home/me/work/.git']);
    expect(await (await make(['/home/me/work/.git'])).gitRoot('home/me/work')).toBe('home/me/work');
    expect(await (await make([])).gitRoot('home/me')).toBeNull();
    expect(stats).toEqual(['/home/me/.git', '/home/.git']);
    expect(await (await make(['/home/me/.git'])).gitRoot('home/denied/x')).toBe(null);
    // 根（空）は調べない
    expect(await (await make([])).gitRoot('')).toBeNull();
    expect(stats).toEqual([]);
  });

  it('フォルダのインデックス: 入れないものの既定を読み、一覧を渡す（すぐ作り直すかどうかも渡す）', async () => {
    const { call, calls } = fake({ fs_dir_index_defaults: ['.*', 'node_modules'], fs_dir_index_configure: undefined });
    const fs = await createLocalFs({ call });
    expect(await fs.dirIndexDefaults()).toEqual(['.*', 'node_modules']);
    await fs.dirIndexConfigure(['build-*'], true);
    expect(calls.slice(1)).toEqual([
      ['fs_dir_index_defaults', undefined],
      ['fs_dir_index_configure', { ignore: ['build-*'], rebuild: true }],
    ]);
  });

  it('隠しファイルは、出すと決めたときだけ一覧に入れる', async () => {
    let show = false;
    const { call } = fake({ fs_list: [raw('/a/.env', { hidden: true }), raw('/a/seen')] });
    const fs = await createLocalFs({ call, showHidden: () => show });
    expect((await fs.api.list('a')).map((e) => e.name)).toEqual(['seen']);
    show = true;
    expect((await fs.api.list('a')).map((e) => e.name)).toEqual(['.env', 'seen']);
  });

  it('keeps the online-only mark of a file (Windows cloud files)', async () => {
    const { call } = fake({ fs_list: [raw('/a/cloud.mp4', { onlineOnly: true }), raw('/a/here.mp4')] });
    const fs = await createLocalFs({ call });
    expect((await fs.api.list('a')).map((e) => [e.name, e.onlineOnly])).toEqual([['cloud.mp4', true], ['here.mp4', undefined]]);
  });

  it('フォルダのサイズ（一覧の列用）は、調べる項目に上限を付けて数える。上限で止まったら partial', async () => {
    const { call, calls } = fake({ fs_size: { size: 10, files: 2, dirs: 1, partial: true } });
    const fs = await createLocalFs({ call });
    expect(await fs.api.folderSize!('home/me/sub')).toEqual({ size: 10, partial: true });
    expect(calls[1]).toEqual(['fs_size', { path: '/home/me/sub', limit: 50_000 }]);
    // プロパティの大きさは、上限なし
    await fs.api.size('home/me/sub');
    expect(calls[2]).toEqual(['fs_size', { path: '/home/me/sub' }]);
  });

  it('フォルダを指すショートカット（.lnk）は、フォルダのアイコンで見せる（種類はファイルのまま）', async () => {
    const { call } = fake({ fs_list: [raw('/a/docs.lnk', { linkKind: 'dir' }), raw('/a/f.lnk', { linkKind: 'file' }), raw('/a/x.txt')] });
    const fs = await createLocalFs({ call });
    const list = await fs.api.list('a');
    expect(list.map((e) => [e.name, e.kind, e.iconKind])).toEqual([['docs.lnk', 'file', 'dir'], ['f.lnk', 'file', undefined], ['x.txt', 'file', undefined]]);
  });

  it('書き込みは、中身を生のバイト列で、パスをヘッダーで送る', async () => {
    const { call, calls } = fake({ fs_write: raw('/a/メモ.txt') });
    const fs = await createLocalFs({ call });
    await fs.api.write('a/メモ.txt', 'hi');
    const [cmd, body, headers] = calls[1] as [string, Uint8Array, Record<string, string>];
    expect(cmd).toBe('fs_write');
    expect([...body]).toEqual([104, 105]);
    expect(decodeURIComponent(headers['x-path'])).toBe('/a/メモ.txt');
  });

  it('ゴミ箱は OS のもの。入れたときの印（id）で、元の場所へ戻せる（Ctrl+Z）。印が無いときは戻せない', async () => {
    const { call, calls } = fake({ fs_trash: '/home/me/.local/share/Trash/info/x.trashinfo', fs_os_trash_restore: '/a/x', fs_stat: raw('/a/x') });
    const fs = await createLocalFs({ call });
    expect(fs.caps).toEqual({ restore: true, trash: true });
    const t = await fs.api.trash('a/x');
    expect(t).toMatchObject({ original_path: 'a/x', id: '/home/me/.local/share/Trash/info/x.trashinfo' });
    expect(calls[1]).toEqual(['fs_trash', { path: '/a/x' }]);
    expect((await fs.api.restore(t.id)).path).toBe('a/x');
    expect(calls.find((c) => c[0] === 'fs_os_trash_restore')?.[1]).toEqual({ id: '/home/me/.local/share/Trash/info/x.trashinfo' });
    // fs_trash がゴミ箱の中の項目を返せない（null）ときは、戻せない
    const none = fake({ fs_trash: null });
    const fs2 = await createLocalFs({ call: none.call });
    expect((await fs2.api.trash('a/y')).id).toBe('');
    await expect(fs2.api.restore('')).rejects.toMatchObject({ code: 'unsupported' });
  });

  it('失敗は code を保つ。無いフォルダは「無い」と見分ける', async () => {
    const { call } = fake({ fs_list: { code: 'not_found', message: '/nope' }, fs_mkdir: { code: 'exists', message: 'x' } });
    const fs = await createLocalFs({ call });
    const missing = await fs.api.list('nope').catch((e) => e);
    expect(missing).toBeInstanceOf(FsError);
    expect(fs.isMissing(missing)).toBe(true);
    const exists = await fs.api.mkdir('a').catch((e) => e);
    expect([exists.code, fs.isMissing(exists)]).toEqual(['exists', false]);
    expect(toFsError({ code: 'weird' }).code).toBe('io');
  });

  it('名前の決まり: POSIX では : などを使える。区切りと空は使えない', async () => {
    const fs = await createLocalFs({ call: fake({}).call });
    expect(fs.rules.nameError('', 'a:b?.txt')).toBeNull();
    expect(fs.rules.nameError('', 'a/b')).not.toBeNull();
    expect(fs.rules.nameError('', ' ')).not.toBeNull();
    expect(fs.rules.specialDir).toBeNull();
  });

  it('UTF-8 でない名前は、asset でなく Rust の中継で読む（asset は URL の文字の名前を開くので、別のファイルになる）', async () => {
    const fs = await createLocalFs({ call: fake({}).call });
    const name = `${String.fromCodePoint(0x10fe83)}e.png`;
    const url = fs.urls.readUrl({ name, path: `p/${name}`, kind: 'file', size: 3, modified: 5, mime: null });
    expect(url).toBe(`asset://local/local%3A/${encodeURIComponent(`/p/${name}`)}?v=5-3`);
    expect(fs.sources.pathOf(url)).toBe(`p/${name}`);
  });

  it('画像だけ、サムネイルの URL を持つ', async () => {
    const fs = await createLocalFs({ call: fake({}).call });
    const e = { name: 'a.png', path: 'p/a.png', kind: 'file' as const, size: 1, modified: 0, mime: null };
    expect(fs.urls.thumbUrl(e)).toBe('asset:///p/a.png');
    expect(fs.urls.thumbUrl({ ...e, name: 'a.txt' })).toBeNull();
    expect(pathOfOpenHref(fs.urls.href(e))).toBe('p/a.png');
  });

  it('asks for a small copy when a side is given, and for the file itself where none is made', async () => {
    const fs = await createLocalFs({ call: fake({}).call });
    const e = { name: 'a b.JPG', path: 'p/a b.JPG', kind: 'file' as const, size: 9, modified: 7, mime: null };
    expect(fs.urls.thumbUrl(e, 256)).toBe(`asset://local/local%3A/${encodeURIComponent('/p/a b.JPG')}?v=7-9&s=256`);
    expect(fs.urls.thumbFallback!(e)).toBe('asset:///p/a b.JPG');
    expect(fs.urls.thumbUrl({ ...e, name: 'v.svg', path: 'v.svg' }, 256)).toBe('asset:///v.svg');
    // showing a file that is only in the cloud would download it
    expect(fs.urls.thumbUrl({ ...e, onlineOnly: true }, 256)).toBeNull();
  });
});

describe('このデバイスの置き場所（Windows）', () => {
  it('いちばん上はドライブの一覧。そこへは書けない', async () => {
    const { call, calls } = fake({ fs_places: [{ kind: 'home', path: 'C:\\Users\\me', name: '' }, { kind: 'volume', path: 'C:\\', name: 'C:' }, { kind: 'volume', path: 'D:\\', name: 'D:' }], fs_list: [raw('C:\\Users')] }, 'C:\\Users\\me');
    const fs = await createLocalFs({ call });
    expect([fs.windows, fs.start]).toEqual([true, 'C:/Users/me']);
    expect((await fs.api.list('')).map((e) => [e.name, e.path, e.kind])).toEqual([['C:', 'C:', 'dir'], ['D:', 'D:', 'dir'], ['ゴミ箱', 'ゴミ箱', 'dir']]);
    expect((await fs.api.list('C:')).map((e) => e.path)).toEqual(['C:/Users']);
    expect(calls.at(-1)).toEqual(['fs_list', { path: 'C:\\' }]);
    await expect(fs.api.mkdir('')).rejects.toMatchObject({ code: 'unsupported' });
    expect(fs.osPath('C:/Users/me')).toBe('C:\\Users\\me');
    expect(fs.rules.nameError('C:', 'a:b')).not.toBeNull();
  });

  it('フォルダへのショートカット: Rust が答えたリンク先を画面のパスにする。無ければ null', async () => {
    const a = fake({ fs_link_dir: 'D:\\data\\proj' }, 'C:\\Users\\me');
    const fs = await createLocalFs({ call: a.call });
    expect(await fs.api.linkTarget?.('C:/Users/me/proj.lnk')).toBe('D:/data/proj');
    expect(a.calls.at(-1)).toEqual(['fs_link_dir', { path: 'C:\\Users\\me\\proj.lnk' }]);
    const none = await createLocalFs({ call: fake({ fs_link_dir: null }, 'C:\\Users\\me').call });
    expect(await none.api.linkTarget?.('C:/Users/me/x.lnk')).toBeNull();
  });

  it('ショートカットを作成: OS のパスで Rust へ頼み、作った項目を画面の形で受け取る（.lnk はショートカットの印付き）', async () => {
    const a = fake({ fs_create_shortcut: raw('C:\\Users\\me\\a.txt - ショートカット.lnk', { linkKind: 'file' }) }, 'C:\\Users\\me');
    const fs = await createLocalFs({ call: a.call });
    const made = await fs.api.createShortcut!('C:/Users/me/a.txt');
    expect(a.calls.at(-1)).toEqual(['fs_create_shortcut', { path: 'C:\\Users\\me\\a.txt' }]);
    expect([made.path, made.shortcut]).toEqual(['C:/Users/me/a.txt - ショートカット.lnk', true]);
  });

  it('いちばん上には、ドライブのあとに、登録した共有（\\\\ホスト\\共有）も並ぶ。共有の中も開ける', async () => {
    const { call, calls } = fake({ fs_places: [{ kind: 'volume', path: 'C:\\', name: 'C:' }], fs_list: [raw('\\\\nas\\pub\\docs', { kind: 'dir', size: null, modified: null })] }, 'C:\\Users\\me');
    const fs = await createLocalFs({ call, networkRoots: () => ['\\\\nas\\pub', '\\\\10.0.0.2\\share'] });
    expect((await fs.api.list('')).map((e) => [e.name, e.path])).toEqual([['C:', 'C:'], ['\\\\nas\\pub', '\\\\nas\\pub'], ['\\\\10.0.0.2\\share', '\\\\10.0.0.2\\share'], ['ゴミ箱', 'ゴミ箱']]);
    expect((await fs.api.list('\\\\nas\\pub')).map((e) => e.path)).toEqual(['\\\\nas\\pub/docs']);
    expect(calls.at(-1)).toEqual(['fs_list', { path: '\\\\nas\\pub\\' }]);
  });
});

describe('WSL paths (Windows)', () => {
  const places = [{ kind: 'home', path: 'C:\\Users\\me', name: '' }, { kind: 'volume', path: 'C:\\', name: 'C:' }, { kind: 'volume', path: '\\\\wsl$\\Ubuntu\\', name: 'WSL: Ubuntu' }, { kind: 'volume', path: '\\\\wsl$\\Ubuntu-22.04\\', name: 'WSL: Ubuntu-22.04' }];
  const windows = async (answers: Record<string, unknown> = {}) => createLocalFs({ call: fake({ fs_places: places, ...answers }, 'C:\\Users\\me').call });
  const repos = '\\\\wsl$\\Ubuntu/home/sanpino/repos';

  it('the path field opens `\\\\wsl.localhost`, `\\\\wsl$` and `/` forms as one screen path', async () => {
    const fs = await windows();
    const open = (text: string, cwd = 'C:/Users/me') => fs.api.resolveInputPath!(text, cwd);
    for (const text of ['\\\\wsl.localhost\\Ubuntu\\home\\sanpino\\repos', '\\\\wsl$\\Ubuntu\\home\\sanpino\\repos\\', '//wsl.localhost/Ubuntu/home/sanpino/repos', '//wsl$/Ubuntu/home/sanpino/repos/', ' \\\\wsl.localhost/Ubuntu\\home/sanpino\\repos ']) {
      expect(open(text), text).toBe(repos);
    }
    expect(open('\\\\wsl.localhost\\Ubuntu-22.04\\')).toBe('\\\\wsl$\\Ubuntu-22.04');
    expect(open('\\\\wsl.localhost\\Ubuntu\\home\\me\\My Documents\\メモ')).toBe('\\\\wsl$\\Ubuntu/home/me/My Documents/メモ');
  });

  it('inside a distribution, `/…` is a Linux path in it; other input works as before', async () => {
    const fs = await windows();
    const open = (text: string, cwd: string) => fs.api.resolveInputPath!(text, cwd);
    expect(open('/home/sanpino/repos', '\\\\wsl$\\Ubuntu/etc')).toBe(repos);
    expect(open('..', repos)).toBe('\\\\wsl$\\Ubuntu/home/sanpino');
    expect(open('./src', repos)).toBe(`${repos}/src`);
    expect(open('~', repos)).toBe('C:/Users/me');
    expect(open('/', repos)).toBe('\\\\wsl$\\Ubuntu');
    expect(open('C:\\Windows', repos)).toBe('C:/Windows');
    expect(open('/C:/Windows', repos)).toBe('C:/Windows');
    expect(open('\\\\nas\\share\\a', repos)).toBe('\\\\nas\\share/a');
    // Enter on the unchanged text stays, also for a folder saved in the `\\wsl.localhost` form
    const saved = '\\\\wsl.localhost\\Ubuntu/home';
    expect(open(fs.api.displayPath!(saved)!, saved)).toBe(saved);
  });

  it('the top lists distributions by their `\\\\wsl.localhost` name', async () => {
    const fs = await windows();
    expect((await fs.api.list('')).map((e) => [e.name, e.label])).toEqual([
      ['C:', undefined],
      ['\\\\wsl$\\Ubuntu', '\\\\wsl.localhost\\Ubuntu'],
      ['\\\\wsl$\\Ubuntu-22.04', '\\\\wsl.localhost\\Ubuntu-22.04'],
      ['ゴミ箱', undefined],
    ]);
  });

  it('shows the full path, and passes the `\\\\wsl$` path to Windows', async () => {
    const fs = await windows();
    expect(fs.shownPath(repos)).toBe('\\\\wsl.localhost\\Ubuntu\\home\\sanpino\\repos');
    expect(fs.api.displayPath!(repos)).toBe(fs.shownPath(repos));
    expect(fs.osPath(repos)).toBe('\\\\wsl$\\Ubuntu\\home\\sanpino\\repos');
    expect(fs.shownPath('C:/Users/me')).toBe('C:\\Users\\me');
    expect(fs.api.displayPath!('C:/Users/me')).toBeNull();
    expect(fs.shownPath('')).toBe('');
  });

  it('writes OS messages, link targets and launch folders in the same way', async () => {
    const fs = await createLocalFs({
      call: async <T>(cmd: string, args?: Record<string, unknown> | Uint8Array): Promise<T> => {
        if (cmd === 'fs_start_dir') return 'C:\\Users\\me' as T;
        if (cmd === 'fs_list') throw { code: 'denied', message: '\\\\wsl$\\Ubuntu\\root: access denied' };
        if (cmd === 'fs_props') return ((args as { path: string }).path === 'C:\\Users\\me\\repos.lnk' ? { linkTarget: '\\\\wsl$\\Ubuntu\\home\\sanpino\\repos' } : { linkTarget: '/home/sanpino/repos' }) as T;
        if (cmd === 'fs_launch_dirs') return ['\\\\wsl.localhost\\Ubuntu\\home'] as T;
        return (cmd === 'fs_places' ? places : null) as T;
      },
    });
    await expect(fs.api.list('\\\\wsl$\\Ubuntu/root')).rejects.toMatchObject({ code: 'denied', message: '\\\\wsl.localhost\\Ubuntu\\root: access denied' });
    expect((await fs.api.properties!('\\\\wsl$\\Ubuntu/home/me/link')).linkTarget).toBe('\\\\wsl.localhost\\Ubuntu\\home\\sanpino\\repos');
    // A shortcut outside WSL that points into it
    expect((await fs.api.properties!('C:/Users/me/repos.lnk')).linkTarget).toBe('\\\\wsl.localhost\\Ubuntu\\home\\sanpino\\repos');
    expect(await fs.takeLaunchDirs()).toEqual(['\\\\wsl$\\Ubuntu/home']);
  });

  it('Jump opens a typed WSL path and completes its last name', async () => {
    const fs = await windows();
    expect(fs.typedJump('\\\\wsl.localhost\\Ubuntu\\home\\sanpino\\rep')).toEqual({ paths: ['\\\\wsl$\\Ubuntu/home/sanpino/rep'], complete: { parent: '\\\\wsl$\\Ubuntu/home/sanpino', prefix: 'rep' } });
    expect(fs.typedJump('//wsl$/Ubuntu/home/sanpino/repos/')).toEqual({ paths: [repos] });
    // A distribution is completed from the drive list
    expect(fs.typedJump('\\\\wsl.localhost\\Ubu')).toEqual({ paths: ['\\\\wsl$\\Ubu'], complete: { parent: '', prefix: '\\\\wsl$\\ubu' } });
    // Without a distribution, and for other text, Jump searches as before
    for (const text of ['\\\\wsl.localhost\\', 'wsl.localhost ubuntu', '\\\\nas\\share\\a', 'repos']) expect(fs.typedJump(text), text).toBeNull();
    const linux = await createLocalFs({ call: fake({}).call });
    expect(linux.typedJump('//wsl$/Ubuntu/home')).toBeNull();
    expect(linux.api.displayPath).toBeUndefined();
  });
});

describe('WSL の中は、ゴミ箱へ移せない（確認のうえ完全に削除する）', () => {
  it('Windows の \\\\wsl$\\…・\\\\wsl.localhost\\… だけ。ふつうのドライブ・Linux では移せる', async () => {
    const win = await createLocalFs({ call: fake({ fs_places: [{ kind: 'home', path: 'C:\\Users\\me', name: '' }] }, 'C:\\Users\\me').call });
    const wsl = win.fromOsPath('\\\\wsl$\\Ubuntu\\home\\me\\a.txt');
    expect(win.osPath(wsl)).toBe('\\\\wsl$\\Ubuntu\\home\\me\\a.txt');
    expect(win.api.trashable?.(wsl)).toBe(false);
    expect(win.api.trashable?.(win.fromOsPath('\\\\wsl.localhost\\Ubuntu\\x'))).toBe(false);
    // No answer to the drive probe: do not assume a recycle bin.
    expect(win.api.trashable?.('C:/Users/me/a.txt')).toBe(false);
    // SMB の共有（\\ホスト\共有）も、ゴミ箱に入らない
    expect(win.api.trashable?.(win.fromOsPath('\\\\100.1.2.3\\share\\a.txt'))).toBe(false);
    const lin = await createLocalFs({ call: fake({}).call });
    expect(lin.api.trashable?.('home/me/a.txt')).toBe(true);
    // Linux: gio mount した共有（GVFS）は移せない
    expect(lin.api.trashable?.('run/user/1000/gvfs/smb-share:server=nas,share=pub/a.txt')).toBe(false);
    expect(lin.api.trashable?.('run/user/abc/gvfs/x')).toBe(true);
  });
});

describe('OS のゴミ箱（デスクトップ）', () => {
  const TRASH = '/home/me/.local/share/Trash';
  const item = (name: string, original: string, deleted_at: number, over: Record<string, unknown> = {}) => ({
    id: `${TRASH}/info/${name}.trashinfo`, data: `${TRASH}/files/${name}`, original_path: original, kind: 'file', size: 3, deleted_at, ...over,
  });
  // Newest first, as Rust gives them
  const items = [item('a.txt.2', '/home/me/b/a.txt', 200), item('a.txt', '/home/me/a.txt', 100), item('photos', '/home/me/photos', 50, { kind: 'dir', size: 0 })];

  it('いちばん上にゴミ箱のフォルダを出す。中身は元の場所つきで、同じ名前は番号で区別する', async () => {
    const fs = await createLocalFs({ call: fake({ fs_list: [], fs_os_trash_list: items }).call });
    expect(fs.rules.trashDir).toBe('ゴミ箱');
    expect((await fs.api.list('')).map((e) => [e.path, e.trash?.kind])).toEqual([['ゴミ箱', 'root']]);
    const listed = await fs.api.list('ゴミ箱');
    expect(listed.map((e) => [e.name, e.path, e.trash?.kind === 'item' ? e.trash.entry.original_path : null])).toEqual([
      ['a.txt (2)', 'ゴミ箱/a.txt (2)', 'home/me/b/a.txt'],
      ['a.txt', 'ゴミ箱/a.txt', 'home/me/a.txt'],
      ['photos', 'ゴミ箱/photos', 'home/me/photos'],
    ]);
    expect(listed[0].trash?.kind === 'item' && listed[0].trash.entry.original_text).toBe('/home/me/b/a.txt');
    // A newer item of the same name does not move the others
    const again = await createLocalFs({ call: fake({ fs_os_trash_list: items.slice(1) }).call });
    expect((await again.api.list('ゴミ箱'))[0].path).toBe('ゴミ箱/a.txt');
  });

  it('読むときだけ実体のパスを使う。ゴミ箱の中への書き込みは、Rust へ届かない', async () => {
    const { call, calls } = fake({ fs_os_trash_list: items, fs_list: [raw(`${TRASH}/files/photos/x.png`)], fs_copy: raw('/home/me/a.txt') });
    const fs = await createLocalFs({ call, newChannel: async () => ({ onmessage: () => {} }) });
    // A window that starts inside an item has not listed the trash yet
    const inside = await fs.api.list('ゴミ箱/photos');
    expect(inside.map((e) => [e.path, e.trash])).toEqual([['ゴミ箱/photos/x.png', { kind: 'descendant', id: items[2].id }]]);
    expect(calls.at(-1)).toEqual(['fs_list', { path: `${TRASH}/files/photos` }]);
    expect(fs.urls.thumbUrl(inside[0])).toBe(`asset://${TRASH}/files/photos/x.png`);
    await fs.api.copy('ゴミ箱/a.txt (2)', 'home/me/a.txt');
    expect(calls.at(-1)).toEqual(['fs_copy', { from: `${TRASH}/files/a.txt.2`, to: '/home/me/a.txt', overwrite: false }]);
    const before = calls.length;
    for (const write of [
      () => fs.api.trash('ゴミ箱/a.txt'),
      () => fs.api.remove!('ゴミ箱/a.txt'),
      () => fs.api.write('ゴミ箱/a.txt', 'x'),
      () => fs.api.mkdir('ゴミ箱/d'),
      () => fs.api.copy('home/me/a.txt', 'ゴミ箱/a.txt'),
      () => fs.api.move('home/me/z', 'ゴミ箱/a.txt'),
      () => fs.api.move('ゴミ箱/a.txt', 'home/me/elsewhere.txt'),
      () => fs.open('ゴミ箱/a.txt'),
      () => fs.api.compress!(['ゴミ箱/a.txt'], 'home/me/a.zip', 'zip'),
    ]) {
      await expect(write()).rejects.toMatchObject({ code: 'unsupported' });
    }
    expect(calls.length).toBe(before);
    await fs.api.sizeLive!(['ゴミ箱'], { progress: () => {}, signal: new AbortController().signal }).catch(() => {});
    expect(calls.find((c) => c[0] === 'fs_size_live')?.[1]).toMatchObject({ paths: items.map((t) => t.data) });
    // Not for the clipboard of the OS either
    expect(fs.osPath('ゴミ箱/a.txt')).toBe('');
    expect(fs.shownPath('ゴミ箱/a.txt')).toBe('ゴミ箱/a.txt');
  });

  it('完全な削除は OS の印で。切り取って元の場所へ貼ると戻り、取り消すと入れ直し、やり直すとまた戻る', async () => {
    const anew = `${TRASH}/info/a.txt.3.trashinfo`;
    const answers: Record<string, unknown> = { fs_os_trash_list: items, fs_os_trash_restore: '/home/me/a.txt', fs_stat: raw('/home/me/a.txt'), fs_trash: anew };
    const { call, calls } = fake(answers);
    const fs = await createLocalFs({ call });
    await fs.api.list('ゴミ箱');
    await fs.api.purge(items[0].id);
    expect(calls.at(-1)).toEqual(['fs_os_trash_purge', { id: items[0].id }]);
    const restored = () => calls.filter((c) => c[0] === 'fs_os_trash_restore').map((c) => (c[1] as { id: string }).id);
    expect((await fs.api.move('ゴミ箱/a.txt', 'home/me/a.txt')).path).toBe('home/me/a.txt');
    await fs.api.move('home/me/a.txt', 'ゴミ箱/a.txt');
    expect(calls.at(-1)).toEqual(['fs_trash', { path: '/home/me/a.txt' }]);
    answers.fs_os_trash_list = [{ ...items[1], id: anew }];
    await fs.api.move('ゴミ箱/a.txt', 'home/me/a.txt');
    expect(restored()).toEqual([items[1].id, anew]);
  });

  it('ゴミ箱の中の検索は、見える名前で絞る', async () => {
    const fs = await createLocalFs({ call: fake({ fs_os_trash_list: items }).call });
    const hits: string[] = [];
    await fs.api.search!({ dir: 'ゴミ箱', text: 'A.T' }, { hits: (es) => hits.push(...es.map((e) => `${e.name} @ ${e.path}`)), signal: new AbortController().signal });
    expect(hits).toEqual(['a.txt @ ゴミ箱/a.txt (2)', 'a.txt @ ゴミ箱/a.txt']);
  });

  it('Windows: ごみ箱の中のフォルダは、$R の実体を読む', async () => {
    const data = 'C:\\$Recycle.Bin\\S-1-5-21-1\\$RABC';
    const { call, calls } = fake({ fs_os_trash_list: [{ id: data, data, original_path: 'C:\\Users\\me\\dir', kind: 'dir', size: 0, deleted_at: 1 }], fs_list: [raw(`${data}\\a.txt`)] }, 'C:\\Users\\me');
    const fs = await createLocalFs({ call });
    const [dir] = await fs.api.list('ゴミ箱');
    expect(dir.trash).toMatchObject({ kind: 'item', entry: { id: data, original_path: 'C:/Users/me/dir' } });
    expect((await fs.api.list(dir.path)).map((e) => e.path)).toEqual(['ゴミ箱/dir/a.txt']);
    expect(calls.at(-1)).toEqual(['fs_list', { path: data }]);
  });
});

describe('既定のアプリで開くための URL', () => {
  it('パスを往復できる。ほかの URL は受けない', () => {
    expect(pathOfOpenHref(openHref('home/me/a b#1.txt'))).toBe('home/me/a b#1.txt');
    expect(pathOfOpenHref('https://example.com/')).toBeNull();
  });
});

describe('検索（Rust の fs_search。結果は少しずつ届く）', () => {
  /** fs_search は、onHits へ batch を流してから答える */
  function searcher(batches: FsEntry[][], outcome = { partial: null as string | null }, start = '/home/me') {
    const calls: [string, Record<string, unknown>][] = [];
    const channel: { onmessage: (b: FsEntry[]) => void } = { onmessage: () => {} };
    const call: Call = async (cmd, args) => {
      if (cmd === 'fs_start_dir') return start as never;
      if (cmd === 'fs_places') return [{ kind: 'volume', path: 'C:\\', name: 'C:' }, { kind: 'volume', path: 'D:\\', name: 'D:' }] as never;
      calls.push([cmd, args as Record<string, unknown>]);
      if (cmd === 'fs_search') for (const b of batches) channel.onmessage(b);
      return (cmd === 'fs_search' ? outcome : true) as never;
    };
    return { call, calls, newChannel: async () => channel };
  }

  it('OS のパスで頼み、届いた項目を画面の形に直して渡す。隠しファイルを出すかも伝える。上限で止めた理由を返す', async () => {
    const s = searcher([[raw('/home/me/a/cat.png')], [raw('/home/me/cat.txt'), raw('/home/me/b/c/cat', { kind: 'dir', size: null })]], { partial: 'scan' });
    const fs = await createLocalFs({ call: s.call, newChannel: s.newChannel, showHidden: () => true });
    const got: string[] = [];
    const out = await fs.api.search!({ dir: 'home/me', text: 'cat' }, { hits: (e) => got.push(...e.map((x) => `${x.path}:${x.kind}`)), signal: new AbortController().signal });
    expect(got).toEqual(['home/me/a/cat.png:file', 'home/me/cat.txt:file', 'home/me/b/c/cat:dir']);
    expect(out).toEqual({ partial: 'scan' });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0][0]).toBe('fs_search');
    expect(s.calls[0][1]).toMatchObject({ dir: '/home/me', text: 'cat', showHidden: true });
    expect(String(s.calls[0][1].job)).toMatch(/^search-\d+$/);
    expect(s.calls[0][1].onHits).toBeDefined();
  });

  it('中止すると、Rust の検索も止める（job で）。中止したあとに届いた結果は渡さない', async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const channel: { onmessage: (b: FsEntry[]) => void } = { onmessage: () => {} };
    const ac = new AbortController();
    const call: Call = async (cmd, args) => {
      if (cmd === 'fs_start_dir') return '/home/me' as never;
      calls.push([cmd, args as Record<string, unknown>]);
      if (cmd === 'fs_search') {
        // 検索の途中で中止され、そのあと結果が届き、Rust は止まった（aborted）と答える
        ac.abort();
        channel.onmessage([raw('/home/me/late')]);
        throw { code: 'aborted', message: '中止しました' };
      }
      return true as never;
    };
    const fs = await createLocalFs({ call, newChannel: async () => channel });
    const got: string[] = [];
    await expect(fs.api.search!({ dir: 'home/me', text: 'x' }, { hits: (e) => got.push(...e.map((x) => x.path)), signal: ac.signal })).rejects.toMatchObject({ code: 'aborted' });
    expect(got).toEqual([]);
    expect(calls.map((c) => c[0])).toEqual(['fs_search', 'fs_search_cancel']);
    expect(calls[1][1]).toEqual({ job: calls[0][1].job });
  });

  it('中身の検索は続きの有無を渡し、続きの行は OS のパスで頼む', async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const channel: { onmessage: (b: unknown[]) => void } = { onmessage: () => {} };
    const call: Call = async (cmd, args) => {
      if (cmd === 'fs_start_dir') return '/home/me' as never;
      calls.push([cmd, args as Record<string, unknown>]);
      if (cmd === 'fs_grep') channel.onmessage([{ entry: raw('/home/me/a.log'), matches: [{ line: 1, text: 'x' }], more: true }]);
      return (cmd === 'fs_grep' ? { partial: null } : [{ line: 2, text: 'x' }]) as never;
    };
    const fs = await createLocalFs({ call, newChannel: async () => channel as never });
    const signal = new AbortController().signal;
    const got: unknown[] = [];
    await fs.api.grep!({ dir: 'home/me', text: 'x' }, { hits: (h) => got.push(...h.map((x) => [x.entry.path, x.more])), signal });
    expect(got).toEqual([['home/me/a.log', true]]);
    await expect(fs.api.grepLines!({ path: 'home/me/a.log', text: 'x' }, 1, 201, signal)).resolves.toEqual([{ line: 2, text: 'x' }]);
    expect(calls.at(-1)).toEqual(['fs_grep_lines', { path: '/home/me/a.log', text: 'x', caseSensitive: false, skip: 1, take: 201, job: expect.stringMatching(/^grep-\d+$/) }]);
  });

  it('始める前から中止されていたら、Rust を呼ばない', async () => {
    const s = searcher([]);
    const fs = await createLocalFs({ call: s.call, newChannel: s.newChannel });
    const ac = new AbortController();
    ac.abort();
    await expect(fs.api.search!({ dir: 'home/me', text: 'x' }, { hits: () => {}, signal: ac.signal })).rejects.toMatchObject({ code: 'aborted' });
    expect(s.calls).toEqual([]);
  });

  it('Windows のいちばん上からは、ドライブを 1 つずつ探す（件数の上限で止まったら、残りは探さない）', async () => {
    const s = searcher([[raw('C:\\a\\cat')]], { partial: null }, 'C:\\Users\\me');
    const fs = await createLocalFs({ call: s.call, newChannel: s.newChannel });
    const out = await fs.api.search!({ dir: '', text: 'cat' }, { hits: () => {}, signal: new AbortController().signal });
    expect(s.calls.filter((c) => c[0] === 'fs_search').map((c) => c[1].dir)).toEqual(['C:\\', 'D:\\']);
    expect(out).toEqual({ partial: null });
    const s2 = searcher([], { partial: 'hits' }, 'C:\\Users\\me');
    const fs2 = await createLocalFs({ call: s2.call, newChannel: s2.newChannel });
    const out2 = await fs2.api.search!({ dir: '', text: 'cat' }, { hits: () => {}, signal: new AbortController().signal });
    expect(s2.calls.filter((c) => c[0] === 'fs_search')).toHaveLength(1);
    expect(out2).toEqual({ partial: 'hits' });
  });
});
