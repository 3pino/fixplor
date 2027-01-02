use std::io::{Read, Write};
use std::sync::atomic::Ordering;

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

use super::entries::parent;
use super::*;
use crate::fs::FsError;

/// A place in memory, and what was asked of it
#[derive(Default)]
struct Fake {
    tree: Mutex<Entries>,
    errors: Mutex<BTreeMap<String, &'static str>>,
    asked: Mutex<Vec<String>>,
    saving: AtomicBool,
    ignored: Mutex<Vec<String>>,
}

impl Fake {
    fn with(lines: &str) -> Arc<Self> {
        let fake = Self::default();
        *fake.tree.lock().unwrap() = Entries::parse(lines);
        Arc::new(fake)
    }

    fn set(&self, lines: &str) {
        *self.tree.lock().unwrap() = Entries::parse(lines);
    }

    fn fail(&self, dir: &str, code: &'static str) {
        self.errors.lock().unwrap().insert(dir.to_string(), code);
    }

    fn recover(&self) {
        self.errors.lock().unwrap().clear();
    }

    fn asked(&self) -> Vec<String> {
        std::mem::take(&mut self.asked.lock().unwrap())
    }
}

struct FakeEnv(Arc<Fake>);

impl Env for FakeEnv {
    fn list<'a>(&'a self, _place: &'a str, _url: &'a str, dir: &'a str) -> BoxFuture<'a, FsResult<Listing>> {
        Box::pin(async move {
            self.0.asked.lock().unwrap().push(dir.to_string());
            if let Some(code) = self.0.errors.lock().unwrap().get(dir).copied() {
                return Err(FsError::new(code, "test"));
            }
            let tree = self.0.tree.lock().unwrap();
            let direct = |set: &BTreeSet<String>| set.iter().filter(|p| parent(p) == dir).cloned().collect::<Vec<_>>();
            let (dirs, files) = (direct(&tree.dirs), direct(&tree.files));
            // folders of a tree differ, as their times do
            let mut stamp = DefaultHasher::new();
            dir.hash(&mut stamp);
            Ok(Listing { dirs, files, stamp: stamp.finish() })
        })
    }

    fn ignored(&self) -> Vec<String> {
        self.0.ignored.lock().unwrap().clone()
    }

    fn saving(&self) -> BoxFuture<'_, bool> {
        Box::pin(async move { self.0.saving.load(Ordering::SeqCst) })
    }

    fn changed(&self, _: Status) {}
}

const LIMITS: Limits = Limits { folders: None, time: None, resume: false, gap: Duration::ZERO };
const URL: &str = "smb://nas/share/";
const TREE: &str = "a/\na/1.txt\nb/\nb/2.txt\ntop.txt\n";

fn index(fake: &Arc<Fake>, dir: Option<&Path>) -> NetworkIndex {
    NetworkIndex::new(dir.map(Path::to_path_buf), Box::new(FakeEnv(fake.clone())), LIMITS)
}

fn target(url: &str, share: Option<&str>) -> Vec<Target> {
    vec![Target { id: "x".into(), url: url.into(), held: false, share: share.map(str::to_string) }]
}

fn config(server: Option<&MockServer>, rebuild: Rebuild) -> Config {
    Config { server: server.map(MockServer::uri), rebuild }
}

async fn refresh(index: &NetworkIndex) {
    if index.refresh(None) {
        index.run().await;
    }
}

/// The place is due again
fn age(index: &NetworkIndex) {
    index.lock().places.get_mut("x").unwrap().until = 0;
}

fn lines(index: &NetworkIndex) -> String {
    let mut out = String::new();
    index.lock().places["x"].entries.write(&mut out);
    out
}

fn found(index: &NetworkIndex, words: &[&str]) -> SearchResponse {
    let req = SearchRequest { words: words.iter().map(|w| w.to_string()).collect(), dirs_only: false, anchors: Vec::new(), places: vec![Label { id: "x".into(), label: "NAS".into() }], exclude: Vec::new(), limit: 10 };
    index.search(&req, &AtomicBool::new(false))
}

fn paths(response: &SearchResponse) -> Vec<&str> {
    response.hits.iter().map(|hit| hit.path.as_str()).collect()
}

fn gz(text: &str) -> Vec<u8> {
    let mut out = GzEncoder::new(Vec::new(), Compression::default());
    out.write_all(text.as_bytes()).unwrap();
    out.finish().unwrap()
}

fn list_of(etag: &str, text: &str) -> ResponseTemplate {
    ResponseTemplate::new(200).insert_header("etag", etag).set_body_bytes(gz(text))
}

async fn requests(server: &MockServer, verb: &str) -> Vec<wiremock::Request> {
    server.received_requests().await.unwrap().into_iter().filter(|r| r.method.as_str() == verb).collect()
}

#[tokio::test]
async fn what_the_exclusions_name_is_not_read_and_a_change_of_them_reads_again() {
    let fake = Fake::with("a/\na/node_modules/\na/node_modules/x\na/kept\nrun/\nrun/1\n");
    *fake.ignored.lock().unwrap() = vec!["node_modules".into(), "/share/run".into()];
    let index = index(&fake, None);
    index.sync(target(URL, None), config(None, Rebuild::On));
    refresh(&index).await;
    assert_eq!(fake.asked(), ["", "a"]);
    assert_eq!(lines(&index), "a/\na/kept\n");

    *fake.ignored.lock().unwrap() = Vec::new();
    index.reconfigured();
    refresh(&index).await;
    assert_eq!(lines(&index), "a/\na/node_modules/\nrun/\na/kept\na/node_modules/x\nrun/1\n");
}

#[test]
fn a_file_which_two_places_reach_is_found_once() {
    let index = index(&Fake::with(""), None);
    let place = |id: &str, url: &str| Target { id: id.into(), url: url.into(), held: false, share: None };
    // the host, and one of its shares as a place of its own
    index.sync(vec![place("host", "smb://nas/"), place("share", "smb://nas/%E5%85%B1%E6%9C%89/")], config(None, Rebuild::On));
    for (id, text) in [("host", "共有/\n共有/a.txt\n共有/later.txt\nother/\nother/a.txt\n"), ("share", "a.txt\n")] {
        index.lock().places.get_mut(id).unwrap().entries = Arc::new(Entries::parse(text));
    }
    let hits = |words: &[&str]| {
        let label = |id: &str, label: &str| Label { id: id.into(), label: label.into() };
        let req = SearchRequest { words: words.iter().map(|w| w.to_string()).collect(), dirs_only: false, anchors: Vec::new(), places: vec![label("host", "Server"), label("share", "Notes")], exclude: Vec::new(), limit: 10 };
        let mut out: Vec<String> = index.search(&req, &AtomicBool::new(false)).hits.iter().map(|h| format!("{} {}", h.place, h.path)).collect();
        out.sort();
        out
    };
    // what the share does not have yet stays found through the host
    assert_eq!(hits(&["txt"]), ["host other/a.txt", "host 共有/later.txt", "share a.txt"]);
    // the words match only the way through the host
    assert_eq!(hits(&["server", "a.txt"]), ["host other/a.txt", "host 共有/a.txt"]);
}

#[test]
fn a_place_is_within_another_by_whole_names() {
    assert_eq!(path_within("smb://nas/", "smb://nas/share/").as_deref(), Some("share/"));
    assert_eq!(path_within("/mnt/nas", "/mnt/nas/a%20b").as_deref(), Some("a%20b/"));
    assert_eq!(path_within("/mnt/nas", "/mnt/nas2"), None);
    assert_eq!(path_within("smb://nas/share/", "smb://nas/share/"), None);
    assert_eq!(path_within("smb://nas/share/", "smb://nas/"), None);
}

#[test]
fn what_a_folder_looks_like_is_all_which_is_in_it() {
    let entry = |name: &str, size: u64, modified: i64| DavEntry {
        name: name.into(),
        path: name.into(),
        kind: Kind::File,
        size: Some(size),
        modified: Some(modified),
        hidden: name.starts_with('.'),
        mime: None,
        etag: None,
    };
    let one = split(&[entry("a", 1, 1), entry(".b", 2, 2)]);
    assert_eq!(one.stamp, split(&[entry(".b", 2, 2), entry("a", 1, 1)]).stamp);
    assert_eq!(one.files, ["a"]);
    for other in [[entry("a", 1, 1), entry(".b", 2, 3)], [entry("a", 9, 1), entry(".b", 2, 2)], [entry("c", 1, 1), entry(".b", 2, 2)]] {
        assert_ne!(one.stamp, split(&other).stamp);
    }
}

#[test]
fn the_exclusions_which_name_a_place_do_not_empty_it() {
    let patterns = vec!["/run".to_string(), "node_modules".to_string()];
    let mount = "/run/user/1000/gvfs";
    let inside = ignore_inside(&patterns, base_of(mount));
    assert!(!skips(&inside, mount, "share/file"));
    assert!(skips(&inside, mount, "share/node_modules"));
    assert_eq!(base_of("sftp://me@host:22/home/me/"), "/home/me/");
    let server = ignore_inside(&["/proc".to_string()], base_of("sftp://host/"));
    assert!(skips(&server, base_of("sftp://host/"), "proc"));
}

#[tokio::test]
async fn everything_beyond_the_old_limits_is_searched() {
    let text: String = (0..600).map(|d| format!("d{d:03}/\n{}", (0..10).map(|f| format!("d{d:03}/f{f}\n")).collect::<String>())).collect();
    let fake = Fake::with(&text);
    let index = index(&fake, None);
    index.sync(target(URL, None), config(None, Rebuild::On));
    refresh(&index).await;
    assert_eq!(fake.asked().len(), 601);
    assert_eq!(index.lock().places["x"].entries.files.len(), 6000);
    assert_eq!(paths(&found(&index, &["d599/f9"])), ["d599/f9"]);
    let many = found(&index, &["nas", "f1"]);
    assert_eq!((many.hits.len(), many.more), (10, true));
    assert_eq!(index.status(), Status::default());
}

#[tokio::test]
async fn it_is_made_again_only_as_the_setting_says() {
    let fake = Fake::with(TREE);
    let index = index(&fake, None);
    index.sync(target(URL, None), config(None, Rebuild::Off));
    assert!(!index.refresh(None));
    assert!(fake.asked().is_empty());

    index.sync(target(URL, None), config(None, Rebuild::Battery));
    fake.saving.store(true, Ordering::SeqCst);
    refresh(&index).await;
    assert!(fake.asked().is_empty());

    fake.saving.store(false, Ordering::SeqCst);
    refresh(&index).await;
    assert_eq!(fake.asked(), ["", "a", "b"]);
    assert_eq!(lines(&index), "a/\nb/\na/1.txt\nb/2.txt\ntop.txt\n");

    // current for a while: opening the jump again does not walk
    refresh(&index).await;
    assert!(fake.asked().is_empty());
    age(&index);
    refresh(&index).await;
    assert_eq!(fake.asked().len(), 3);
}

#[tokio::test]
async fn a_limited_walk_keeps_what_it_did_not_look_at() {
    let fake = Fake::with(TREE);
    let mut index = index(&fake, None);
    index.sync(target(URL, None), config(None, Rebuild::On));
    refresh(&index).await;

    fake.set("a/\na/new.txt\nb/\nb/unseen.txt\n");
    index.limits.folders = Some(2);
    age(&index);
    refresh(&index).await;
    assert_eq!(lines(&index), "a/\nb/\na/new.txt\nb/2.txt\n");
    assert_eq!(index.status().partial, ["x"]);
}

#[tokio::test]
async fn failures_drop_or_keep_what_was_known() {
    let fake = Fake::with(TREE);
    let index = index(&fake, None);
    index.sync(target(URL, None), config(None, Rebuild::On));

    // a first walk which breaks shows nothing
    fake.fail("b", "offline");
    refresh(&index).await;
    assert_eq!(lines(&index), "");

    fake.recover();
    age(&index);
    refresh(&index).await;
    let all = lines(&index);

    // for now only: kept
    fake.fail("a", "io");
    age(&index);
    refresh(&index).await;
    assert_eq!(lines(&index), all);

    fake.recover();
    fake.fail("a", "denied");
    age(&index);
    refresh(&index).await;
    assert_eq!(lines(&index), "b/\nb/2.txt\ntop.txt\n");

    fake.fail("", "offline");
    age(&index);
    refresh(&index).await;
    assert_eq!(lines(&index), "b/\nb/2.txt\ntop.txt\n");
}

#[tokio::test]
async fn a_walk_which_stopped_goes_on_later() {
    let tmp = tempfile::tempdir().unwrap();
    let fake = Fake::with(TREE);
    let mut first = index(&fake, Some(tmp.path()));
    first.limits.resume = true;
    first.sync(target(URL, None), config(None, Rebuild::On));
    fake.fail("b", "offline");
    refresh(&first).await;
    assert_eq!(fake.asked(), ["", "a", "b"]);

    // also after the app was closed
    fake.recover();
    let mut next = index(&fake, Some(tmp.path()));
    next.limits.resume = true;
    assert!(next.sync(target(URL, None), config(None, Rebuild::On)));
    next.run().await;
    assert_eq!(fake.asked(), ["b"]);
    assert_eq!(lines(&next), "a/\nb/\na/1.txt\nb/2.txt\ntop.txt\n");
}

#[tokio::test]
async fn what_was_saved_is_searched_at_the_next_start() {
    let tmp = tempfile::tempdir().unwrap();
    let fake = Fake::with(TREE);
    let first = index(&fake, Some(tmp.path()));
    first.sync(target(URL, None), config(None, Rebuild::On));
    refresh(&first).await;
    fake.asked();
    // they hold file names: for the current user only
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for entry in std::fs::read_dir(tmp.path()).unwrap() {
            assert_eq!(entry.unwrap().metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    let next = index(&fake, Some(tmp.path()));
    next.sync(target(URL, None), config(None, Rebuild::On));
    assert_eq!(paths(&found(&next, &["2.txt"])), ["b/2.txt"]);
    refresh(&next).await;
    assert!(fake.asked().is_empty());

    // another address: what was kept is of the old one
    next.sync(target("smb://other/share/", None), config(None, Rebuild::On));
    assert_eq!(lines(&next), "");
    next.sync(Vec::new(), config(None, Rebuild::On));
    assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 0);
}

#[tokio::test]
async fn an_opened_folder_is_so_at_once() {
    let entry = |name: &str, path: &str, kind: Kind, hidden: bool| DavEntry { name: name.into(), path: path.into(), kind, size: None, modified: None, hidden, mime: None, etag: None };
    let fake = Fake::with(TREE);
    let index = index(&fake, None);
    index.sync(target(URL, None), config(None, Rebuild::On));
    refresh(&index).await;
    index.opened("x", URL, "a", &[entry("new", "a/new", Kind::Dir, false), entry("h", "a/h", Kind::File, true), entry(".d", "a/.d", Kind::File, false)]);
    assert_eq!(lines(&index), "a/\na/new/\nb/\nb/2.txt\ntop.txt\n");
    // a folder which the index leaves out stays out
    index.opened("x", URL, ".git", &[entry("config", ".git/config", Kind::File, false)]);
    index.opened("x", "smb://other/", "b", &[]);
    assert_eq!(lines(&index), "a/\na/new/\nb/\nb/2.txt\ntop.txt\n");
}

#[tokio::test]
async fn the_share_is_received_from_the_server() {
    let server = MockServer::start().await;
    let share = "/pinohub/api/share-index";
    Mock::given(method("GET")).and(path(share)).and(header("if-none-match", "\"1\"")).respond_with(ResponseTemplate::new(304)).mount(&server).await;
    Mock::given(method("GET")).and(path(share)).respond_with(list_of("\"1\"", "public/\npublic/a.txt\nother.txt\n")).mount(&server).await;
    let fake = Fake::with(TREE);
    let index = index(&fake, None);
    index.sync(target("smb://host/pinohub-share/public/", Some("public")), config(Some(&server), Rebuild::Off));
    refresh(&index).await;
    assert_eq!(lines(&index), "a.txt\n");
    refresh(&index).await;
    assert_eq!(lines(&index), "a.txt\n");
    assert_eq!(requests(&server, "GET").await.len(), 2);
    assert!(fake.asked().is_empty());

    // what was received stays while the server cannot give it
    server.reset().await;
    Mock::given(method("GET")).respond_with(ResponseTemplate::new(503)).mount(&server).await;
    index.sync(target("smb://host/pinohub-share/public/", Some("public")), config(Some(&server), Rebuild::On));
    age(&index);
    refresh(&index).await;
    assert_eq!(lines(&index), "a.txt\n");
    assert!(fake.asked().is_empty());
}

#[tokio::test]
async fn without_the_servers_list_the_share_is_walked() {
    let server = MockServer::start().await;
    let fake = Fake::with(TREE);
    let index = index(&fake, None);
    index.sync(target("smb://host/pinohub-share/", Some("")), config(Some(&server), Rebuild::On));
    refresh(&index).await;
    assert_eq!(fake.asked().len(), 3);
    // the share is not kept by the devices: the server has it
    assert!(requests(&server, "PUT").await.is_empty());
}

#[tokio::test]
async fn a_whole_walk_is_kept_on_the_server_for_the_other_devices() {
    let server = MockServer::start().await;
    let kept = format!("/pinohub/api/indexes/{}", remote::key_of(URL).unwrap());
    Mock::given(method("PUT")).and(path(kept.as_str())).respond_with(ResponseTemplate::new(200)).mount(&server).await;
    let fake = Fake::with(TREE);
    let mut index = index(&fake, None);
    index.sync(target(URL, None), config(Some(&server), Rebuild::On));
    refresh(&index).await;
    let sent = requests(&server, "PUT").await;
    assert_eq!(sent.len(), 1);
    assert!(sent[0].url.query().unwrap().starts_with("age_ms="));
    let mut body = String::new();
    GzDecoder::new(&sent[0].body[..]).read_to_string(&mut body).unwrap();
    assert_eq!(body, lines(&index));

    // a part is not sent
    index.limits.folders = Some(1);
    age(&index);
    refresh(&index).await;
    assert_eq!(requests(&server, "PUT").await.len(), 1);
}

#[tokio::test]
async fn a_newer_result_of_another_device_is_used() {
    let server = MockServer::start().await;
    let kept = format!("/pinohub/api/indexes/{}", remote::key_of(URL).unwrap());
    Mock::given(method("GET")).and(path(kept.as_str())).respond_with(list_of("\"1\"", "from-pc.txt\n").insert_header("pinohub-index-age-ms", "1000")).mount(&server).await;
    let fake = Fake::with(TREE);
    let index = index(&fake, None);
    index.sync(target(URL, None), config(Some(&server), Rebuild::On));
    refresh(&index).await;
    assert_eq!(lines(&index), "from-pc.txt\n");
    assert!(fake.asked().is_empty());

    // one older than what this device has is not
    server.reset().await;
    Mock::given(method("GET")).and(path(kept.as_str())).respond_with(list_of("\"2\"", "old.txt\n").insert_header("pinohub-index-age-ms", "3600000")).mount(&server).await;
    refresh(&index).await;
    assert_eq!(lines(&index), "from-pc.txt\n");
}

#[tokio::test]
async fn what_is_not_searched_any_more_is_removed_from_the_server() {
    let server = MockServer::start().await;
    let kept = format!("/pinohub/api/indexes/{}", remote::key_of(URL).unwrap());
    Mock::given(method("DELETE")).and(path(kept.as_str())).respond_with(ResponseTemplate::new(204)).mount(&server).await;
    let tmp = tempfile::tempdir().unwrap();
    let fake = Fake::with(TREE);
    let first = index(&fake, Some(tmp.path()));
    first.sync(Vec::new(), config(None, Rebuild::On));
    if first.unshare(URL) {
        first.run().await;
    }
    assert!(requests(&server, "DELETE").await.is_empty());

    // later, with a connection
    let next = index(&fake, Some(tmp.path()));
    next.sync(Vec::new(), config(Some(&server), Rebuild::On));
    refresh(&next).await;
    refresh(&next).await;
    assert_eq!(requests(&server, "DELETE").await.len(), 1);
}
