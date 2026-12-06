import { runner, tauriCall, type Call } from './call';

// SMB（smb://ホスト/共有名/）の置き場所のうち、パソコンで OS がつないだ共有を開くもの（`isSmb`）。Android と共有名の無いものは、アプリの中で話す（`createDavFs`）。
// Rust が、共有を OS のパス（Windows は \\ホスト\共有名\…、Linux は GVFS のマウント先など）にして返す（まだなら、つなぐ・マウントする）。
// 画面は、そのパスを「このデバイスのフォルダ」として開く。

export type Smb = {
  /** 置き場所の接続先を、このデバイスのパスにする。つなげなければ、理由つきで失敗（auth・offline・unsupported など） */
  resolve(place: string, base: string): Promise<string>;
};

export function createSmb(call: Call = tauriCall): Smb {
  const run = runner(call);
  return { resolve: (place, base) => run<string>('smb_resolve', { place, base }) };
}

/** `smb://host/share/…` の、共有の Windows 上のパス（`\\host\share`）。共有名が無い・URL でないときは null（PC の一覧に出すために、つながなくても作れる形） */
export function smbUnc(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'smb:' || u.hostname === '') return null;
  const share = u.pathname.split('/').filter(Boolean)[0];
  if (share === undefined) return null;
  try {
    return `\\\\${decodeURIComponent(u.hostname)}\\${decodeURIComponent(share)}`;
  } catch {
    return null;
  }
}
