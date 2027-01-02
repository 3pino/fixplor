import { describe, expect, it, vi } from 'vitest';
import { createDavFs, davProxyUrl, type DavProgress } from './webdav';
import { FsError, type DavEntry } from './types';
import type { Call } from './call';

const BASE = 'https://h.example/dav/';
const ID = 'place-1';

const raw = (name: string, over: Partial<DavEntry> = {}): DavEntry => ({
  name,
  path: name,
  kind: 'file',
  size: 3,
  modified: 1000,
  hidden: false,
  mime: 'text/plain',
  etag: `e-${name}`,
  ...over,
});

type Rec = { cmd: string; args: unknown; headers?: Record<string, string> };

function fake(reply: (cmd: string, args: unknown, headers?: Record<string, string>) => unknown = () => undefined) {
  const calls: Rec[] = [];
  const call: Call = async <T>(cmd: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>) => {
    calls.push({ cmd, args, headers });
    const r = reply(cmd, args, headers);
    if (r instanceof Error) throw r;
    return r as T;
  };
  return { calls, call };
}

function make(reply?: Parameters<typeof fake>[0], extra: Partial<Parameters<typeof createDavFs>[0]> = {}) {
  const f = fake(reply);
  const fs = createDavFs({ id: ID, base: BASE, proxySrc: (p) => `proxy://x/${p}`, thumbSrc: (p) => `thumb://x/${p}`, call: f.call, onProgress: async () => () => {}, ...extra });
  return { ...f, fs };
}

describe('一覧', () => {
  it('Rust の項目を、画面の形に直す（種類・大きさ・更新日時・MIME）', async () => {
    const { fs } = make(() => [raw('a.txt'), raw('d', { kind: 'dir', size: null, modified: null, mime: null, etag: null })]);
    expect(await fs.api.list('docs')).toEqual([
      { name: 'a.txt', path: 'a.txt', kind: 'file', size: 3, modified: 1000, mime: 'text/plain' },
      { name: 'd', path: 'd', kind: 'dir', size: 0, modified: 0, mime: null },
    ]);
  });

  it('接続先とパスをそのまま Rust へ渡す。隠しファイルは、設定に従う', async () => {
    let show = false;
    const { fs, calls } = make(() => [raw('a'), raw('.h', { hidden: true })], { showHidden: () => show });
    expect((await fs.api.list('x/y')).map((e) => e.name)).toEqual(['a']);
    expect(calls[0]).toMatchObject({ cmd: 'dav_list', args: { place: ID, base: BASE, path: 'x/y' } });
    show = true;
    expect((await fs.api.list('x/y')).map((e) => e.name)).toEqual(['a', '.h']);
  });

  it('Rust の失敗は FsError（code つき）になる。形の違うものは io', async () => {
    const { fs } = make(() => Object.assign(new Error('x'), { code: 'offline', message: '接続できません: x' }));
    await expect(fs.api.list('')).rejects.toMatchObject({ name: 'FsError', code: 'offline' });
    const odd = make(() => new Error('boom'));
    await expect(odd.fs.api.list('')).rejects.toMatchObject({ code: 'io' });
    const plain = make(() => {
      throw { code: 'auth', message: '認証' };
    });
    await expect(plain.fs.api.list('')).rejects.toMatchObject({ code: 'auth' });
  });
});

describe('取り込みのフォルダの一時の名前', () => {
  it('WebDAV は使わず（`.part` の名前やフォルダの移動を拒むサーバーがある）、ほかの接続方式は使う', () => {
    expect(make().fs.api.stageFolders).toBe(false);
    for (const base of ['sftp://nas.example/home/', 'ftp://nas.example/', 'ftps://nas.example/', 'smb://nas.example/share/']) {
      expect(make(undefined, { base }).fs.api.stageFolders, base).toBe(true);
    }
  });
});

describe('SFTP（接続先が sftp:// なら、sftp_* のコマンド。書き込みの続き・中止は共通）', () => {
  const SFTP = 'sftp://nas.example:22/home/me/';

  it('一覧・作成・移動・コピー・削除・大きさは sftp_*、接続先とパスをそのまま渡す', async () => {
    const { fs, calls } = make(() => [raw('a.txt')], { base: SFTP });
    await fs.api.list('x');
    await fs.api.mkdir('x/y').catch(() => {});
    await fs.api.move('a', 'b').catch(() => {});
    await fs.api.copy('a', 'b').catch(() => {});
    await fs.api.remove?.('a');
    await fs.api.size('a').catch(() => {});
    expect(calls.map((c) => c.cmd)).toEqual(['sftp_list', 'sftp_mkdir', 'sftp_move', 'sftp_copy', 'sftp_remove', 'sftp_size']);
    expect(calls[0]).toMatchObject({ args: { place: ID, base: SFTP, path: 'x' } });
  });

  it('書き込みは sftp_put_open で始め、中身を送る・終えるのは WebDAV と同じ dav_put_chunk・dav_put_finish', async () => {
    const { fs, calls } = make((cmd) => (cmd === 'dav_put_finish' ? raw('n.txt', { path: 'n.txt' }) : undefined), { base: SFTP });
    await fs.api.write('n.txt', 'abc');
    expect(calls.map((c) => c.cmd)).toEqual(['sftp_put_open', 'dav_put_chunk', 'dav_put_finish']);
  });

  it('開くのは、保存をサーバーへ戻すコピー（方式を渡す）', async () => {
    const { fs, calls } = make((cmd) => (cmd === 'edits_open' ? '/data/edits/x/file/a.pdf' : undefined), { base: SFTP });
    await fs.open('a.pdf');
    expect(calls.map((c) => c.cmd)).toEqual(['edits_open', 'fs_open']);
    expect(calls[0]).toMatchObject({ args: { proto: 'sftp' } });
  });

  it('SMB（smb://。共有名の無い接続先も）は smbnet_*。書き込みの続き・中止は共通', async () => {
    for (const base of ['smb://nas.local/', 'smb://nas.local/public/docs/']) {
      const { fs, calls } = make((cmd) => (cmd === 'dav_put_finish' ? raw('n.txt', { path: 'n.txt' }) : [raw('a.txt')]), { base });
      await fs.api.list('');
      await fs.api.write('n.txt', 'abc');
      expect(calls.map((c) => c.cmd), base).toEqual(['smbnet_list', 'smbnet_put_open', 'dav_put_chunk', 'dav_put_finish']);
      expect(calls[0]).toMatchObject({ args: { place: ID, base, path: '' } });
    }
  });

  it('SMB getNative cancels via dav_cancel with the same job id and skips calling Rust when already aborted', async () => {
    const pre = new AbortController();
    pre.abort();
    const first = make(() => undefined, { base: 'smb://nas.local/public/' });
    await expect(first.fs.api.getNative!('a.bin', '/tmp/a.bin', pre.signal)).rejects.toMatchObject({ code: 'aborted' });
    expect(first.calls).toEqual([]);

    const ctl = new AbortController();
    let rejectDownload!: (e: unknown) => void;
    const second = make(
      (cmd) => {
        if (cmd === 'smbnet_get_local') {
          return new Promise((_res, rej) => {
            rejectDownload = rej;
          });
        }
        if (cmd === 'dav_cancel') {
          rejectDownload(Object.assign(new Error('中止しました'), { code: 'aborted' }));
          return true;
        }
        return undefined;
      },
      { base: 'smb://nas.local/public/' },
    );
    const pending = second.fs.api.getNative!('a.bin', '/tmp/a.bin', ctl.signal);
    await vi.waitFor(() => expect(second.calls.some((c) => c.cmd === 'smbnet_get_local')).toBe(true));
    const dlJob = (second.calls.find((c) => c.cmd === 'smbnet_get_local')!.args as { job: string }).job;
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    expect(second.calls.find((c) => c.cmd === 'dav_cancel')?.args).toEqual({ job: dlJob });
  });

  it('SMB のコピーと、別の置き場所からのコピーは、その job が運んだ大きさを伝える', async () => {
    const base = 'smb://nas.local/public/';
    let listener!: (p: { job: string; done: number; total: number }) => void;
    let listening = 0;
    const onProgress = async (h: typeof listener) => {
      listener = h;
      listening++;
      return () => {
        listening--;
      };
    };
    const { fs, calls } = make(
      (_cmd, args) => {
        const { job } = args as { job?: string };
        if (job) {
          listener({ job: 'another', done: 9, total: 9 });
          listener({ job, done: 1, total: 3 });
        }
        return raw('b', { path: 'b' });
      },
      { base, onProgress },
    );
    const told: [number, number][] = [];
    const onBytes = (done: number, total: number): void => void told.push([done, total]);
    await fs.api.copy('a', 'b', false, undefined, onBytes);
    await fs.api.putFrom!('b', fs.api.serverRef!('x/y.bin')!, undefined, onBytes);
    // A file dropped from outside
    await fs.api.copyLocalFile!('/home/u/z.bin', 'z.bin', false, { onBytes });
    expect(told).toEqual([[1, 3], [1, 3], [1, 3]]);
    expect(listening).toBe(0);
    expect(calls[1]).toMatchObject({ cmd: 'smbnet_put_from', args: { place: ID, base, path: 'b', fromPlace: ID, fromBase: base, fromPath: 'x/y.bin' } });
    // Nothing to stop and nobody listening: no job
    await fs.api.move('a', 'c');
    expect(calls[3].args).not.toHaveProperty('job');
  });

  it('WebDAV・SFTP・FTP は、デバイスや別の置き場所との間を net_* で運ぶ', async () => {
    for (const [base, proto] of [['https://nas.example/dav/', 'dav'], ['sftp://nas.example/home/', 'sftp'], ['ftp://nas.example/pub/', 'ftp']]) {
      const { fs, calls } = make(() => raw('b', { path: 'b' }), { base });
      await fs.api.putNative!('b', '/tmp/a');
      await fs.api.getNative!('b', '/tmp/c');
      await fs.api.putFrom!('b', { proto: 'smbnet', place: 'other', base: 'smb://nas.local/public/', path: 'x' });
      const to = { proto, place: ID, base, path: 'b' };
      expect(calls.map((c) => [c.cmd, c.args]), base).toMatchObject([
        ['net_put_local', { to, local: '/tmp/a' }],
        ['net_get_local', { from: to, dest: '/tmp/c' }],
        ['net_put_from', { to, from: { proto: 'smbnet', place: 'other', path: 'x' } }],
      ]);
      expect(fs.api.serverRef!('b'), base).toEqual(to);
      // 置き場所の中のコピー・移動は進み具合を伝えないので、大きさを先に数えない
      expect([fs.api.carriesBytes, fs.api.carriesBytesAcross], base).toEqual([undefined, true]);
    }
  });

  it('FTP（ftp://・ftps://）は ftp_*。書き込みの続き・中止は共通', async () => {
    for (const base of ['ftp://nas.example/pub/', 'ftps://nas.example/']) {
      const { fs, calls } = make((cmd) => (cmd === 'dav_put_finish' ? raw('n.txt', { path: 'n.txt' }) : [raw('a.txt')]), { base });
      await fs.api.list('x');
      await fs.api.mkdir('x/y').catch(() => {});
      await fs.api.move('a', 'b').catch(() => {});
      await fs.api.copy('a', 'b').catch(() => {});
      await fs.api.remove?.('a');
      await fs.api.write('n.txt', 'abc').catch(() => {});
      expect(calls.map((c) => c.cmd).slice(0, 5), base).toEqual(['ftp_list', 'ftp_mkdir', 'ftp_move', 'ftp_copy', 'ftp_remove']);
      expect(calls.map((c) => c.cmd).slice(5), base).toEqual(['ftp_put_open', 'dav_put_chunk', 'dav_put_finish']);
    }
  });

  it('WebDAV（https）は今までどおり dav_*', async () => {
    const { fs, calls } = make(() => [raw('a.txt')]);
    await fs.api.list('');
    expect(calls[0].cmd).toBe('dav_list');
  });
});

describe('書き込み（黙って上書きしない）', () => {
  const opens = (calls: Rec[]) => calls.filter((c) => c.cmd === 'dav_put_open').map((c) => c.args as { ifMatch: string | null; size: number; job: string; path: string });

  it('一覧に無かったパスへの書き込みは「作成」（ETag なし）。open・chunk・finish の順で、中身はバイト列、job は同じもの', async () => {
    const { fs, calls } = make((cmd) => (cmd === 'dav_put_finish' ? raw('新 規.txt', { path: '新 規.txt' }) : undefined));
    await fs.api.write('新 規.txt', 'abc');
    expect(calls.map((c) => c.cmd)).toEqual(['dav_put_open', 'dav_put_chunk', 'dav_put_finish']);
    const [open] = opens(calls);
    expect(open).toEqual({ place: ID, base: BASE, path: '新 規.txt', size: 3, ifMatch: null, job: expect.any(String) });
    expect(calls[1].args).toEqual(new TextEncoder().encode('abc'));
    expect(calls[1].headers).toEqual({ 'x-job': encodeURIComponent(open.job) });
    expect(calls[2].args).toEqual({ job: open.job });
  });

  it('大きいファイルは、4 MiB ずつ順に流す（全体を一度にメモリへ載せない）。空のファイルは chunk なし', async () => {
    const { fs, calls } = make((cmd) => (cmd === 'dav_put_finish' ? raw('big') : undefined));
    await fs.api.write('big', new Blob([new Uint8Array(9 * 1024 * 1024)]));
    const sizes = calls.filter((c) => c.cmd === 'dav_put_chunk').map((c) => (c.args as Uint8Array).length);
    expect(sizes).toEqual([4 * 1024 * 1024, 4 * 1024 * 1024, 1024 * 1024]);
    expect(opens(calls)[0].size).toBe(9 * 1024 * 1024);
    const empty = make((cmd) => (cmd === 'dav_put_finish' ? raw('e') : undefined));
    await empty.fs.api.write('e', '');
    expect(empty.calls.map((c) => c.cmd)).toEqual(['dav_put_open', 'dav_put_finish']);
  });

  it('途中で送れなくなったら、サーバーの本当の答え（dav_put_finish の失敗）を返す', async () => {
    const { fs, calls } = make((cmd) => {
      if (cmd === 'dav_put_chunk') return Object.assign(new Error('x'), { code: 'io', message: '送信が止まりました' });
      if (cmd === 'dav_put_finish') return Object.assign(new Error('x'), { code: 'exists', message: '同名' });
      return undefined;
    });
    await expect(fs.api.write('a', 'x')).rejects.toMatchObject({ code: 'exists' });
    expect(calls.map((c) => c.cmd)).toEqual(['dav_put_open', 'dav_put_chunk', 'dav_put_finish']);
  });

  it('一覧で読んだ ETag があるパスへの書き込みは、その ETag を ifMatch に付ける（上書き）', async () => {
    const { fs, calls } = make((cmd) => (cmd === 'dav_list' ? [raw('a.txt', { etag: '5-abc' })] : raw('a.txt', { etag: '6-def' })));
    await fs.api.list('');
    await fs.api.write('a.txt', new Blob(['hello']));
    expect(opens(calls)[0].ifMatch).toBe('5-abc');
    // 書いた結果の ETag を一時記憶する（続けて上書きできる）
    await fs.api.write('a.txt', 'again');
    expect(opens(calls)[1].ifMatch).toBe('6-def');
  });

  it('ETag を返さないサーバーのファイルは、一覧のあとでも「作成」になる（上書きは通さない）', async () => {
    const { fs, calls } = make((cmd) => (cmd === 'dav_list' ? [raw('a.txt', { etag: null })] : raw('a.txt', { etag: null })));
    await fs.api.list('');
    await fs.api.write('a.txt', 'x');
    expect(opens(calls)[0].ifMatch).toBeNull();
  });

  it('消した・移したパスの ETag は忘れる（同じ名前の新しいファイルを、古い ETag で上書きしない）', async () => {
    const { fs, calls } = make((cmd) => (cmd === 'dav_list' ? [raw('a.txt'), raw('dir/b.txt', { path: 'dir/b.txt' })] : cmd === 'dav_move' ? raw('c.txt') : raw('x')));
    await fs.api.list('');
    await fs.api.move('a.txt', 'c.txt');
    await fs.api.remove!('dir');
    await fs.api.write('a.txt', '1');
    await fs.api.write('dir/b.txt', '2');
    expect(opens(calls).map((o) => o.ifMatch)).toEqual([null, null]);
  });

  it('読んだあとに相手が変わっていた（precondition）は、そのまま失敗として返る', async () => {
    const { fs } = make((cmd) => (cmd === 'dav_put_finish' ? Object.assign(new Error('412'), { code: 'precondition' }) : undefined));
    await expect(fs.api.write('a', 'x')).rejects.toMatchObject({ code: 'precondition' });
  });
});

describe('操作', () => {
  it('作成・移動・コピーは Rust の dav_* に、overwrite を明示して渡す（既定は false）', async () => {
    const { fs, calls } = make(() => raw('x'));
    await fs.api.mkdir('d');
    await fs.api.move('a', 'b');
    await fs.api.move('a', 'b', true);
    await fs.api.copy('a', 'b');
    await fs.api.copy('a', 'b', true);
    expect(calls.map((c) => [c.cmd, c.args])).toEqual([
      ['dav_mkdir', { place: ID, base: BASE, path: 'd' }],
      ['dav_move', { place: ID, base: BASE, from: 'a', to: 'b', overwrite: false }],
      ['dav_move', { place: ID, base: BASE, from: 'a', to: 'b', overwrite: true }],
      ['dav_copy', { place: ID, base: BASE, from: 'a', to: 'b', overwrite: false }],
      ['dav_copy', { place: ID, base: BASE, from: 'a', to: 'b', overwrite: true }],
    ]);
  });

  it('削除は完全な削除（dav_remove）。ゴミ箱の口は使えない', async () => {
    const { fs, calls } = make();
    await fs.api.remove!('a');
    expect(calls[0]).toMatchObject({ cmd: 'dav_remove', args: { place: ID, base: BASE, path: 'a' } });
    for (const f of [() => fs.api.trash('a'), () => fs.api.restore('x'), () => fs.api.purge('x')]) {
      await expect(f()).rejects.toMatchObject({ code: 'unsupported' });
    }
    expect(calls).toHaveLength(1);
  });

  it('大きさ: 数え終わった値を返す。途中で打ち切られたら、全体の値として見せず失敗にする', async () => {
    const ok = make(() => ({ size: 10, files: 2, dirs: 1, partial: false }));
    expect(await ok.fs.api.size('d')).toEqual({ size: 10, files: 2, dirs: 1 });
    const part = make(() => ({ size: 10, files: 2, dirs: 1, partial: true }));
    await expect(part.fs.api.size('d')).rejects.toMatchObject({ code: 'too_large' });
  });
});

describe('送る（進み具合・中止）', () => {
  function withProgress() {
    let handler: ((p: DavProgress) => void) | null = null;
    let stopped = 0;
    return {
      onProgress: async (h: (p: DavProgress) => void) => {
        handler = h;
        return () => void stopped++;
      },
      emit: (p: DavProgress) => handler?.(p),
      stopped: () => stopped,
    };
  }

  it('自分の job の進みだけを割合にして知らせ、終わったら受け取りをやめる', async () => {
    const pr = withProgress();
    let job = '';
    const { fs } = make((cmd, a) => {
      if (cmd === 'dav_put_finish') return raw('f.bin');
      if (cmd !== 'dav_put_open') return undefined;
      job = (a as { job: string }).job;
      pr.emit({ job: 'someone-else', done: 99, total: 100 });
      pr.emit({ job, done: 25, total: 100 });
      pr.emit({ job, done: 100, total: 100 });
      return undefined;
    }, { onProgress: pr.onProgress });
    const seen: number[] = [];
    await fs.api.upload('f.bin', new Blob(['x']), (r) => seen.push(r)).promise;
    expect(seen).toEqual([0.25, 1]);
    expect(pr.stopped()).toBe(1);
  });

  it('失敗しても、進みの受け取りはやめる', async () => {
    const pr = withProgress();
    const { fs } = make(() => Object.assign(new Error('x'), { code: 'offline' }), { onProgress: pr.onProgress });
    await expect(fs.api.upload('a', new Blob(['x'])).promise).rejects.toMatchObject({ code: 'offline' });
    expect(pr.stopped()).toBe(1);
  });

  it('abort は、送っている job を中止する（dav_cancel）。止まったら、続きの中身は送らず、結果は aborted', async () => {
    let release: () => void = () => {};
    const { fs, calls } = make((cmd) => {
      if (cmd === 'dav_put_chunk') return new Promise<void>((r) => (release = r));
      if (cmd === 'dav_put_finish') return Object.assign(new Error('x'), { code: 'aborted' });
      return true;
    });
    const h = fs.api.upload('a', new Blob([new Uint8Array(9 * 1024 * 1024)]));
    await vi.waitFor(() => expect(calls.some((c) => c.cmd === 'dav_put_chunk')).toBe(true));
    h.abort();
    const open = calls.find((c) => c.cmd === 'dav_put_open')!.args as { job: string };
    expect((calls.find((c) => c.cmd === 'dav_cancel')!.args as { job: string }).job).toBe(open.job);
    release();
    await expect(h.promise).rejects.toMatchObject({ code: 'aborted' });
    expect(calls.filter((c) => c.cmd === 'dav_put_chunk')).toHaveLength(1);
  });

  it('接続の最中に中止されたら、開き終わった時点でもう一度中止を伝える（取っ手が間に合わなくても止まる）。中身は送らない', async () => {
    let release: () => void = () => {};
    const { fs, calls } = make((cmd) => {
      if (cmd === 'dav_put_open') return new Promise<void>((r) => (release = r));
      if (cmd === 'dav_put_finish') return Object.assign(new Error('x'), { code: 'aborted' });
      return true;
    });
    const h = fs.api.upload('a', new Blob(['x']));
    await vi.waitFor(() => expect(calls.some((c) => c.cmd === 'dav_put_open')).toBe(true));
    h.abort();
    release();
    await expect(h.promise).rejects.toMatchObject({ code: 'aborted' });
    expect(calls.filter((c) => c.cmd === 'dav_cancel')).toHaveLength(2);
    expect(calls.some((c) => c.cmd === 'dav_put_chunk')).toBe(false);
  });

  it('送り始める前に中止したら、送らない', async () => {
    const { fs, calls } = make(() => raw('a'));
    const h = fs.api.upload('a', new Blob(['x']));
    h.abort();
    await expect(h.promise).rejects.toMatchObject({ code: 'aborted' });
    expect(calls.some((c) => c.cmd === 'dav_put_open')).toBe(false);
  });
});

describe('見る・開く', () => {
  it('画像・PDF は、Rust の中継（fixdav）の URL で読む。置き場所の id・接続先・パスを段ごとに符号化し、更新日時と大きさを付ける。画像でないものの縮小版は無い', () => {
    const { fs } = make();
    const img = { name: 'p q.png', path: 'a b/p q.png', kind: 'file' as const, size: 1, modified: 7, mime: 'image/png' };
    const url = `proxy://x/${ID}/${encodeURIComponent(BASE)}/a%20b/p%20q.png?v=7-1`;
    expect(fs.urls.thumbUrl(img)).toBe(url);
    expect(fs.urls.readUrl(img)).toBe(url);
    expect(fs.urls.thumbUrl({ ...img, name: 'a.txt', path: 'a.txt', mime: 'text/plain' })).toBeNull();
    expect(fs.urls.thumbUrl({ ...img, kind: 'dir' })).toBeNull();
    // with a side, a small copy is asked of Rust
    expect(fs.urls.thumbUrl(img, 128)).toBe(`${url.replace('proxy:', 'thumb:')}&s=128`);
    expect(fs.urls.thumbFallback!(img)).toBe(url);
    const pdf = { ...img, name: 'd.pdf', path: 'd.pdf', mime: 'application/pdf' };
    expect(fs.urls.pdfSource(pdf)).toEqual({ url: `proxy://x/${ID}/${encodeURIComponent(BASE)}/d.pdf?v=7-1`, key: `${ID}:d.pdf:7:1` });
    expect(fs.urls.pdfSource({ ...pdf, size: 51 * 1024 * 1024 })).toBeNull();
    expect(fs.urls.pdfSource(img)).toBeNull();
  });

  it('tells Rust where the server gives the thumbnail, for images and PDFs', () => {
    const { fs } = make(undefined, { serverThumb: (p) => (p.startsWith('s/') ? `http://h/api/shared/${p}?thumb=1` : null) });
    const img = { name: 'a.png', path: 's/a.png', kind: 'file' as const, size: 1, modified: 7, mime: 'image/png' };
    const from = (p: string): string => `&from=${encodeURIComponent(`http://h/api/shared/${p}?thumb=1`)}`;
    expect(fs.urls.thumbUrl(img, 256)).toBe(`thumb://x/${ID}/${encodeURIComponent(BASE)}/s/a.png?v=7-1&s=256${from('s/a.png')}`);
    // without a side, and what is shown when no small copy can be made, are the file itself
    expect(fs.urls.thumbUrl(img)).toBe(fs.urls.readUrl(img));
    const pdf = { ...img, name: 'd.pdf', path: 's/d.pdf', mime: 'application/pdf' };
    expect(fs.urls.pdfSource(pdf)?.thumb).toBe(`thumb://x/${ID}/${encodeURIComponent(BASE)}/s/d.pdf?v=7-1&s=512${from('s/d.pdf')}`);
    expect(fs.urls.pdfSource({ ...pdf, path: 'o/d.pdf' })?.thumb).toBeUndefined();
  });

  it('表示の URL から、元のパスをたどれる（拡大表示の「保存」で、既定のアプリで開く）。作っていない URL は分からない', () => {
    const { fs } = make();
    const url = fs.urls.readUrl({ name: 'a.png', path: 'x/a.png', kind: 'file', size: 1, modified: 0, mime: null })!;
    expect(fs.sources.pathOf(url)).toBe('x/a.png');
    expect(fs.sources.pathOf('proxy://other')).toBeNull();
  });

  it('davProxyUrl: 日本語・記号・空の段も崩れない（Rust の parse_path が元に戻す形）', () => {
    expect(davProxyUrl('id', 'https://h/dav', '日本/a#b?c', 'v', (p) => `s://${p}`)).toBe(`s://id/${encodeURIComponent('https://h/dav')}/${encodeURIComponent('日本')}/a%23b%3Fc?v=v`);
  });

  it('認証が通らなかったら（auth）、知らせる口を呼んで、失敗はそのまま返す。ほかの失敗では呼ばない', async () => {
    const onAuthError = vi.fn();
    const bad = make(() => Object.assign(new Error('x'), { code: 'auth' }), { onAuthError });
    await expect(bad.fs.api.list('')).rejects.toMatchObject({ code: 'auth' });
    expect(onAuthError).toHaveBeenCalledTimes(1);
    const off = make(() => Object.assign(new Error('x'), { code: 'offline' }), { onAuthError });
    await expect(off.fs.api.list('')).rejects.toMatchObject({ code: 'offline' });
    expect(onAuthError).toHaveBeenCalledTimes(1);
  });

  it('開く: コピーを用意してから、その場所を既定のアプリで開く', async () => {
    const { fs, calls } = make((cmd) => (cmd === 'edits_open' ? '/data/edits/x/file/a.pdf' : undefined), { name: () => 'NAS' });
    await fs.open('docs/a.pdf');
    expect(calls[0]).toMatchObject({ cmd: 'edits_open', args: { proto: 'dav', place: ID, base: BASE, placeName: 'NAS', path: 'docs/a.pdf' } });
    expect(calls[1]).toMatchObject({ cmd: 'fs_open', args: { path: '/data/edits/x/file/a.pdf' } });
  });

  it('アプリを選択して開くのは、PC のときだけ。一覧は名前だけで取り、選んでから受け取る', async () => {
    expect(make().fs.api.openWith).toBeUndefined();
    const { fs, calls } = make((cmd) => (cmd === 'edits_open' ? '/data/edits/x/file/a.txt' : cmd === 'edits_apps' ? [] : undefined), { openWith: true });
    await fs.api.openWith!.list('docs/a.txt');
    expect(calls).toMatchObject([{ cmd: 'edits_apps', args: { name: 'a.txt' } }]);
    await fs.api.openWith!.run('docs/a.txt', 'editor');
    expect(calls.slice(1)).toMatchObject([{ cmd: 'edits_open' }, { cmd: 'fs_open_with', args: { path: '/data/edits/x/file/a.txt', app: 'editor' } }]);
  });

  it('名前の決まり: 空・/ を含む名前は使えない。特別なフォルダは無い', () => {
    const { fs } = make();
    expect(fs.rules.specialDir).toBeNull();
    expect(fs.rules.nameError('', '')).not.toBeNull();
    expect(fs.rules.nameError('', 'a/b')).not.toBeNull();
    expect(fs.rules.nameError('', 'ok.txt')).toBeNull();
  });

  it('「無い」の判定は not_found・not_dir だけ', () => {
    const { fs } = make();
    expect(fs.isMissing(new FsError('not_found', ''))).toBe(true);
    expect(fs.isMissing(new FsError('offline', ''))).toBe(false);
    expect(fs.isMissing(new Error('x'))).toBe(false);
  });
});

describe('検索（Rust が場所を読んで探す。結果は少しずつ届く）', () => {
  type Channel = { onmessage: (batch: unknown) => void };
  const newChannel = async (): Promise<Channel> => ({ onmessage: () => {} });
  const at = { proto: 'dav', place: ID, base: BASE, path: 'docs' };

  it('名前の検索は net_search に頼み、届いた項目を画面の形に直して渡す', async () => {
    const { fs, calls } = make(
      (cmd, args) => {
        if (cmd !== 'net_search') return undefined;
        (args as { onHits: Channel }).onHits.onmessage([raw('docs/Cat.txt', { name: 'Cat.txt' })]);
        return { partial: null };
      },
      { newChannel },
    );
    const got: string[] = [];
    const out = await fs.api.search!({ dir: 'docs', text: 'cat' }, { hits: (e) => got.push(...e.map((x) => `${x.path}:${x.size}`)), signal: new AbortController().signal });
    expect(got).toEqual(['docs/Cat.txt:3']);
    expect(out).toEqual({ partial: null });
    expect(calls[0].args).toMatchObject({ at, text: 'cat', dirsOnly: false, showHidden: false });
  });

  it('中身の検索は net_grep、続きの行は net_grep_lines', async () => {
    const line = { line: 2, text: 'cat' };
    const { fs, calls } = make(
      (cmd, args) => {
        if (cmd === 'net_grep_lines') return [line];
        (args as { onHits: Channel }).onHits.onmessage([{ entry: raw('docs/a.txt', { name: 'a.txt' }), matches: [line], more: true }]);
        return { partial: null };
      },
      { newChannel },
    );
    const got: string[] = [];
    await fs.api.grep!({ dir: 'docs', text: 'cat', useIgnore: true }, { hits: (h) => got.push(...h.map((x) => `${x.entry.path}:${x.more}`)), signal: new AbortController().signal });
    expect(got).toEqual(['docs/a.txt:true']);
    expect(await fs.api.grepLines!({ path: 'docs/a.txt', text: 'cat' }, 20, 201, new AbortController().signal)).toEqual([line]);
    expect(calls.map((c) => c.args)).toMatchObject([
      { at, caseSensitive: false, showHidden: false, useIgnore: true },
      { at: { ...at, path: 'docs/a.txt' }, skip: 20, take: 201 },
    ]);
  });

  it('やめたら dav_cancel で止める。後から届いた分は渡さない', async () => {
    const ac = new AbortController();
    let channel: Channel | undefined;
    let finish = (): void => {};
    const { fs, calls } = make(
      (cmd, args) => {
        if (cmd === 'dav_cancel') {
          finish();
          return true;
        }
        channel = (args as { onHits: Channel }).onHits;
        return new Promise((_, reject) => (finish = () => reject({ code: 'aborted', message: '中止しました' })));
      },
      { newChannel },
    );
    const got: string[] = [];
    const running = fs.api.search!({ dir: 'docs', text: 'cat' }, { hits: (e) => got.push(...e.map((x) => x.path)), signal: ac.signal });
    await vi.waitFor(() => expect(channel).toBeDefined());
    ac.abort();
    await expect(running).rejects.toMatchObject({ code: 'aborted' });
    channel!.onmessage([raw('late')]);
    expect(got).toEqual([]);
    expect(calls.map((c) => c.cmd)).toEqual(['net_search', 'dav_cancel']);
  });
});
