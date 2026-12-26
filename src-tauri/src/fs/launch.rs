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

/// 起動の引数に UTF-8 でないパスがあれば、同じパスを指す `file://` の URL に直した並びを返す（無ければ None）。動いている
/// Fixplor へは引数が文字として渡る（1 つだけ起動するプラグインが置き換える）ので、そのままだと同じ読みの別のフォルダが開く
#[cfg(target_os = "linux")]
pub fn textual_args(args: &[OsString]) -> Option<Vec<OsString>> {
    use std::os::unix::ffi::OsStrExt;
    let is_path = |a: &[u8]| a.starts_with(b"/") || a.starts_with(b"file://");
    if !args.iter().any(|a| a.to_str().is_none() && is_path(a.as_bytes())) {
        return None;
    }
    let text = |a: &OsString| -> OsString {
        if a.to_str().is_some() {
            return a.clone();
        }
        let bytes = a.as_bytes();
        if !is_path(bytes) {
            return a.to_string_lossy().into_owned().into();
        }
        // A URL keeps its own punctuation and `%xx`; only the bytes that are not ASCII are encoded
        let url = bytes.starts_with(b"file://");
        let mut out = String::from(if url { "" } else { "file://" });
        for &b in bytes {
            if (url && b.is_ascii()) || b.is_ascii_alphanumeric() || b"/-._~".contains(&b) {
                out.push(char::from(b));
            } else {
                out.push_str(&format!("%{b:02X}"));
            }
        }
        out.into()
    };
    Some(args.iter().map(text).collect())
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

    #[cfg(target_os = "linux")]
    #[test]
    fn utf8_でないパスは_url_にして_同じバイトに戻る() {
        use std::os::unix::ffi::{OsStrExt, OsStringExt};
        assert_eq!(textual_args(&["--flag".into(), "/tmp/写真 100%".into()]), None);
        let args: Vec<OsString> = [&b"--flag"[..], b"/tmp/a %\x83e#?", b"file:///tmp/%83e/\x83f", b"/tmp/ok dir"].iter().map(|a| OsString::from_vec(a.to_vec())).collect();
        let text = textual_args(&args).unwrap();
        assert!(text.iter().all(|a| a.to_str().is_some()), "{text:?}");
        for (before, after) in args.iter().zip(&text) {
            assert_eq!(path_of(after).as_bytes(), path_of(before).as_bytes(), "{before:?} -> {after:?}");
        }
        // Nothing is left to change, so the restart does not repeat
        assert_eq!(textual_args(&text), None);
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
