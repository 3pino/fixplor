//! ローカルのファイルシステムの操作（一覧・作成・移動・コピー・ゴミ箱・大きさ・場所）。
//! Tauri には依らない（`lib.rs` のコマンドが呼ぶ）。決まりは `ops.rs` の先頭。

pub mod archive;
mod deps;
pub mod dirindex;
mod entry;
mod error;
pub mod grep;
mod lnk;
mod ops;
pub mod pe_icon;
mod places;
mod search;
mod launch;
mod openwith;
mod shortcut;
pub mod trash;

pub use deps::{which, Found};
pub use entry::{abs, entry_of, list, Entry, Kind};
pub use error::{FsError, FsResult};
pub use lnk::link_dir;
pub use ops::{copy, mkdir, os_trash_restore, remove, rename, size, size_within, trash, trash_many, write_file, Size};
pub use places::{places, start_dir, Place};
pub use search::{search, Limits, Outcome, Partial};
pub use launch::launch_dir;
pub use openwith::{open_with, open_with_apps, OpenApp};
pub use shortcut::create_shortcut;

#[cfg(test)]
mod tests;
