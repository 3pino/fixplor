//! The Pinohub server's API for the jump indexes (pino-works-server, `<server>/pinohub/api/…`): the names on
//! Pinohub Share, and the indexes which the user's devices keep there for each other. Lists are gzip of one path a
//! line. The server knows the user by the Tailscale connection.

use std::io::{Read, Write};
use std::time::Duration;

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use reqwest::{header, Method, StatusCode, Url};
use sha2::{Digest, Sha256};

use super::entries::Entries;

/// How long ago the reading of a kept index began, in ms
const AGE: &str = "pinohub-index-age-ms";

/// What a place is called on the server: a hash of its address, without the user's name. None: a place on this
/// device itself, which is another one on each device
pub fn key_of(url: &str) -> Option<String> {
    let url = Url::parse(url).ok()?;
    let scheme = url.scheme().to_ascii_lowercase();
    let host = url.host_str()?.to_ascii_lowercase();
    if host == "localhost" || host.starts_with("127.") || host == "[::1]" {
        return None;
    }
    let usual = match scheme.as_str() {
        "smb" => 445,
        "sftp" => 22,
        "ftp" | "ftps" => 21,
        "http" => 80,
        "https" => 443,
        _ => 0,
    };
    let port = url.port().filter(|port| *port != usual).map(|port| format!(":{port}")).unwrap_or_default();
    let path = url.path().trim_end_matches('/');
    Some(format!("{:x}", Sha256::digest(format!("{scheme}://{host}{port}{path}/").as_bytes())))
}

pub enum Fetched {
    /// What the ETag named is still there
    Same,
    Got { entries: Entries, etag: Option<String>, age_ms: u64 },
    /// Nothing is there: none kept, no share, or a server from before this API
    Missing,
    /// The answer was not a list
    Failed,
    /// The server did not answer
    Unreachable,
}

pub struct Server {
    base: Url,
    client: reqwest::Client,
}

impl Server {
    /// `server`: the address Pinohub holds. None: it cannot be used
    pub fn new(server: &str) -> Option<Self> {
        let base = Url::parse(server).ok().filter(|url| matches!(url.scheme(), "http" | "https") && !url.cannot_be_a_base())?;
        // directly, over Pinohub's tunnel, as the trash of the share
        let client = crate::webdav::os_roots_only(reqwest::Client::builder()).no_proxy().connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(120)).build().ok()?;
        Some(Self { base, client })
    }

    fn url(&self, segments: &[&str]) -> Url {
        let mut url = self.base.clone();
        if let Ok(mut path) = url.path_segments_mut() {
            path.pop_if_empty().extend(["pinohub", "api"]).extend(segments);
        }
        url
    }

    async fn fetch(&self, url: Url, etag: Option<&str>) -> Fetched {
        let mut request = self.client.request(Method::GET, url);
        if let Some(etag) = etag {
            request = request.header(header::IF_NONE_MATCH, etag);
        }
        let Ok(response) = request.send().await else { return Fetched::Unreachable };
        match response.status() {
            StatusCode::NOT_MODIFIED => Fetched::Same,
            StatusCode::NOT_FOUND => Fetched::Missing,
            StatusCode::OK => {
                let text = |name: &str| response.headers().get(name).and_then(|v| v.to_str().ok());
                let etag = text(header::ETAG.as_str()).map(str::to_string);
                let age_ms = text(AGE).and_then(|v| v.parse().ok()).unwrap_or(0);
                let Ok(body) = response.bytes().await else { return Fetched::Failed };
                let mut lines = String::new();
                match GzDecoder::new(&body[..]).read_to_string(&mut lines) {
                    Ok(_) => Fetched::Got { entries: Entries::parse(&lines), etag, age_ms },
                    Err(_) => Fetched::Failed,
                }
            }
            _ => Fetched::Failed,
        }
    }

    pub async fn share(&self, etag: Option<&str>) -> Fetched {
        self.fetch(self.url(&["share-index"]), etag).await
    }

    pub async fn index(&self, key: &str, etag: Option<&str>) -> Fetched {
        self.fetch(self.url(&["indexes", key]), etag).await
    }

    /// Keeps a list whose reading began `age_ms` ago. The ETag of what is kept now (None: it was not stored)
    pub async fn put(&self, key: &str, age_ms: u64, entries: &Entries) -> Option<String> {
        let mut lines = String::new();
        entries.write(&mut lines);
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        let body = gz.write_all(lines.as_bytes()).and_then(|()| gz.finish()).ok()?;
        // the server names a kept list by the hash of what was sent
        let etag = format!("\"{:x}\"", Sha256::digest(&body));
        let mut url = self.url(&["indexes", key]);
        url.query_pairs_mut().append_pair("age_ms", &age_ms.to_string());
        // a failure is left: the next walk sends again
        let response = self.client.request(Method::PUT, url).header(header::CONTENT_TYPE, "application/gzip").body(body).send().await.ok()?;
        let answer: serde_json::Value = serde_json::from_slice(&response.bytes().await.ok()?).ok()?;
        answer.get("stored").and_then(serde_json::Value::as_bool).filter(|stored| *stored).map(|_| etag)
    }

    /// Whether nothing is kept there any more
    pub async fn delete(&self, key: &str) -> bool {
        let Ok(response) = self.client.request(Method::DELETE, self.url(&["indexes", key])).send().await else { return false };
        response.status().is_success() || response.status() == StatusCode::NOT_FOUND
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_place_has_one_key_however_it_is_written() {
        let key = key_of("smb://nas/share/").unwrap();
        assert_eq!(key.len(), 64);
        for url in ["smb://NAS/share", "SMB://nas:445/share/", "smb://user@nas/share/"] {
            assert_eq!(key_of(url).as_deref(), Some(key.as_str()), "{url}");
        }
        assert_eq!(key_of("https://host/dav"), key_of("https://host:443/dav/"));
        for url in ["smb://nas/Share/", "smb://nas:1445/share/", "sftp://nas/share/", "smb://192.168.0.2/share/"] {
            assert_ne!(key_of(url), Some(key.clone()), "{url}");
        }
        for url in ["smb://localhost/share/", "sftp://127.0.0.1/x", "http://[::1]:8080/", "nonsense"] {
            assert_eq!(key_of(url), None, "{url}");
        }
    }

    #[test]
    fn the_api_is_below_the_server() {
        let server = Server::new("http://100.1.2.3:8100").unwrap();
        assert_eq!(server.url(&["share-index"]).as_str(), "http://100.1.2.3:8100/pinohub/api/share-index");
        assert!(Server::new("file:///etc").is_none());
    }
}
