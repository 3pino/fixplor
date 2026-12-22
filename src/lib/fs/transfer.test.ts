import { describe, expect, it, vi } from 'vitest';
import { createLocalFs, type Call } from './local';
import { createDavFs } from './webdav';

// What pasting, undo and cancel rely on: a stop reaches Rust with the right job, new files never replace
// existing ones, and places that delete for good are known as such.

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => `asset://${p}` }));

type Args = Record<string, unknown>;
const coded = (code: string): object => ({ code, message: code });
const raw = (path: string) => ({ name: path.split(/[\\/]/).pop()!, path, kind: 'file', size: 3, modified: 5, hidden: false, readonly: false, symlink: false, mime: null, etag: null });

/** Rust that hangs in `hang` until the cancel command arrives with its job */
function rust(hang: string, start = '/home/me', answers: Record<string, () => unknown> = {}) {
  const calls: { cmd: string; args: Args; headers?: Record<string, string> }[] = [];
  let stop: ((job: unknown) => void) | undefined;
  let early = 1;
  const call: Call = async (cmd, args, headers) => {
    calls.push({ cmd, args: args as Args, ...(headers ? { headers } : {}) });
    if (cmd === 'fs_start_dir') return start as never;
    if (cmd === hang) {
      const job = (args as Args).job;
      return new Promise((_, reject) => (stop = (j) => j === job && reject(coded('aborted')))) as never;
    }
    if (cmd === 'fs_search_cancel' || cmd === 'dav_cancel') {
      // The first cancel comes before the command has registered its job
      if (early-- > 0) return false as never;
      stop?.((args as Args).job);
      return true as never;
    }
    return (answers[cmd]?.() ?? raw('/x')) as never;
  };
  return { call, calls, of: (cmd: string) => calls.filter((c) => c.cmd === cmd) };
}

describe('stopping a transfer', () => {
  it('stops a local copy, move and batch in Rust', async () => {
    for (const [cmd, run] of [
      ['fs_copy', (api, s) => api.copy('a', 'b', false, s)],
      ['fs_move', (api, s) => api.move('a', 'b', false, s)],
      ['fs_copy_many', (api, s) => api.copyMany!([{ from: 'a', to: 'b' }], s)],
      ['fs_move_many', (api, s) => api.moveMany!([{ from: 'a', to: 'b' }], s)],
    ] as [string, (api: Awaited<ReturnType<typeof createLocalFs>>['api'], s: AbortSignal) => Promise<unknown>][]) {
      const r = rust(cmd);
      const { api } = await createLocalFs({ call: r.call });
      const ctl = new AbortController();
      const pending = run(api, ctl.signal);
      ctl.abort();
      await expect(pending, cmd).rejects.toMatchObject({ code: 'aborted' });
      expect(r.of('fs_search_cancel').at(-1)!.args.job).toBe(r.of(cmd)[0].args.job);
    }
  });

  it('stops a copy and an upload inside SMB, SFTP and FTP, but not a WebDAV request', async () => {
    for (const [base, proto] of [['smb://nas/s/', 'smbnet'], ['sftp://nas/', 'sftp'], ['ftp://nas/', 'ftp']]) {
      const r = rust(`${proto}_copy`);
      const { api } = createDavFs({ id: 'p', base, call: r.call, onProgress: async () => () => {} });
      const ctl = new AbortController();
      const pending = api.copy('a', 'b', false, ctl.signal);
      ctl.abort();
      await expect(pending, proto).rejects.toMatchObject({ code: 'aborted' });
    }
    const smb = rust('smbnet_put_local');
    const api = createDavFs({ id: 'p', base: 'smb://nas/s/', call: smb.call, onProgress: async () => () => {} }).api;
    const ctl = new AbortController();
    const pending = api.putNative!('a', '/tmp/a', ctl.signal);
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });

    const dav = rust('none');
    await createDavFs({ id: 'p', base: 'https://nas/', call: dav.call, onProgress: async () => () => {} }).api.copy('a', 'b', false, new AbortController().signal);
    expect(dav.of('dav_copy')[0].args).not.toHaveProperty('job');
  });
});

describe('new files never replace existing ones', () => {
  it('a local upload asks Rust to create', async () => {
    const r = rust('none');
    const { api } = await createLocalFs({ call: r.call });
    await api.upload('a.txt', new Blob(['x']), undefined, { createOnly: true }).promise;
    await api.write('a.txt', 'x');
    expect(r.of('fs_write').map((c) => c.headers!['x-create'])).toEqual(['1', undefined]);
  });

  it('a network upload ignores a version it remembers from a list', async () => {
    const r = rust('none', '', { dav_list: () => [{ ...raw('a.txt'), etag: 'old' }] });
    const { api } = createDavFs({ id: 'p', base: 'https://nas/', call: r.call, onProgress: async () => () => {} });
    await api.list('');
    await api.upload('a.txt', new Blob(['x']), undefined, { createOnly: true }).promise;
    expect(r.of('dav_put_open')[0].args.ifMatch).toBeNull();
  });
});

describe('places that delete for good', () => {
  it('Windows: drives without a Recycle Bin are not trashable, also when connected later', async () => {
    let drives = ['Z:\\'];
    const r = rust('none', 'C:\\Users\\me', {
      fs_drives_without_trash: () => drives,
      fs_trash: () => {
        throw coded('no_trash');
      },
    });
    const { api } = await createLocalFs({ call: r.call });
    expect(['C:/a', 'Z:/a', 'E:/a', '//nas/s/a'].map((p) => api.trashable!(p))).toEqual([true, false, true, false]);
    drives = ['Z:\\', 'E:\\'];
    await expect(api.trash('E:/a')).rejects.toMatchObject({ code: 'no_trash' });
    expect(api.trashable!('E:/a')).toBe(false);
  });

  it('batch results carry the code', async () => {
    const r = rust('none', '/home/me', { fs_move_many: () => [{ error: 'x', code: 'partial' }, { entry: raw('/b') }] });
    const { api } = await createLocalFs({ call: r.call });
    expect(await api.moveMany!([{ from: 'a', to: 'b' }, { from: 'c', to: 'd' }])).toMatchObject([{ error: 'x', code: 'partial' }, { entry: { path: 'b' } }]);
  });
});
