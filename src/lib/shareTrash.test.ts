import { describe, expect, it } from 'vitest';
import { createDavFs } from './fs/webdav';
import type { Call } from './fs/call';
import { withShareTrash } from './shareTrash';

const SERVER = 'http://h:8100/disnans';
const BASE = 'smb://h/pinohub-share/';

const item = { id: '01A', original_path: 'ログ/memo.txt', kind: 'file', size: 3, deleted_at: 1 };
const raw = (path: string, extra: object = {}) => ({ name: path.slice(path.lastIndexOf('/') + 1), path, kind: 'file', size: 3, modified: 1, mime: null, ...extra });

function setup() {
  const calls: { cmd: string; args: any }[] = [];
  const call = (async (cmd: string, args: any) => {
    calls.push({ cmd, args });
    if (cmd === 'smbnet_list') return args.path === '' ? [{ name: 'public', path: 'public', kind: 'dir', size: null, modified: 0 }] : [];
    if (cmd === 'smbnet_remove') return null;
    const op = args.call;
    if (op.op === 'list') return { path: op.path, entries: [raw('.trash/01A--memo.txt', { trash: { kind: 'item', entry: item } })] };
    if (op.op === 'trash') return { ...item, original_path: op.path };
    if (op.op === 'restore') return raw(item.original_path);
    return null;
  }) as Call;
  const fs = withShareTrash(createDavFs({ id: 'p', base: BASE, call, proxySrc: (p) => p }), SERVER, call);
  const sent = () => calls.filter((c) => c.cmd === 'share_trash').map((c) => c.args.call);
  return { fs, calls, sent };
}

describe('Pinohub Share のゴミ箱', () => {
  it('共有の直下に .trash/ を見せ、中の項目の元の場所は共有の直下からにする', async () => {
    const { fs } = setup();
    expect((await fs.api.list('')).map((e) => [e.name, e.trash?.kind])).toEqual([['public', undefined], ['.trash', 'root']]);
    expect(fs.rules.trashDir).toBe('.trash');
    const [found] = await fs.api.list('.trash');
    expect(found.trash).toEqual({ kind: 'item', entry: { ...item, original_path: 'public/ログ/memo.txt' } });
    expect((await fs.api.listAll!('')).map((e) => e.name)).toEqual(['public']);
  });

  it('入れる・戻す・消すは、サーバーのパスで頼む', async () => {
    const { fs, calls, sent } = setup();
    expect((await fs.api.trash('public/ログ/memo.txt')).original_path).toBe('public/ログ/memo.txt');
    expect((await fs.api.restore('01A')).path).toBe('public/ログ/memo.txt');
    await fs.api.purge('01A');
    expect(sent()).toEqual([{ op: 'trash', path: 'ログ/memo.txt' }, { op: 'restore', id: '01A' }, { op: 'purge', id: '01A' }]);
    expect(calls.every((c) => c.cmd !== 'share_trash' || c.args.server === SERVER)).toBe(true);
  });

  it('完全な削除は、ゴミ箱に入れてから消す。変えられない場所は SMB に任せる', async () => {
    const { fs, calls, sent } = setup();
    expect(fs.api.trashable!('public/a')).toBe(true);
    expect(fs.api.trashable!('public')).toBe(false);
    expect(fs.api.trashable!('disnans-attachments/a')).toBe(false);
    await fs.api.remove!('public/a');
    expect(sent()).toEqual([{ op: 'trash', path: 'a' }, { op: 'purge', id: '01A' }]);
    await fs.api.remove!('disnans-attachments/a');
    expect(calls.at(-1)?.cmd).toBe('smbnet_remove');
  });

  it('ゴミ箱の中のものは、開く・移す・コピーをしない', async () => {
    const { fs, calls } = setup();
    await expect(fs.open('.trash/01A--memo.txt')).rejects.toMatchObject({ code: 'unsupported' });
    await expect(fs.api.move('.trash/01A--memo.txt', 'public/memo.txt')).rejects.toMatchObject({ code: 'unsupported' });
    await expect(fs.api.copy('.trash/01A--memo.txt', 'public/memo.txt')).rejects.toMatchObject({ code: 'unsupported' });
    expect(calls).toEqual([]);
  });
});
