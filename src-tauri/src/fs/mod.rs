//! ローカルのファイルシステムの操作（一覧・作成・移動・コピー・ゴミ箱・大きさ・場所）。
//! Tauri には依らない。仕様は `ops.rs` の先頭。

mod apk_icon;
mod appimage_icon;
pub mod app_icon;
#[cfg(windows)]
mod app_icon_win;
pub mod archive;
mod deps;
pub mod dirindex;
mod entry;
mod error;
mod fzf;
pub mod grep;
pub mod jump;
mod lnk;
pub mod name;
pub mod ntfs_service;
mod ops;
mod os_trash;
#[cfg(windows)]
mod streams;
pub(crate) use ops::{move_streams, publish, put_zone};
mod pe_icon;
mod places;
mod props;
mod recycle;
mod search;
mod launch;
mod openwith;
#[cfg(windows)]
mod openwith_win;
mod shortcut;
pub mod trash;
pub mod wsl_index;

pub use deps::{which, Found};
pub use entry::{abs, entry_of, list, Entry, Kind};
pub use error::{FsError, FsResult};
pub use lnk::link_dir;
pub(crate) use places::unescape_mount;
pub(crate) use props::{is_network_fs, is_remote};
pub use props::{props, sha256, Props};
pub use recycle::drives_without_trash;
#[cfg(test)]
pub use ops::{copy, rename};
pub use ops::{commit_new, copy_many, copy_until, mkdir, move_many, remove, remove_empty, remove_many, rename_until, size, size_live, size_within, trash, trash_many, write_file, write_new_file, write_temp_for, BatchEntryResult, BatchPathResult, BatchUnitResult, Size};
pub use os_trash::{list as os_trash_list, purge as os_trash_purge, restore as os_trash_restore, restore_many as os_trash_restore_many, OsTrashItem};
pub use places::{places, start_dir, Place};
pub use search::{search, Limits, Outcome, Partial};
pub use launch::launch_dir;
#[cfg(target_os = "linux")]
pub use launch::textual_args;
pub use openwith::{open_with, open_with_apps, open_with_or_fallback, OpenApp};
pub use shortcut::create_shortcut;

#[cfg(test)]
mod tests;
#[cfg(all(test, any(windows, target_os = "linux")))]
mod tests_os_trash;
#[cfg(all(test, target_os = "linux"))]
mod tests_names;
