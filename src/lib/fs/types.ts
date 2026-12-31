// このデバイスのファイルシステム（Rust の src-tauri/src/fs）とやりとりする値。パスは OS の絶対パス。
// 画面（共有の部品 @3pino/explorer-kit）が見る形へは local.ts が直す。

export type FsKind = 'file' | 'dir';

export type FsEntry = {
  name: string;
  path: string;
  kind: FsKind;
  /** バイト数。フォルダは null */
  size: number | null;
  /** 更新時刻（UNIX 時刻のミリ秒）。分からなければ null */
  modified: number | null;
  /** 作成時刻（UNIX 時刻のミリ秒）。OS・ファイルシステムが持たなければ null */
  created?: number | null;
  hidden: boolean;
  readonly: boolean;
  symlink: boolean;
  /** シンボリックリンクの先が無い（切れているときだけ） */
  broken?: boolean;
  /** Windows のショートカット（.lnk）の、リンク先の種類（ショートカットだけ） */
  linkKind?: FsKind;
  /** A Windows cloud file whose content is not on this device: reading it downloads it (only when true) */
  onlineOnly?: boolean;
};

/** ネットワークの置き場所の一覧の 1 行（Rust の DavEntry）。path は、接続先からの相対（区切り `/`） */
export type DavEntry = {
  name: string;
  path: string;
  kind: FsKind;
  size: number | null;
  modified: number | null;
  hidden: boolean;
  mime: string | null;
  /** サーバーが返した ETag（上書きのとき、読んだ時点のものだけを上書きするのに使う） */
  etag: string | null;
};

export type FsSize = { size: number; files: number; dirs: number; partial: boolean };

export type FsPlace = {
  kind: 'home' | 'desktop' | 'documents' | 'downloads' | 'pictures' | 'music' | 'videos' | 'root' | 'volume';
  path: string;
  /** volume の表示名。他は空（画面が kind から名前を決める） */
  name: string;
};

/** 失敗の種類（画面の分岐に使う。Rust の FsError.code と同じ） */
/** 接続を止めた、証明書（SFTP はホスト鍵）の失敗 */
export type CertIssue = 'tls' | 'cert_changed' | 'cert_expired';

export type FsErrorCode =
  | 'invalid'
  | 'not_found'
  | 'parent_missing'
  | 'exists'
  | 'same_path'
  | 'into_self'
  | 'denied'
  | 'not_dir'
  | 'is_dir'
  | 'not_empty'
  | 'unsupported'
  | 'partial'
  | 'no_trash'
  | 'io'
  | 'offline'
  | 'tls'
  | 'cert_changed'
  | 'cert_expired'
  | 'auth'
  | 'precondition'
  | 'locked'
  | 'too_large'
  | 'no_space'
  | 'server'
  | 'aborted'
  | 'keychain'
  /** 名前のせいで断った（UTF-8 でない名前を扱えない所など）。理由は message にある */
  | 'bad_name';

export class FsError extends Error {
  constructor(
    readonly code: FsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FsError';
  }
}
