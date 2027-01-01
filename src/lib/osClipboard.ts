import type { ClipboardPeek, ExplorerHost } from '@3pino/explorer-kit';
import { tauriCall, type Call } from './fs/call';

export type FileClipboard = NonNullable<ExplorerHost['clipboard']['files']>;

/** Rust の clipboard/ がある OS */
export function canWriteFiles(os: string): boolean {
  return os === 'windows' || os === 'linux';
}

/** 中身は読まない。Windows・Linux 以外と、失敗は「不明」 */
export async function peekClipboard(os: string, call: Call = tauriCall): Promise<ClipboardPeek> {
  if (!canWriteFiles(os)) return 'unknown';
  try {
    const p = await call<{ text: boolean; image: boolean }>('clipboard_peek');
    return { text: p.text, image: p.image };
  } catch {
    return 'unknown';
  }
}

/**
 * Windows のいちばん上（ドライブの一覧）は OS のパスが無いので、書かない。
 * 失敗は黙って「書けなかった」にする（アプリの中のバッファで貼れる）
 */
export function fileClipboard(osPath: (path: string) => string, call: Call = tauriCall): FileClipboard {
  return {
    async write(paths, op, token) {
      const abs = paths.map(osPath);
      if (abs.length === 0 || abs.some((p) => p === '')) return false;
      try {
        await call('clipboard_set_files', { paths: abs, op, token });
        return true;
      } catch {
        return false;
      }
    },
    async token() {
      try {
        return (await call<string | null>('clipboard_token')) ?? null;
      } catch {
        return null;
      }
    },
  };
}
