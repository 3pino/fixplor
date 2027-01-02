//! Small copies of images for the grid view, so that a folder of large photos is not read whole on every visit.
//!
//! The WebView asks for them with the `fixthumb` scheme. Its URL has the same form as `fixdav` (`webdav/proxy.rs`)
//! with `?v=<modified>-<size>&s=<side>`, and `&from=<URL>` for a file whose thumbnail a server gives (`server.rs`).
//! Nothing is written into the user's folders: the copies are kept where the system may clear them (`cache.rs`), and
//! are removed when their source is seen to have changed or gone.

mod cache;
mod picture;
mod server;
mod turns;

pub use cache::Listed;

use crate::webdav::commands::Conns;
use crate::webdav::proxy::{self, ProxyResponse, PROXY_MAX};
use percent_encoding::percent_decode_str;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// The sides asked for: the sizes of the Freedesktop thumbnail folders
const SIDES: [u32; 3] = [128, 256, 512];
/// The base that the screen gives files of this device
const LOCAL: &str = "local:";

pub struct Thumbs {
    cache: Arc<cache::Cache>,
    /// Decoding a large image takes a core and much memory: half of the cores are left to the rest of the app
    slots: turns::Turns,
    server: server::Server,
    /// Whether a window has told which places are added
    kept: AtomicBool,
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tauri::async_runtime::spawn_blocking(work).await.ok()
}

impl Thumbs {
    pub fn new(root: PathBuf) -> Self {
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        Self {
            cache: Arc::new(cache::Cache::new(root)),
            slots: turns::Turns::new(cores.div_ceil(2)),
            server: server::Server::new(),
            kept: AtomicBool::new(false),
        }
    }

    /// Removes the copies of places no longer added. Once a run: a later window may hold an older list, and would remove
    /// those of what was added since it read it
    pub fn keep(&self, mut added: Vec<(String, String)>) {
        if !self.kept.swap(true, Ordering::Relaxed) {
            added.push(("local".into(), LOCAL.into()));
            self.cache.keep(&added);
        }
    }

    /// The folder `dir` was read: remove the copies of what is no longer there as it was. `listing` is asked only when
    /// there are copies of that folder
    pub fn listed(&self, place: &str, base: &str, dir: &str, listing: impl FnOnce() -> Vec<Listed>) {
        let Some(folder) = self.cache.folder(place, base, dir).filter(|f| cache::is_dir(f)) else { return };
        let entries = listing();
        tauri::async_runtime::spawn_blocking(move || cache::prune(&folder, &entries));
    }

    /// `listed`, for a folder of this device (an absolute path)
    pub fn listed_local(&self, dir: &str, entries: &[crate::fs::Entry]) {
        self.listed("local", LOCAL, dir, || entries.iter().map(Listed::from).collect());
    }

    /// Removes every copy of a place that is no longer added
    pub fn forget(&self, place: &str) {
        self.cache.forget(place);
    }

    /// Removes the copies of files of this device that changed or went while the app was not looking
    pub fn sweep_local(&self) {
        self.cache.sweep("local", LOCAL);
    }

    pub async fn serve(&self, conns: &Conns, method: &str, uri_path: &str, query: Option<&str>) -> ProxyResponse {
        if method != "GET" {
            return proxy::plain(405, "GET only");
        }
        let (Some((place, base, rel)), Some(Asked { modified, size, side, from })) = (proxy::parse_path(uri_path), query.and_then(parse_query)) else {
            return proxy::plain(400, "bad URL");
        };
        let Some((dir, name)) = split_name(&base, &rel) else { return proxy::plain(400, "bad URL") };
        let Some(folder) = self.cache.folder(&place, &base, &dir) else { return proxy::plain(400, "bad URL") };
        let file = cache::file(&folder, &name, modified, size, side);
        if let Some(data) = read(&file).await {
            return picture_response(data, true);
        }
        // asked before the source is read: a place forgotten from here on gets no copy
        let age = self.cache.age(&place);
        if let Some(from) = from.filter(|_| base != LOCAL) {
            if let Some(data) = self.server.thumbnail(&from).await {
                // The server reads the file as it is now: what is listed as changed later removes the copy
                return self.keep_and_show(place, age, file, data, modified != 0).await;
            }
            // A PDF is not drawn here: the screen draws it from the file, which is then read once
            if name.to_ascii_lowercase().ends_with(".pdf") {
                return proxy::plain(415, "no thumbnail for this file");
            }
        }
        // A file of this device is read only once its turn to be decoded has come, so that few are held at a time.
        // A network place is read without waiting: the time goes into the connection, as many at once as are shown
        let mut slot = None;
        if base == LOCAL {
            slot = Some(self.slots.take().await);
            // another request may have made it while this one waited
            if let Some(data) = read(&file).await {
                return picture_response(data, true);
            }
        }
        let (source, read_modified) = match read_source(conns, &base, &rel, uri_path, size).await {
            Ok(source) => source,
            Err(status) => return proxy::plain(status, "cannot read"),
        };
        // The copy is named after what the screen was told of, so it is kept only while the source still is that.
        // Without a time, a later change of the same size would not be seen
        let current = modified != 0 && source.len() as u64 == size && read_modified.is_none_or(|m| m == modified);
        if slot.is_none() {
            slot = Some(self.slots.take().await);
        }
        let Some(Some(data)) = blocking(move || picture::shrink(&source, side)).await else {
            return proxy::plain(415, "no thumbnail for this file");
        };
        drop(slot);
        self.keep_and_show(place, age, file, data, current).await
    }

    /// `current`: whether `data` is of the file as it was listed, and may be kept as its copy
    async fn keep_and_show(&self, place: String, age: u64, file: PathBuf, data: Vec<u8>, current: bool) -> ProxyResponse {
        if current {
            let cache = self.cache.clone();
            let stored = data.clone();
            // A copy that cannot be kept is still shown
            blocking(move || cache.store(&place, age, &file, &stored)).await;
        }
        picture_response(data, current)
    }
}

async fn read(file: &Path) -> Option<Vec<u8>> {
    let file = file.to_path_buf();
    blocking(move || std::fs::read(file).ok()).await.flatten()
}

/// The content, and for a file of this device its time as it is now
async fn read_source(conns: &Conns, base: &str, rel: &str, uri_path: &str, size: u64) -> Result<(Vec<u8>, Option<i64>), u16> {
    if size > PROXY_MAX {
        return Err(413);
    }
    if base == LOCAL {
        let path = crate::fs::abs(rel).map_err(|_| 400u16)?;
        return blocking(move || -> Result<(Vec<u8>, Option<i64>), u16> {
            let entry = crate::fs::entry_of(&path).map_err(|_| 404u16)?;
            // Reading a cloud file would download it, and reading a pipe or a device may never end
            if entry.online_only || !std::fs::metadata(&path).is_ok_and(|m| m.is_file()) || entry.size.is_some_and(|n| n > PROXY_MAX) {
                return Err(415);
            }
            let data = std::fs::read(&path).map_err(|_| 404u16)?;
            Ok((data, Some(entry.modified.unwrap_or(0))))
        })
        .await
        .unwrap_or(Err(500));
    }
    let response = proxy::serve(conns, "GET", uri_path, None).await;
    match response.status {
        200 => Ok((response.body, None)),
        status => Err(status),
    }
}

#[derive(Debug, PartialEq)]
struct Asked {
    modified: i64,
    size: u64,
    side: u32,
    from: Option<String>,
}

/// `v=<modified>-<size>&s=<side>[&from=<URL>]`. The values are percent-encoded by the screen; the version holds only
/// digits and `-`
fn parse_query(query: &str) -> Option<Asked> {
    let mut version = None;
    let mut side = None;
    let mut from = None;
    for part in query.split('&') {
        match part.split_once('=')? {
            ("v", v) => {
                let (modified, size) = v.rsplit_once('-')?;
                version = Some((modified.parse().ok()?, size.parse().ok()?));
            }
            ("s", s) => side = s.parse().ok().filter(|s| SIDES.contains(s)),
            ("from", url) => from = Some(percent_decode_str(url).decode_utf8().ok()?.into_owned()),
            _ => return None,
        }
    }
    let (modified, size) = version?;
    Some(Asked { modified, size, side: side?, from })
}

/// The folder and the name of a file: an absolute path on this device, a path under the base elsewhere
fn split_name(base: &str, rel: &str) -> Option<(String, String)> {
    if base == LOCAL {
        let path = Path::new(rel);
        return Some((path.parent()?.to_str()?.to_string(), path.file_name()?.to_str()?.to_string()));
    }
    let (dir, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    (!name.is_empty()).then(|| (dir.to_string(), name.to_string()))
}

/// `current`: whether the WebView may keep it under this URL
fn picture_response(body: Vec<u8>, current: bool) -> ProxyResponse {
    let kind = if body.starts_with(&[0xFF, 0xD8]) {
        "image/jpeg"
    } else if server::is_webp(&body) {
        "image/webp"
    } else {
        "image/png"
    };
    let kept = if current { "private, max-age=3600" } else { "no-store" };
    let headers = vec![("Content-Type", kind.to_string()), ("Cache-Control", kept.into()), ("X-Content-Type-Options", "nosniff".into())];
    ProxyResponse { status: 200, headers: proxy::cors(headers), body }
}

/// The place was removed from the list, or now points elsewhere
#[tauri::command]
pub async fn thumbs_forget(thumbs: tauri::State<'_, Arc<Thumbs>>, place: String) -> crate::fs::FsResult<()> {
    let thumbs = thumbs.inner().clone();
    blocking(move || thumbs.forget(&place)).await;
    Ok(())
}

/// The places that are added, each with its base, told after the app starts
#[tauri::command]
pub async fn thumbs_keep(thumbs: tauri::State<'_, Arc<Thumbs>>, places: Vec<(String, String)>) -> crate::fs::FsResult<()> {
    let thumbs = thumbs.inner().clone();
    blocking(move || thumbs.keep(places)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn the_query_gives_the_version_and_one_of_the_known_sides() {
        let asked = |modified, size, side, from: Option<&str>| Some(Asked { modified, size, side, from: from.map(str::to_string) });
        assert_eq!(parse_query("v=1700000000000-42&s=256"), asked(1_700_000_000_000, 42, 256, None));
        assert_eq!(parse_query("v=-5-0&s=128"), asked(-5, 0, 128, None));
        assert_eq!(parse_query("v=1-2&s=128&from=http%3A%2F%2Fh%2Fa%2520b%3Fthumb%3D1"), asked(1, 2, 128, Some("http://h/a%20b?thumb=1")));
        assert_eq!(parse_query("v=1-2&s=100"), None);
        assert_eq!(parse_query("s=128"), None);
    }

    #[test]
    fn a_name_is_split_from_its_folder() {
        assert_eq!(split_name("smb://h/", "s/a/b.jpg"), Some(("s/a".into(), "b.jpg".into())));
        assert_eq!(split_name("smb://h/s/", "b.jpg"), Some(("".into(), "b.jpg".into())));
    }

    fn request(source: &Path, modified: i64, size: u64) -> (String, String) {
        let enc = |s: &str| utf8_percent_encode(s, NON_ALPHANUMERIC).to_string();
        let uri = format!("/{}", enc(&format!("local/{}/{}", enc(LOCAL), enc(source.to_str().unwrap()))));
        (uri, format!("v={modified}-{size}&s=256"))
    }

    #[tokio::test]
    async fn no_copy_is_kept_of_a_file_that_is_not_what_was_listed() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("a.png");
        image::RgbImage::new(20, 10).save(&source).unwrap();
        let thumbs = Thumbs::new(tmp.path().join("cache"));
        let conns = Conns::new(Arc::new(crate::webdav::secret::MemoryStore::default()));
        let entry = crate::fs::entry_of(&source).unwrap();
        let (modified, size) = (entry.modified.unwrap(), entry.size.unwrap());
        // changed since it was listed, or listed without a time
        for (modified, size) in [(modified - 1, size), (modified, size + 1), (0, size)] {
            let (uri, query) = request(&source, modified, size);
            let shown = thumbs.serve(&conns, "GET", &uri, Some(&query)).await;
            assert_eq!(shown.status, 200);
            assert!(shown.headers.iter().any(|(k, v)| *k == "Cache-Control" && v == "no-store"));
        }
        assert!(!tmp.path().join("cache").exists());
    }

    /// A file of an SMB place whose address nothing answers, and whose thumbnail `from` gives
    fn share_request(name: &str, from: &str) -> (String, String) {
        let enc = |s: &str| utf8_percent_encode(s, NON_ALPHANUMERIC).to_string();
        let uri = format!("/{}", enc(&format!("p1/{}/public/{}", enc("smb://127.0.0.1:1/share/"), enc(name))));
        (uri, format!("v=5-1000&s=256&from={}", enc(from)))
    }

    fn content_type(response: &ProxyResponse) -> &str {
        &response.headers.iter().find(|(k, _)| *k == "Content-Type").unwrap().1
    }

    #[tokio::test]
    async fn the_servers_thumbnail_is_shown_and_kept_without_reading_the_file() {
        let webp = b"RIFF\x04\0\0\0WEBPdata".to_vec();
        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/disnans/api/shared/a.jpg"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(webp.clone()))
            .expect(1)
            .mount(&mock)
            .await;
        let tmp = tempfile::tempdir().unwrap();
        let thumbs = Thumbs::new(tmp.path().join("cache"));
        let conns = Conns::new(Arc::new(crate::webdav::secret::MemoryStore::default()));
        let (uri, query) = share_request("a.jpg", &format!("{}/disnans/api/shared/a.jpg?thumb=1", mock.uri()));
        // the second time, the copy is shown
        for _ in 0..2 {
            let shown = thumbs.serve(&conns, "GET", &uri, Some(&query)).await;
            assert_eq!((shown.status, content_type(&shown)), (200, "image/webp"));
            assert_eq!(shown.body, webp);
        }
    }

    #[tokio::test]
    async fn without_the_servers_thumbnail_an_image_is_read_and_a_pdf_is_left_to_the_screen() {
        let mock = MockServer::start().await;
        // an older server, and an answer which is not a thumbnail
        Mock::given(path("/old")).respond_with(ResponseTemplate::new(404)).mount(&mock).await;
        Mock::given(path("/page")).respond_with(ResponseTemplate::new(200).set_body_string("<html>")).mount(&mock).await;
        let tmp = tempfile::tempdir().unwrap();
        let thumbs = Thumbs::new(tmp.path().join("cache"));
        let conns = Conns::new(Arc::new(crate::webdav::secret::MemoryStore::default()));
        for from in [format!("{}/old", mock.uri()), format!("{}/page", mock.uri()), "file:///etc/passwd".into()] {
            // the image is then read from its place, which nothing answers here
            let (uri, query) = share_request("a.jpg", &from);
            let status = thumbs.serve(&conns, "GET", &uri, Some(&query)).await.status;
            assert!(status != 200 && status != 415, "{from}: {status}");
            let (uri, query) = share_request("a.PDF", &from);
            assert_eq!(thumbs.serve(&conns, "GET", &uri, Some(&query)).await.status, 415, "{from}");
        }
        assert!(!tmp.path().join("cache").exists());
    }

    #[tokio::test]
    async fn a_server_which_does_not_answer_is_not_asked_again_at_once() {
        let server = server::Server::new();
        // nothing listens on port 1
        assert_eq!(server.thumbnail("http://127.0.0.1:1/a").await, None);
        let started = std::time::Instant::now();
        for _ in 0..50 {
            assert_eq!(server.thumbnail("http://127.0.0.1:1/b").await, None);
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    /// A link to a device that never ends, named like an image
    #[cfg(unix)]
    #[tokio::test]
    async fn what_is_not_a_file_is_not_read() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("endless.jpg");
        std::os::unix::fs::symlink("/dev/zero", &source).unwrap();
        let thumbs = Thumbs::new(tmp.path().join("cache"));
        let conns = Conns::new(Arc::new(crate::webdav::secret::MemoryStore::default()));
        let (uri, query) = request(&source, 1, 0);
        assert_eq!(thumbs.serve(&conns, "GET", &uri, Some(&query)).await.status, 415);
    }

    #[tokio::test]
    async fn a_copy_of_a_file_of_this_device_is_made_once_and_removed_with_its_source() {
        let tmp = tempfile::tempdir().unwrap();
        // Windows gives the temporary folder with short names, which the sweep does not see when it lists
        let photos = tmp.path().canonicalize().unwrap().join("photos");
        std::fs::create_dir(&photos).unwrap();
        let source = photos.join("a.png");
        image::RgbImage::from_pixel(600, 300, image::Rgb([200, 10, 10])).save(&source).unwrap();
        let thumbs = Thumbs::new(tmp.path().join("cache"));
        let conns = Conns::new(Arc::new(crate::webdav::secret::MemoryStore::default()));
        let entry = crate::fs::entry_of(&source).unwrap();
        let (uri, query) = request(&source, entry.modified.unwrap(), entry.size.unwrap());

        let made = thumbs.serve(&conns, "GET", &uri, Some(&query)).await;
        assert_eq!(made.status, 200);
        let shown = image::load_from_memory(&made.body).unwrap();
        assert_eq!((shown.width(), shown.height()), (256, 128));

        // the second time the source is not read
        std::fs::write(&source, "no longer an image").unwrap();
        assert_eq!(thumbs.serve(&conns, "GET", &uri, Some(&query)).await.body, made.body);

        // its folder was read and the file had changed
        let folder = thumbs.cache.folder("local", LOCAL, photos.to_str().unwrap()).unwrap();
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
        thumbs.sweep_local();
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
        assert_eq!(std::fs::read_to_string(&source).unwrap(), "no longer an image");
        assert_eq!(thumbs.serve(&conns, "GET", &uri, Some(&query)).await.status, 415);
    }
}
