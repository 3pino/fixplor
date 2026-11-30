//! FTP・FTPS（明示的な TLS）の置き場所。
//!
//! 画面からは、WebDAV・SFTP と同じ形（`dav_*` と同じ引数・答え）で使う（コマンドは `ftp_*`）。接続先は `ftp://host:21/pub/`・`ftps://host:21/`（パスは、サーバーの絶対パス）。
//!  - 接続は、置き場所ごとに同時に 3 本まで。使い終えたものは置いておいて、次に使う（`pool`）。
//!  - FTPS の証明書は、通常の確かめ（OS の証明書の保管庫）か、固定した指紋（`webdav::pin::Pins`）で確かめる（`tls`）。
//!    通らなければ `tls`（確認が要る）、固定と違えば `cert_changed`（画面は、確認のダイアログを出す）。
//!  - 資格情報（ユーザー名・パスワード）は OS のキーチェーン（`webdav::secret::Creds`）。無ければ、匿名（anonymous）で入る。
//!  - 平文の `ftp://` は、パスワードも平文で流れる（画面で警告する）。暗黙の FTPS（990 番）には対応しない。
//!  - 書き込み（`dav_put_chunk`・`dav_put_finish`・`dav_cancel`）は、WebDAV と同じコマンドを使う（job の名前で見つける）。

pub mod commands;
pub mod ops;
pub mod pool;
mod tls;

pub use pool::{probe, Pool};

#[cfg(test)]
mod tests;
