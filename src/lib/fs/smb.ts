import { runner, tauriCall, type Call } from './call';

// SMB（smb://ホスト/共有名/）の置き場所。fixplor は SMB を自分では話さず、OS がつないだ共有を開く。
// Rust が、共有を OS のパス（Windows は \\ホスト\共有名\…、Linux は GVFS のマウント先など）にして返す（まだなら、つなぐ・マウントする）。
// 画面は、そのパスを「この端末のフォルダ」として開く。

export type Smb = {
  /** 置き場所の接続先を、この端末のパスにする。つなげなければ、理由つきで失敗（auth・offline・unsupported など） */
  resolve(place: string, base: string): Promise<string>;
};

export function createSmb(call: Call = tauriCall): Smb {
  const run = runner(call);
  return { resolve: (place, base) => run<string>('smb_resolve', { place, base }) };
}
