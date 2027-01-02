// Rust（src-tauri/src/fs）とやりとりする値。パスは OS の絶対パス。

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
  /** シンボリックリンクの先が無い */
  broken?: boolean;
  /** Windows のショートカット（.lnk）のリンク先の種類 */
  linkKind?: FsKind;
  /** A Windows cloud file whose content is not on this device: reading it downloads it (only when true) */
  onlineOnly?: boolean;
};

/** path は接続先からの相対（区切り `/`） */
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
  /** volume の表示名。他の kind では空 */
  name: string;
};

/** 接続を止めた、証明書（SFTP はホスト鍵）の失敗 */
export type CertIssue = 'tls' | 'cert_changed' | 'cert_expired';

/** Rust の FsError.code と同じ */
export type FsErrorCode =
  | 'place_changed'
  | 'place_removed'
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
