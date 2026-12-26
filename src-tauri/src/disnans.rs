//! disnans のアプリが保存した接続先（サーバーの URL）を読む。共有フォルダ（SMB）を、ネットワークの場所として自動で足すため。
//! 以前の disnans は `<設定のフォルダ>/disnans/config.json`（`{"schema_version":1,"server_url":"http://…"}`）にのみ書く。
//! 保存先を移した disnans は `~/.3pino-works/disnans/settings.jsonc` が正本で、`config.json` にも同じ値を書く。
//! 両方にあれば、更新が新しい方を読む（旧版に戻して変えた値と、手で編集した値の両方が届く）。
//! 設定のフォルダは、Linux は `$XDG_CONFIG_HOME`（無ければ `~/.config`）、Windows は `%APPDATA%`。
//! `DISNANS_CLIENT_CONFIG_DIR` があれば、そのフォルダの `config.json` のみ（disnans も移さない）。
//! Android は、他のアプリの領域を読めないので、読まない。

use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// What one of the two files says: the URL (`None` when cleared or not an http URL) and when it was written
#[derive(Debug, PartialEq)]
struct Stored {
    url: Option<String>,
    modified: SystemTime,
}

/// `None` when the file is missing, broken or has no `server_url`
fn read(path: &Path) -> Option<Stored> {
    let bytes = std::fs::read(path).ok()?;
    let v = app_paths::jsonc::parse_value(&bytes).ok()?;
    let url = v.get("server_url")?.as_str().map(str::trim).filter(|u| u.starts_with("http://") || u.starts_with("https://"));
    Some(Stored {
        url: url.map(str::to_string),
        modified: std::fs::metadata(path).and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH),
    })
}

fn newest(new: Option<Stored>, old: Option<Stored>) -> Option<String> {
    match (new, old) {
        (Some(new), Some(old)) if old.modified > new.modified => old.url,
        (Some(new), _) => new.url,
        (None, old) => old?.url,
    }
}

/// このデバイスの disnans の接続先。Android は読めないので None
pub fn server() -> Option<String> {
    if cfg!(target_os = "android") {
        return None;
    }
    if let Some(dir) = std::env::var_os("DISNANS_CLIENT_CONFIG_DIR").map(PathBuf::from) {
        return if dir.is_absolute() { read(&dir.join("config.json"))?.url } else { None };
    }
    let new = app_paths::WorksHome::resolve().ok().and_then(|home| home.app("disnans").ok()).and_then(|app| read(&app.settings_jsonc()));
    let old = dirs::config_dir().and_then(|d| read(&d.join("disnans").join("config.json")));
    newest(new, old)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn reads_the_server_url_and_ignores_broken_or_missing_files() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("config.json");
        let url = |text: &str| {
            std::fs::write(&file, text).unwrap();
            read(&file).and_then(|s| s.url)
        };
        assert_eq!(read(&file), None);
        assert_eq!(url(r#"{"schema_version":1,"server_url":"http://100.1.2.3:8100/disnans"}"#).as_deref(), Some("http://100.1.2.3:8100/disnans"));
        // settings.jsonc of the newer disnans
        assert_eq!(url("// server\n{\n  \"schemaVersion\": 1,\n  \"server_url\": \"https://a.example/disnans\",\n}\n").as_deref(), Some("https://a.example/disnans"));
        assert_eq!(url(r#"{"schema_version":1,"server_url":null}"#), None);
        assert_eq!(url(r#"{"schema_version":1,"server_url":"file:///etc"}"#), None);
        assert_eq!(url("not json"), None);
    }

    #[test]
    fn takes_the_file_written_last() {
        let at = |url: Option<&str>, seconds| Some(Stored { url: url.map(str::to_string), modified: SystemTime::UNIX_EPOCH + Duration::from_secs(seconds) });
        assert_eq!(newest(at(Some("http://new"), 2), at(Some("http://old"), 1)).as_deref(), Some("http://new"));
        // An older disnans changed it after going back
        assert_eq!(newest(at(Some("http://new"), 1), at(Some("http://old"), 2)).as_deref(), Some("http://old"));
        assert_eq!(newest(at(None, 2), at(Some("http://old"), 1)), None);
        assert_eq!(newest(None, at(Some("http://old"), 1)).as_deref(), Some("http://old"));
        assert_eq!(newest(at(Some("http://new"), 1), None).as_deref(), Some("http://new"));
        assert_eq!(newest(None, None), None);
    }
}
