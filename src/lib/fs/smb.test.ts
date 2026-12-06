import { describe, expect, it } from 'vitest';
import type { Call } from './call';
import { createSmb, smbUnc } from './smb';

describe('共有の Windows 上のパス', () => {
  it('smb://ホスト/共有/… から \\\\ホスト\\共有 を作る（つながなくても。共有名が無ければ null）', () => {
    expect(smbUnc('smb://100.1.2.3/share')).toBe('\\\\100.1.2.3\\share');
    expect(smbUnc('smb://nas/My%20Docs/sub/dir/')).toBe('\\\\nas\\My Docs');
    expect(smbUnc('smb://nas/')).toBeNull();
    expect(smbUnc('https://nas/share')).toBeNull();
    expect(smbUnc('nonsense')).toBeNull();
  });
});

describe('SMB（OS がつないだ共有を開く）', () => {
  it('置き場所の id と接続先を Rust へ渡し、このデバイスのパスを受け取る', async () => {
    const calls: [string, unknown][] = [];
    const call: Call = async <T>(cmd: string, args?: Record<string, unknown> | Uint8Array) => {
      calls.push([cmd, args]);
      return '\\\\nas\\public\\docs' as T;
    };
    expect(await createSmb(call).resolve('p1', 'smb://nas/public/docs/')).toBe('\\\\nas\\public\\docs');
    expect(calls).toEqual([['smb_resolve', { place: 'p1', base: 'smb://nas/public/docs/' }]]);
  });

  it('Rust の失敗は FsError（code つき）になる', async () => {
    const call: Call = async () => {
      throw { code: 'unsupported', message: 'gio が見つかりません' };
    };
    await expect(createSmb(call).resolve('p1', 'smb://nas/public/')).rejects.toMatchObject({ name: 'FsError', code: 'unsupported' });
  });
});
