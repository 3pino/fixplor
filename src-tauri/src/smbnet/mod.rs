//! SMB を、アプリの中で話す置き場所（`smbnet_*` コマンド）。Android と、共有名の無い接続先（`smb://ホスト/`）で使う。
//! 共有名のある接続先は、パソコンでは OS がつないだ共有を開く（`crate::smb`）。
//!
//! 画面からは、SFTP と同じ形（`sftp_*` と同じ引数・答え）で使う。接続先は `smb://host/（share/フォルダ/）`。
//!  - 画面のパスは、接続先の下の相対パス。接続先に共有名があれば、その中。無ければ、いちばん上が共有の一覧で、その下が共有の中。
//!  - 接続は、置き場所ごとにつないだまま使い回す（`pool::Pool`）。共有へは、初めて使うときにつなぐ。
//!  - 資格情報（ユーザー名・パスワード）は、置き場所に 1 組。同じホストのどの共有にも使う。無ければゲスト。
//!  - 書き込み（`dav_put_chunk`・`dav_put_finish`・`dav_cancel`）は、WebDAV と同じコマンドを使う（job の名前で見つける）。

pub mod commands;
pub mod ops;
pub mod pool;
pub mod srvsvc;

pub use pool::Pool;

#[cfg(test)]
mod tests;
