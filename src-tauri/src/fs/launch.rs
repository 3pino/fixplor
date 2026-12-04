//! 起動のときに渡されたフォルダ（ファイルマネージャーとして「開く」で起動されたとき）。
//! 引数は、パスか `file://` の URL（`%20` などの印は元の文字に戻す）。最初の、存在するフォルダだけを使う。

use std::path::PathBuf;

/// `file://` の URL を、パスにする（`file:///home/a%20b` → `/home/a b`。Windows の `file:///C:/x` → `C:/x`）。URL でなければそのまま
fn path_of(arg: &str) -> String {
    let Some(rest) = arg.strip_prefix("file://") else { return arg.to_string() };
    // ホスト名の部分は読まない（`file:///` の 3 つめの `/` までを捨てる）
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    let mut bytes = Vec::with_capacity(rest.len());
    let src = rest.as_bytes();
    let mut i = 0;
    while i < src.len() {
        let decoded = if src[i] == b'%' { rest.get(i + 1..i + 3).and_then(|hex| u8::from_str_radix(hex, 16).ok()) } else { None };
        if let Some(b) = decoded {
            bytes.push(b);
            i += 3;
            continue;
        }
        bytes.push(src[i]);
        i += 1;
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    // Windows のドライブ（`/C:/x`）は、先頭の `/` を落とす
    match text.as_bytes() {
        [b'/', d, b':', ..] if d.is_ascii_alphabetic() => text[1..].to_string(),
        _ => text,
    }
}

/// 引数（プログラム名は含まない）から、起動時に開くフォルダを選ぶ
pub fn launch_dir(args: impl IntoIterator<Item = String>) -> Option<PathBuf> {
    args.into_iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| PathBuf::from(path_of(&a)))
        .find(|p| p.is_absolute() && p.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_は_パスに戻す() {
        assert_eq!(path_of("file:///home/a%20b"), "/home/a b");
        assert_eq!(path_of("file://localhost/home/x"), "/home/x");
        assert_eq!(path_of("file:///C:/Users/me"), "C:/Users/me");
        assert_eq!(path_of("/home/x"), "/home/x");
        assert_eq!(path_of("file:///100%"), "/100%");
    }

    #[test]
    fn 最初の_存在するフォルダだけを使う() {
        let t = tempfile::tempdir().unwrap();
        let file = t.path().join("f.txt");
        std::fs::write(&file, "x").unwrap();
        let dir = t.path().to_string_lossy().into_owned();
        let args = vec!["--flag".to_string(), file.to_string_lossy().into_owned(), "relative".to_string(), "/no/such/dir".to_string(), dir.clone()];
        assert_eq!(launch_dir(args), Some(PathBuf::from(dir)));
        assert_eq!(launch_dir(Vec::<String>::new()), None);
    }
}
