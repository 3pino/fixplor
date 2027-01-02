import { invoke } from '@tauri-apps/api/core';
import { FsError, type FsErrorCode } from './types';


const CODES: ReadonlySet<string> = new Set<FsErrorCode>([
  'invalid', 'not_found', 'parent_missing', 'exists', 'same_path', 'into_self',
  'denied', 'not_dir', 'is_dir', 'not_empty', 'unsupported', 'partial', 'no_trash', 'io',
  'offline', 'tls', 'cert_changed', 'cert_expired', 'auth', 'precondition', 'locked', 'too_large', 'no_space', 'server', 'aborted', 'keychain', 'bad_name',
  'place_changed', 'place_removed',
]);

/** { code, message } の形でないものは io にする */
export function toFsError(e: unknown): FsError {
  if (e instanceof FsError) return e;
  if (typeof e === 'object' && e !== null) {
    const { code, message } = e as { code?: unknown; message?: unknown };
    if (typeof code === 'string' && CODES.has(code)) return new FsError(code as FsErrorCode, typeof message === 'string' ? message : code);
  }
  return new FsError('io', e instanceof Error ? e.message : String(e));
}

/**
 * Runs a Rust command that `cancel` can stop. The command registers its job only when it starts,
 * so a cancel that finds nothing to stop is repeated for a short while.
 */
export async function runCancellable<T>(signal: AbortSignal | undefined, cancel: () => Promise<boolean>, work: () => Promise<T>): Promise<T> {
  if (!signal) return work();
  if (signal.aborted) throw new FsError('aborted', '中止しました');
  let settled = false;
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    if (settled) return;
    void cancel().then(
      (found) => {
        if (!found && !settled && ++tries < 10) timer = setTimeout(stop, 25);
      },
      () => {},
    );
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await work();
  } finally {
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

/** Rust のコマンドを呼ぶ口（試験で差し替える）。body を渡すと、生のバイト列として送る（パスなどは headers） */
export type Call = <T>(cmd: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>) => Promise<T>;

export const tauriCall: Call = (cmd, args, headers) => invoke(cmd, args, headers ? { headers } : undefined);

export function runner(call: Call): Call {
  return async <T>(cmd: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>): Promise<T> => {
    try {
      return await call<T>(cmd, args, headers);
    } catch (e) {
      throw toFsError(e);
    }
  };
}
