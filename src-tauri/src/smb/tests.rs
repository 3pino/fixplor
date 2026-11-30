//! SMB の、OS に依らない部分の試験（接続先の読み取り・UNC パス）。共有へつなぐところは、実機で確かめる。

use super::{parse, unc, Share};

fn share(host: &str, name: &str, sub: &[&str]) -> Share {
    Share { host: host.into(), share: name.into(), sub: sub.iter().map(|s| s.to_string()).collect() }
}

#[test]
fn 接続先は_ホスト_共有名_共有の中のフォルダに分ける() {
    assert_eq!(parse("smb://nas/public").unwrap(), share("nas", "public", &[]));
    assert_eq!(parse("smb://nas.local/public/docs/2024/").unwrap(), share("nas.local", "public", &["docs", "2024"]));
    assert_eq!(parse("smb://192.168.0.5/share/a%20b").unwrap(), share("192.168.0.5", "share", &["a b"]));
}

#[test]
fn 共有名が無い_別の種類_段が危ないものは断る() {
    for bad in ["smb://nas", "smb://nas/", "https://nas/share/", "smb://nas/a%2Fb/c", "smb://u@nas/share/"] {
        assert_eq!(parse(bad).unwrap_err().code, "invalid", "{bad}");
    }
}

#[test]
fn windows_の_unc_パス() {
    assert_eq!(unc(&share("nas", "public", &[])), r"\\nas\public");
    assert_eq!(unc(&share("nas", "public", &["docs", "a b"])), r"\\nas\public\docs\a b");
}

#[cfg(target_os = "linux")]
mod linux {
    use super::super::linux::{answer_for, failure_code, find_cifs, gvfs_matches};
    use super::share;
    use std::path::PathBuf;

    #[test]
    fn マウント済みの_cifs_を_ホストと共有名で探す() {
        let mounts = "proc /proc proc rw 0 0\n//NAS/Public /mnt/nas\\040share cifs rw,vers=3.0 0 0\n//other/x /mnt/x cifs rw 0 0\n";
        assert_eq!(find_cifs(mounts, &share("nas", "public", &[])), Some(PathBuf::from("/mnt/nas share")));
        assert_eq!(find_cifs(mounts, &share("nas", "private", &[])), None);
        // cifs 以外は見ない
        assert_eq!(find_cifs("//nas/public /mnt/p nfs rw 0 0\n", &share("nas", "public", &[])), None);
    }

    #[test]
    fn gvfs_のフォルダ名を_ホストと共有名で見分ける() {
        let s = share("nas.local", "public", &[]);
        assert!(gvfs_matches("smb-share:server=nas.local,share=public", &s));
        assert!(gvfs_matches("smb-share:server=NAS.LOCAL,share=Public,user=taro", &s));
        assert!(!gvfs_matches("smb-share:server=nas.local,share=other", &s));
        assert!(!gvfs_matches("sftp:host=nas.local", &s));
    }

    #[test]
    fn gio_が尋ねたことに_答える() {
        let auth = ("taro".to_string(), "secret".to_string());
        assert_eq!(answer_for("User [taro]: ", Some(&auth)), Some("taro\n".into()));
        assert_eq!(answer_for("Password required\nDomain [WORKGROUP]: ", Some(&auth)), Some("\n".into()));
        assert_eq!(answer_for("Password: ", Some(&auth)), Some("secret\n".into()));
        // 尋ねている途中でなければ、答えない
        assert_eq!(answer_for("Mounting...\n", Some(&auth)), None);
        assert_eq!(answer_for("", Some(&auth)), None);
        // 資格情報が無ければ、空で答える（待ち続けない）
        assert_eq!(answer_for("Password: ", None), Some("\n".into()));
    }

    #[test]
    fn 失敗の文面から_認証と接続を見分ける() {
        assert_eq!(failure_code("Failed to mount Windows share: Permission denied"), "auth");
        assert_eq!(failure_code("Failed to mount: Unable to connect to host"), "offline");
        assert_eq!(failure_code("something else"), "io");
    }
}
