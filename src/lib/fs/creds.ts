import { runner, tauriCall, type Call } from './call';

// ネットワークの置き場所の資格情報（ユーザー名・パスワード・秘密鍵）。保管は Rust が fixplor 独自のファイル（設定フォルダの dav-creds.json。暗号化しない）へ行う。
// 普段の `info` は、ユーザー名と「保存済みか」だけを返す（パスワードは返らない）。設定の「ネットワークの場所」だけが `all` で全部を受け取る。

export type CredInfo = { user: string; base: string; /** 秘密鍵を保管している（SFTP） */ has_key?: boolean };

/** 保管している資格情報の全部 */
export type CredSecret = { place: string; base: string; user: string; password: string; key: string | null };

/** 以前のキーチェーンからの引っ越しの結果。failed があれば、移せなかった理由（次の起動でもう一度試す） */
export type Migrated = { moved: number; failed: string | null };

export type Creds = {
  /** 保管している資格情報の様子。無ければ null（保管先が使えなければ、失敗） */
  info(place: string): Promise<CredInfo | null>;
  /**
   * 保管する。password が null なら、保管済みのパスワードを使い続ける（接続先を変えるときは Rust が断る）。
   * key は SFTP の秘密鍵（文章そのまま）。省く・null なら保管済みの鍵を使い続け、空の文字なら鍵を外す。鍵があるときの password は、鍵のパスフレーズ（空でもよい）
   */
  set(place: string, base: string, user: string, password: string | null, key?: string | null): Promise<void>;
  clear(place: string): Promise<void>;
  /** これらの置き場所の資格情報を、パスワード・鍵も含めて全部受け取る（あるものだけ。設定の「ネットワークの場所」用） */
  all(places: string[]): Promise<CredSecret[]>;
  /** 以前の OS のキーチェーンに残っている資格情報を、新しい保管先へ移す（起動時に呼ぶ。済んでいれば何もしない） */
  migrate(places: string[]): Promise<Migrated>;
};

export function createCreds(call: Call = tauriCall): Creds {
  const run = runner(call);
  return {
    info: (place) => run<CredInfo | null>('dav_cred_info', { place }),
    set: (place, base, user, password, key = null) => run<void>('dav_cred_set', { place, base, user, password, key }),
    clear: (place) => run<void>('dav_cred_clear', { place }),
    all: (places) => run<CredSecret[]>('dav_cred_all', { places }),
    migrate: (places) => run<Migrated>('dav_cred_migrate', { places }),
  };
}
