//! 起動のときに渡されたフォルダ（ファイルマネージャーとして「開く」で起動されたとき）。
//! 引数は、パスか `file://` の URL（`%20` などの印は元の文字に戻す）。最初の、存在するフォルダだけを使う。

use std::ffi::{OsStr, OsString};
use std::path::PathBuf;

/// `file://` の URL を、パスにする（`file:///home/a%20b` → `/home/a b`。Windows の `file:///C:/x` → `C:/x`）。URL でなければそのまま
fn path_of(arg: impl AsRef<OsStr>) -> OsString {
    let arg = arg.as_ref();
    let Some(rest) = arg.as_encoded_bytes().strip_prefix(b"file://") else { return arg.to_owned() };
    // ホスト名の部分は読まない（`file:///` の 3 つめの `/` までを捨てる）
    let src = rest.strip_prefix(b"localhost").unwrap_or(rest);
    let mut bytes = Vec::with_capacity(src.len());
    let mut i = 0;
    while i < src.len() {
        let decoded = if src[i] == b'%' { src.get(i + 1..i + 3).and_then(|hex| u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()) } else { None };
        if let Some(b) = decoded {
            bytes.push(b);
            i += 3;
            continue;
        }
        bytes.push(src[i]);
        i += 1;
    }
    // Windows のドライブ（`/C:/x`）は、先頭の `/` を落とす
    if matches!(bytes.as_slice(), [b'/', d, b':', ..] if d.is_ascii_alphabetic()) {
        bytes.remove(0);
    }
    // Linux は、名前のバイトをそのままパスにする
    #[cfg(unix)]
    return std::os::unix::ffi::OsStringExt::from_vec(bytes);
    #[cfg(not(unix))]
    return String::from_utf8(bytes).map_or_else(|_| arg.to_owned(), OsString::from);
}

/// 引数（プログラム名は含まない）から、起動時に開くフォルダを選ぶ
pub fn launch_dir(args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> Option<PathBuf> {
    args.into_iter()
        .filter(|a| !a.as_ref().as_encoded_bytes().starts_with(b"-"))
        .map(|a| PathBuf::from(path_of(a)))
        .find(|p| p.is_absolute() && p.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_は_パスに戻す() {
        for (arg, path) in [("file:///home/a%20b", "/home/a b"), ("file://localhost/home/x", "/home/x"), ("file:///C:/Users/me", "C:/Users/me"), ("/home/x", "/home/x"), ("file:///100%", "/100%")] {
            assert_eq!(path_of(arg), OsString::from(path));
        }
        #[cfg(unix)]
        assert_eq!(path_of("file:///tmp/%83e").as_encoded_bytes(), b"/tmp/\x83e");
    }

    #[test]
    fn 最初の_存在するフォルダだけを使う() {
        let t = tempfile::tempdir().unwrap();
        let file = t.path().join("f.txt");
        std::fs::write(&file, "x").unwrap();
        let dir = t.path().to_string_lossy().into_owned();
        let args = vec!["--flag".to_string(), file.to_string_lossy().into_owned(), "relative".to_string(), "/no/such/dir".to_string(), dir.clone()];
        assert_eq!(launch_dir(args), Some(PathBuf::from(dir)));
        assert_eq!(launch_dir(Vec::<OsString>::new()), None);
    }
}
