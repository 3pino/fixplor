//! Pinohub Share のゴミ箱。ファイルは SMB で扱い、ゴミ箱の操作だけサーバーの API（`<サーバー>/api/shared-trash`）を使う。
//! 画面ではなく Rust から呼ぶ（Android の配布版は、WebView の平文の HTTP を止める）。利用者の特定は、サーバーが Tailscale の接続元で行う。

use std::time::Duration;

use reqwest::{Method, Url};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::fs::{FsError, FsResult};

/// ゴミ箱の操作。`path` はサーバーの共有フォルダからの相対
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum TrashCall {
    /// `.trash`、またはその中のフォルダの一覧
    List { path: String },
    Trash { path: String },
    Restore { id: String },
    Purge { id: String },
}

fn invalid() -> FsError {
    FsError::new("invalid", "指定が正しくありません")
}

/// `<サーバー>/<segments>`。サーバーの URL のパス（`/disnans`）は残す
fn endpoint(server: &str, segments: &[&str]) -> FsResult<Url> {
    let mut url = Url::parse(server).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(invalid());
    }
    url.path_segments_mut().map_err(|_| invalid())?.pop_if_empty().extend(segments);
    Ok(url)
}

fn request(server: &str, call: &TrashCall) -> FsResult<(Method, Url, Option<Value>)> {
    Ok(match call {
        TrashCall::List { path } => {
            let segments: Vec<&str> = path.split('/').collect();
            if segments[0] != ".trash" || segments.iter().any(|s| matches!(*s, "" | "." | "..")) {
                return Err(invalid());
            }
            let mut full = vec!["api", "shared"];
            full.extend(segments);
            (Method::GET, endpoint(server, &full)?, None)
        }
        TrashCall::Trash { path } => (Method::POST, endpoint(server, &["api", "shared-trash"])?, Some(json!({ "op": "trash", "path": path }))),
        TrashCall::Restore { id } => (Method::POST, endpoint(server, &["api", "shared-trash"])?, Some(json!({ "op": "restore", "id": id }))),
        TrashCall::Purge { id } => {
            if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err(invalid());
            }
            (Method::DELETE, endpoint(server, &["api", "shared-trash", id])?, None)
        }
    })
}

/// サーバーの失敗（`{ code, message }`）を、置き場所の失敗にする
fn failure(status: u16, body: &[u8]) -> FsError {
    let parsed: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let message = parsed["message"].as_str().map_or_else(|| format!("サーバーが {status} を返しました"), str::to_string);
    let code = match parsed["code"].as_str() {
        Some("not_found" | "deleted") => "not_found",
        Some("exists") => "exists",
        Some("parent_missing") => "parent_missing",
        Some("forbidden") => "denied",
        Some("insufficient_storage") => "no_space",
        _ => "server",
    };
    FsError::new(code, message)
}

fn offline(e: reqwest::Error) -> FsError {
    FsError::new("offline", format!("サーバーに接続できません: {e}"))
}

pub async fn send(server: &str, call: TrashCall) -> FsResult<Value> {
    let (method, url, body) = request(server, &call)?;
    let client = crate::webdav::os_roots_only(reqwest::Client::builder())
        .no_proxy()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| FsError::new("io", e.to_string()))?;
    let mut request = client.request(method, url);
    if let Some(body) = body {
        request = request.header("content-type", "application/json").body(body.to_string());
    }
    let response = request.send().await.map_err(offline)?;
    let status = response.status();
    let bytes = response.bytes().await.map_err(offline)?;
    if !status.is_success() {
        return Err(failure(status.as_u16(), &bytes));
    }
    if bytes.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&bytes).map_err(|_| FsError::new("server", "サーバーから正しい応答がありません"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: &str = "http://100.1.2.3:8100/disnans";

    fn url_of(call: TrashCall) -> String {
        let (method, url, _) = request(SERVER, &call).unwrap();
        format!("{method} {url}")
    }

    #[test]
    fn builds_the_requests_below_the_server_url() {
        assert_eq!(url_of(TrashCall::List { path: ".trash".into() }), "GET http://100.1.2.3:8100/disnans/api/shared/.trash");
        assert_eq!(url_of(TrashCall::List { path: ".trash/01A--a b#?".into() }), "GET http://100.1.2.3:8100/disnans/api/shared/.trash/01A--a%20b%23%3F");
        assert_eq!(url_of(TrashCall::Trash { path: "x".into() }), "POST http://100.1.2.3:8100/disnans/api/shared-trash");
        assert_eq!(url_of(TrashCall::Purge { id: "01ABC".into() }), "DELETE http://100.1.2.3:8100/disnans/api/shared-trash/01ABC");
    }

    #[test]
    fn refuses_other_places() {
        for path in ["", "docs", ".trash/..", ".trash//a", ".trash/."] {
            assert!(request(SERVER, &TrashCall::List { path: path.into() }).is_err(), "{path}");
        }
        for id in ["", "a/b", "..", "a?x"] {
            assert!(request(SERVER, &TrashCall::Purge { id: id.into() }).is_err(), "{id}");
        }
        assert!(request("file:///etc", &TrashCall::Trash { path: "x".into() }).is_err());
    }

    #[test]
    fn keeps_the_servers_reason() {
        let e = failure(409, br#"{"code":"exists","message":"same name"}"#);
        assert_eq!((e.code, e.message.as_str()), ("exists", "same name"));
        assert_eq!(failure(502, b"bad gateway").code, "server");
    }
}
