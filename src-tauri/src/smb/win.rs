//! Windows で、SMB の共有を、UNC パスにする。資格情報があれば、先にその共有へつなぐ（このセッションだけ。ドライブ文字は割り当てない）。

use super::{unc, Share};
use crate::fs::{FsError, FsResult};
use std::os::windows::ffi::OsStrExt;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::NetworkManagement::WNet::{WNetAddConnection2W, CONNECT_TEMPORARY, NETRESOURCEW, RESOURCETYPE_DISK};

fn wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

/// `WNetAddConnection2` の結果を、`FsError` にする。つながっている・別の資格情報でつながっている（Windows は、1 つの共有に、1 組の資格情報だけ）は、失敗にしない
fn connect_result(code: u32) -> FsResult<()> {
    match code {
        0 | 85 | 1219 => Ok(()),
        86 | 1326 => Err(FsError::new("auth", "共有にログインできませんでした（ユーザー名・パスワードを確かめてください）")),
        5 => Err(FsError::new("denied", "共有へのアクセスが拒否されました")),
        53 | 67 | 1203 | 1222 => Err(FsError::new("offline", "共有が見つかりません（ホスト名・共有名を確かめてください）")),
        n => Err(FsError::new("io", format!("共有へつなげませんでした（Windows のエラー {n}）"))),
    }
}

fn connect(remote: &str, user: &str, pass: &str) -> FsResult<()> {
    let mut remote_w = wide(remote);
    let user_w = wide(user);
    let pass_w = wide(pass);
    let resource = NETRESOURCEW { dwType: RESOURCETYPE_DISK, lpRemoteName: PWSTR(remote_w.as_mut_ptr()), ..Default::default() };
    // SAFETY: 各文字列は、この呼び出しのあいだ生きている、終わりが 0 の UTF-16。
    let code = unsafe { WNetAddConnection2W(&resource, PCWSTR(pass_w.as_ptr()), PCWSTR(user_w.as_ptr()), CONNECT_TEMPORARY) };
    connect_result(code.0)
}

/// 共有を、UNC パスにして返す
pub fn resolve(share: &Share, auth: Option<(String, String)>) -> FsResult<String> {
    if let Some((user, pass)) = &auth {
        connect(&format!(r"\\{}\{}", share.host, share.share), user, pass)?;
    }
    let path = unc(share);
    // 入れるか確かめる（入れなければ、その理由を出す）
    std::fs::read_dir(&path).map_err(|e| FsError::io(&e, std::path::Path::new(&path)))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_のエラーは_画面が分岐に使う名前になる() {
        assert!(connect_result(0).is_ok());
        assert!(connect_result(1219).is_ok());
        assert_eq!(connect_result(1326).unwrap_err().code, "auth");
        assert_eq!(connect_result(53).unwrap_err().code, "offline");
        assert_eq!(connect_result(5).unwrap_err().code, "denied");
        assert_eq!(connect_result(12345).unwrap_err().code, "io");
    }
}
