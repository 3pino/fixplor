//! The thumbnail which the server of Pinohub Share makes (`<server>/api/shared/<path>?thumb=1`), so that the file is
//! not read over the network. Called from Rust: the WebView of a released Android app blocks plain HTTP.
//!
//! No answer here (an older server, one not reached, a file it cannot draw) leaves the thumbnail to be made on this
//! device.

use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use reqwest::Url;

/// A server on the network of the share answers at once, or cannot be reached from this device
const CONNECT: Duration = Duration::from_secs(3);
/// The server makes a few at a time, so one may wait for those before it
const ANSWER: Duration = Duration::from_secs(60);
/// A server which was not reached is left alone this long, so that not every tile waits for the timeout
const RETRY: Duration = Duration::from_secs(60);
/// Far above what a thumbnail of 480 px takes, with its color profile
const MAX_BYTES: usize = 4 * 1024 * 1024;
/// Asked at once: more would only wait at the server, ahead of what other devices ask
const AT_ONCE: usize = 6;

pub struct Server {
    client: Option<reqwest::Client>,
    turns: tokio::sync::Semaphore,
    /// The server which did not answer, and when
    unreached: Mutex<Option<(String, Instant)>>,
}

impl Server {
    pub fn new() -> Self {
        let client = crate::webdav::os_roots_only(reqwest::Client::builder()).no_proxy().connect_timeout(CONNECT).timeout(ANSWER).build().ok();
        Self { client, turns: tokio::sync::Semaphore::new(AT_ONCE), unreached: Mutex::default() }
    }

    /// The thumbnail (WebP) at `url`, or None
    pub async fn thumbnail(&self, url: &str) -> Option<Vec<u8>> {
        let url = Url::parse(url).ok().filter(|u| matches!(u.scheme(), "http" | "https"))?;
        let origin = url.origin().ascii_serialization();
        let _turn = self.turns.acquire().await.ok()?;
        // asked after the wait: those before may have found that it does not answer
        if self.unreached.lock().unwrap_or_else(PoisonError::into_inner).as_ref().is_some_and(|(o, at)| *o == origin && at.elapsed() < RETRY) {
            return None;
        }
        let mut response = match self.client.as_ref()?.get(url).send().await {
            Ok(response) => response,
            Err(e) => {
                if e.is_connect() || e.is_timeout() {
                    *self.unreached.lock().unwrap_or_else(PoisonError::into_inner) = Some((origin, Instant::now()));
                }
                return None;
            }
        };
        if !response.status().is_success() {
            return None;
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if body.len() + chunk.len() > MAX_BYTES {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        is_webp(&body).then_some(body)
    }
}

pub fn is_webp(data: &[u8]) -> bool {
    data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP".as_slice())
}
