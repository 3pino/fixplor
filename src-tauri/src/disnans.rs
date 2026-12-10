//! disnans のアプリが保存した接続先（サーバーの URL）を読む。共有フォルダ（WebDAV）を、ネットワークの場所として自動で足すため。
//! disnans のクライアントは、設定を `<設定のフォルダ>/disnans/config.json`（`{"schema_version":1,"server_url":"http://…"}`）に置く。
//! 設定のフォルダは、Linux は `$XDG_CONFIG_HOME`（無ければ `~/.config`）、Windows は `%APPDATA%`。`DISNANS_CLIENT_CONFIG_DIR` があれば、そのフォルダ。
//! Android は、ほかのアプリの領域を読めないので、読まない。

use std::path::{Path, PathBuf};

/// disnans の設定のフォルダ（`DISNANS_CLIENT_CONFIG_DIR` が絶対パスならそれ）
fn config_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("DISNANS_CLIENT_CONFIG_DIR").map(PathBuf::from) {
        return dir.is_absolute().then_some(dir);
    }
    dirs::config_dir().map(|d| d.join("disnans"))
}

/// 設定のファイルから、サーバーの URL を読む。無い・読めない・形が違うときは None
pub fn server_in(dir: &Path) -> Option<String> {
    let bytes = std::fs::read(dir.join("config.json")).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let url = v.get("server_url")?.as_str()?.trim();
    (url.starts_with("http://") || url.starts_with("https://")).then(|| url.to_string())
}

/// このデバイスの disnans の接続先。Android は読めないので None
pub fn server() -> Option<String> {
    if cfg!(target_os = "android") {
        return None;
    }
    server_in(&config_dir()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_server_url_and_ignores_broken_or_missing_files() {
        let dir = std::env::temp_dir().join(format!("fixplor-disnans-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(server_in(&dir), None);
        std::fs::write(dir.join("config.json"), r#"{"schema_version":1,"server_url":"http://100.1.2.3:8100/disnans"}"#).unwrap();
        assert_eq!(server_in(&dir).as_deref(), Some("http://100.1.2.3:8100/disnans"));
        std::fs::write(dir.join("config.json"), r#"{"schema_version":1,"server_url":null}"#).unwrap();
        assert_eq!(server_in(&dir), None);
        std::fs::write(dir.join("config.json"), r#"{"schema_version":1,"server_url":"file:///etc"}"#).unwrap();
        assert_eq!(server_in(&dir), None);
        std::fs::write(dir.join("config.json"), "not json").unwrap();
        assert_eq!(server_in(&dir), None);
        std::fs::remove_file(dir.join("config.json")).unwrap();
        std::fs::remove_dir(&dir).unwrap();
    }
}
