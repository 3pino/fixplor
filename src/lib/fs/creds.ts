import { runner, tauriCall, type Call } from './call';

// ネットワークの置き場所の資格情報。`info` はパスワードを返さない。パスワード・秘密鍵まで受け取るのは `all` だけ。

export type CredInfo = { user: string; base: string; /** 秘密鍵を保管している（SFTP） */ has_key?: boolean };

export type CredSecret = { place: string; base: string; user: string; password: string; key: string | null };

export type Creds = {
  /** 保管している資格情報の様子。無ければ null（保管先が使えなければ、失敗） */
  info(place: string): Promise<CredInfo | null>;
  /**
   * 保管する。password が null なら、保管済みのパスワードを使い続ける（接続先を変えるときは Rust が断る）。
   * key は SFTP の秘密鍵（文章そのまま）。省く・null なら保管済みの鍵を使い続け、空の文字なら鍵を外す。鍵があるときの password は、鍵のパスフレーズ（空でもよい）
   */
  set(place: string, base: string, user: string, password: string | null, key?: string | null): Promise<void>;
  clear(place: string): Promise<void>;
  /** 保管してあるものだけを返す */
  all(places: string[]): Promise<CredSecret[]>;
};

/** Whether saving `next` (the dialog's values) over what is stored leaves the account as it is */
export function sameAccount(stored: CredSecret | null, next: { user: string; password: string | null; key: string | null } | null): boolean {
  if (stored === null || next === null) return stored === null && next === null;
  // null keeps the stored password or key; the dialog trims a key and adds a line break
  return next.user === stored.user && (next.password === null || next.password === stored.password) && (next.key === null || next.key.trim() === (stored.key ?? '').trim());
}

export function createCreds(call: Call = tauriCall): Creds {
  const run = runner(call);
  return {
    info: (place) => run<CredInfo | null>('dav_cred_info', { place }),
    set: (place, base, user, password, key = null) => run<void>('dav_cred_set', { place, base, user, password, key }),
    clear: (place) => run<void>('dav_cred_clear', { place }),
    all: (places) => run<CredSecret[]>('dav_cred_all', { places }),
  };
}
