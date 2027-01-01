//! Small copies of images for the grid view, so that a folder of large photos is not read whole on every visit.
//!
//! The WebView asks for them with the `fixthumb` scheme. Its URL has the same form as `fixdav` (`webdav/proxy.rs`)
//! with `?v=<modified>-<size>&s=<side>`. Nothing is written into the user's folders: the copies are kept where the
//! system may clear them (`cache.rs`), and are removed when their source is seen to have changed or gone.

mod cache;
mod picture;

pub use cache::Listed;

use crate::webdav::commands::Conns;
use crate::webdav::proxy::{self, ProxyResponse, PROXY_MAX};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The sides asked for: the sizes of the Freedesktop thumbnail folders
const SIDES: [u32; 3] = [128, 256, 512];
/// The base that the screen gives files of this device
const LOCAL: &str = "local:";

pub struct Thumbs {
    cache: Arc<cache::Cache>,
    /// Decoding a large image takes a core and much memory: half of the cores are left to the rest of the app
    slots: tokio::sync::Semaphore,
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tauri::async_runtime::spawn_blocking(work).await.ok()
}

impl Thumbs {
    pub fn new(root: PathBuf) -> Self {
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        Self { cache: Arc::new(cache::Cache::new(root)), slots: tokio::sync::Semaphore::new(cores.div_ceil(2)) }
    }

    /// The folder `dir` was read: remove the copies of what is no longer there as it was. `listing` is asked only when
    /// there are copies of that folder
    pub fn listed(&self, place: &str, base: &str, dir: &str, listing: impl FnOnce() -> Vec<Listed>) {
        let Some(folder) = self.cache.folder(place, base, dir).filter(|f| f.is_dir()) else { return };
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
        let (Some((place, base, rel)), Some((modified, size, side))) = (proxy::parse_path(uri_path), query.and_then(parse_query)) else {
            return proxy::plain(400, "bad URL");
        };
        let Some((dir, name)) = split_name(&base, &rel) else { return proxy::plain(400, "bad URL") };
        let Some(folder) = self.cache.folder(&place, &base, &dir) else { return proxy::plain(400, "bad URL") };
        let file = cache::file(&folder, &name, modified, size, side);
        if let Some(data) = read(&file).await {
            return picture_response(data);
        }
        // A file of this device is read only once its turn to be decoded has come, so that few are held at a time.
        // A network place is read without waiting: the time goes into the connection, as many at once as are shown
        let mut slot = None;
        if base == LOCAL {
            slot = self.slots.acquire().await.ok();
            // another request may have made it while this one waited
            if let Some(data) = read(&file).await {
                return picture_response(data);
            }
        }
        let source = match read_source(conns, &base, &rel, uri_path, size).await {
            Ok(source) => source,
            Err(status) => return proxy::plain(status, "cannot read"),
        };
        if slot.is_none() {
            slot = self.slots.acquire().await.ok();
        }
        let Some(Some(data)) = blocking(move || picture::shrink(&source, side)).await else {
            return proxy::plain(415, "no thumbnail for this file");
        };
        drop(slot);
        let cache = self.cache.clone();
        let stored = data.clone();
        // A copy that cannot be kept is still shown
        blocking(move || cache.store(&file, &stored)).await;
        picture_response(data)
    }
}

async fn read(file: &Path) -> Option<Vec<u8>> {
    let file = file.to_path_buf();
    blocking(move || std::fs::read(file).ok()).await.flatten()
}

async fn read_source(conns: &Conns, base: &str, rel: &str, uri_path: &str, size: u64) -> Result<Vec<u8>, u16> {
    if size > PROXY_MAX {
        return Err(413);
    }
    if base == LOCAL {
        let path = crate::fs::abs(rel).map_err(|_| 400u16)?;
        return blocking(move || -> Result<Vec<u8>, u16> {
            let entry = crate::fs::entry_of(&path).map_err(|_| 404u16)?;
            // reading a cloud file would download it
            if entry.online_only || entry.kind != crate::fs::Kind::File || entry.size.is_some_and(|n| n > PROXY_MAX) {
                return Err(415);
            }
            std::fs::read(&path).map_err(|_| 404)
        })
        .await
        .unwrap_or(Err(500));
    }
    let response = proxy::serve(conns, "GET", uri_path, None).await;
    match response.status {
        200 => Ok(response.body),
        status => Err(status),
    }
}

/// `v=<modified>-<size>&s=<side>`. The version is percent-encoded by the screen, but holds only digits and `-`
fn parse_query(query: &str) -> Option<(i64, u64, u32)> {
    let mut version = None;
    let mut side = None;
    for part in query.split('&') {
        match part.split_once('=')? {
            ("v", v) => {
                let (modified, size) = v.rsplit_once('-')?;
                version = Some((modified.parse().ok()?, size.parse().ok()?));
            }
            ("s", s) => side = s.parse().ok().filter(|s| SIDES.contains(s)),
            _ => return None,
        }
    }
    let (modified, size) = version?;
    Some((modified, size, side?))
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

fn picture_response(body: Vec<u8>) -> ProxyResponse {
    let kind = if body.starts_with(&[0xFF, 0xD8]) { "image/jpeg" } else { "image/png" };
    let headers = vec![("Content-Type", kind.to_string()), ("Cache-Control", "private, max-age=3600".into()), ("X-Content-Type-Options", "nosniff".into())];
    ProxyResponse { status: 200, headers: proxy::cors(headers), body }
}

/// The place was removed from the list, or now points elsewhere
#[tauri::command]
pub async fn thumbs_forget(thumbs: tauri::State<'_, Arc<Thumbs>>, place: String) -> crate::fs::FsResult<()> {
    let thumbs = thumbs.inner().clone();
    blocking(move || thumbs.forget(&place)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};

    #[test]
    fn the_query_gives_the_version_and_one_of_the_known_sides() {
        assert_eq!(parse_query("v=1700000000000-42&s=256"), Some((1_700_000_000_000, 42, 256)));
        assert_eq!(parse_query("v=-5-0&s=128"), Some((-5, 0, 128)));
        assert_eq!(parse_query("v=1-2&s=100"), None);
        assert_eq!(parse_query("s=128"), None);
    }

    #[test]
    fn a_name_is_split_from_its_folder() {
        assert_eq!(split_name("smb://h/", "s/a/b.jpg"), Some(("s/a".into(), "b.jpg".into())));
        assert_eq!(split_name("smb://h/s/", "b.jpg"), Some(("".into(), "b.jpg".into())));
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
        let enc = |s: &str| utf8_percent_encode(s, NON_ALPHANUMERIC).to_string();
        let uri = format!("/{}", enc(&format!("local/{}/{}", enc(LOCAL), enc(source.to_str().unwrap()))));
        let query = format!("v={}-{}&s=256", entry.modified.unwrap(), entry.size.unwrap());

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
