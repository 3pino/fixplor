//! SMB（Windows の共有・Samba）の置き場所のうち、パソコンで共有名のあるもの。**OS がつないだ共有を開く**（Android と共有名の無いものは、`crate::smbnet` がアプリの中で話す）。
//! 置き場所の接続先は `smb://host/share/sub/`。`smb_resolve` が、これを、このデバイスのパスに直して返す（画面は、そのパスを、このデバイスのフォルダとして開く）。
//!  - Windows: `\\host\share\sub`（UNC）。資格情報が保管してあれば、先に `WNetAddConnection2` でその共有へつなぐ（このセッションだけ）。
//!  - Linux: GVFS（`$XDG_RUNTIME_DIR/gvfs/smb-share:server=host,share=share`）か、`mount.cifs` でマウント済みのフォルダ。
//!    まだなら `gio mount smb://host/share` でマウントする（資格情報が無ければ、匿名で）。`gio`（GLib・gvfs）が要る。
//!  - Android: 使わない（`crate::smbnet`）。
//!
//! 開いたあとの操作（一覧・コピー・削除・ごみ箱など）は、このデバイスのフォルダと同じ。ネットワークの置き場所ではなく、このデバイスのパスとして扱う。

use crate::fs::{FsError, FsResult};
use crate::webdav::commands::Conns;
use crate::webdav::url::parse_any;
use percent_encoding::percent_decode_str;
use tauri::State;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(windows)]
mod win;

#[cfg(test)]
mod tests;

/// `smb://host/share/sub/dir/` を分けたもの
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Share {
    pub host: String,
    pub share: String,
    /// 共有の中のフォルダ（段ごと）
    pub sub: Vec<String>,
}

/// 接続先の URL を分ける。共有名が無い・`..` を含むものは断る
pub fn parse(base: &str) -> FsResult<Share> {
    let url = parse_any(base)?;
    if url.scheme() != "smb" {
        return Err(FsError::new("invalid", "smb:// の接続先ではありません"));
    }
    let host = url.host_str().filter(|h| !h.is_empty()).ok_or_else(|| FsError::new("invalid", "URL にホスト名がありません"))?.trim_start_matches('[').trim_end_matches(']').to_string();
    let segs: Vec<String> = url.path_segments().into_iter().flatten().filter(|s| !s.is_empty()).map(|s| percent_decode_str(s).decode_utf8_lossy().into_owned()).collect();
    if segs.iter().any(|s| s == ".." || s == "." || s.contains(['/', '\\', '\0'])) {
        return Err(FsError::new("invalid", "パスが正しくありません"));
    }
    let mut it = segs.into_iter();
    let share = it.next().ok_or_else(|| FsError::new("invalid", "共有名がありません（smb://ホスト/共有名/ の形で入力してください）"))?;
    Ok(Share { host, share, sub: it.collect() })
}

/// Windows の UNC パス（`\\host\share\sub`）
#[cfg_attr(not(windows), allow(dead_code))]
pub fn unc(s: &Share) -> String {
    let mut p = format!(r"\\{}\{}", s.host, s.share);
    for seg in &s.sub {
        p.push('\\');
        p.push_str(seg);
    }
    p
}

#[cfg(windows)]
use win::resolve;

#[cfg(target_os = "linux")]
use linux::resolve;

#[cfg(not(any(windows, target_os = "linux")))]
fn resolve(_share: &Share, _auth: Option<(String, String)>) -> FsResult<String> {
    Err(FsError::new("unsupported", "SMB は、OS がつないだ共有を開く方式です。このデバイスでは使えません"))
}

/// 置き場所（`smb://…`）を、このデバイスのパスにして返す。必要なら、共有をつなぐ（マウントする）
#[tauri::command]
pub async fn smb_resolve(conns: State<'_, Conns>, place: String, base: String) -> FsResult<String> {
    let share = parse(&base)?;
    let url = parse_any(&base)?;
    let creds = conns.creds.clone();
    // キーチェーンへの問い合わせも、共有へつなぐのも、待つことがあるので、別のスレッドで行う
    tokio::task::spawn_blocking(move || {
        let auth = creds.for_base(&place, &url)?;
        resolve(&share, auth)
    })
    .await
    .map_err(|e| FsError::new("io", e.to_string()))?
}
