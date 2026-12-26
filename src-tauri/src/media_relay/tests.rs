use super::*;
use crate::webdav::secret::MemoryStore;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, Respond, ResponseTemplate};

/// Range に応える WebDAV のサーバーの代わり
struct Ranged(Vec<u8>);

impl Respond for Ranged {
    fn respond(&self, request: &wiremock::Request) -> ResponseTemplate {
        let n = self.0.len() as u64;
        match request.headers.get("range").and_then(|v| v.to_str().ok()).and_then(parse_range) {
            Some((a, b)) => {
                let b = b.unwrap_or(n - 1).min(n - 1);
                ResponseTemplate::new(206).insert_header("Content-Range", format!("bytes {a}-{b}/{n}").as_str()).set_body_raw(self.0[a as usize..=b as usize].to_vec(), "video/mp4")
            }
            None => ResponseTemplate::new(200).set_body_raw(self.0.clone(), "video/mp4"),
        }
    }
}

/// 読みの区切りを 2 回以上またぐ大きさ
fn content() -> Vec<u8> {
    (0..(FIRST_PART + PART + 1000)).map(|i| (i % 251) as u8).collect()
}

async fn fixture(file: Vec<u8>) -> (MockServer, Conns, Relay, String) {
    let server = MockServer::start().await;
    Mock::given(method("GET")).respond_with(Ranged(file)).mount(&server).await;
    let (conns, relay, url) = fixture_for(&server);
    (server, conns, relay, url)
}

/// `server` の中の 1 ファイルを開く準備
fn fixture_for(server: &MockServer) -> (Conns, Relay, String) {
    let conns = Conns::new(Arc::new(MemoryStore::default()));
    let enc = |s: &str| percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string();
    let base = format!("{}/dav/", server.uri());
    let inner = format!("{}/{}/{}", enc("p1"), enc(&base), enc("動画 1.mp4"));
    let url = format!("fixdav://localhost/{}?v=1", enc(&inner));
    (conns, Relay::default(), url)
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

fn header_str<'a>(r: &'a reqwest::Response, name: &str) -> Option<&'a str> {
    r.headers().get(name).and_then(|v| v.to_str().ok())
}

#[tokio::test]
async fn a_video_is_read_in_parts_and_any_range_of_it_is_answered() {
    let file = content();
    let n = file.len();
    let (_s, conns, relay, url) = fixture(file.clone()).await;
    let local = relay.open(&conns, &url).await.unwrap();
    assert!(local.starts_with("http://127.0.0.1:"), "{local}");

    let r = client().get(&local).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(header_str(&r, "content-length"), Some(n.to_string().as_str()));
    assert_eq!(header_str(&r, "content-type"), Some("video/mp4"));
    assert_eq!(header_str(&r, "cache-control"), Some("no-store"));
    // ほかのサイトが読める応答にしない
    assert_eq!(header_str(&r, "access-control-allow-origin"), None);
    assert!(r.bytes().await.unwrap() == file);

    let r = client().get(&local).header("Range", "bytes=100-").send().await.unwrap();
    assert_eq!(r.status(), 206);
    assert_eq!(header_str(&r, "content-range"), Some(format!("bytes 100-{}/{n}", n - 1).as_str()));
    assert!(r.bytes().await.unwrap() == file[100..]);

    let r = client().get(&local).header("Range", "bytes=5-9").send().await.unwrap();
    assert_eq!((r.status().as_u16(), r.bytes().await.unwrap().as_ref()), (206, &file[5..=9]));

    let r = client().head(&local).send().await.unwrap();
    assert_eq!((r.status().as_u16(), header_str(&r, "content-length")), (200, Some(n.to_string().as_str())));
}

#[tokio::test]
async fn only_the_open_file_is_readable_and_only_by_its_address() {
    let (s, conns, relay, url) = fixture(content()).await;
    let local = relay.open(&conns, &url).await.unwrap();
    let (root, token) = local.rsplit_once('/').unwrap();
    assert_eq!(token.len(), 32);
    // 同じファイルでも、開くたびに別の URL
    assert_ne!(relay.open(&conns, &url).await.unwrap(), local);

    let get = |u: String| async move { client().get(u).header("Range", "bytes=0-0").send().await.unwrap().status().as_u16() };
    assert_eq!(get(local.clone()).await, 206);
    assert_eq!(get(format!("{root}/{}", "0".repeat(32))).await, 404);
    assert_eq!(get(format!("{root}/")).await, 404);
    // 別の名前で届いた要求（DNS リバインディング）には答えない
    let before = s.received_requests().await.unwrap().len();
    let r = client().get(&local).header("Host", "evil.example").send().await.unwrap();
    assert_eq!(r.status(), 403);
    assert_eq!(client().post(&local).send().await.unwrap().status(), 405);
    assert_eq!(s.received_requests().await.unwrap().len(), before);

    relay.close(&local);
    assert_eq!(get(local).await, 404);
}

/// 最初の区切りには答え、続きには異常な答えを返すサーバーの代わり
struct Breaks {
    file: Ranged,
    later: ResponseTemplate,
}

impl Respond for Breaks {
    fn respond(&self, request: &wiremock::Request) -> ResponseTemplate {
        match request.headers.get("range").and_then(|v| v.to_str().ok()).and_then(parse_range) {
            Some((a, _)) if a >= FIRST_PART => self.later.clone(),
            _ => self.file.respond(request),
        }
    }
}

#[tokio::test]
async fn a_later_part_that_cannot_be_used_does_not_end_as_a_success() {
    let n = content().len();
    let failed = ResponseTemplate::new(500);
    // 頼んだ位置とは別の場所からの答え
    let shifted = ResponseTemplate::new(206).insert_header("Content-Range", format!("bytes 0-99/{n}").as_str()).set_body_raw(vec![0; 100], "video/mp4");
    for later in [failed, shifted] {
        let server = MockServer::start().await;
        Mock::given(method("GET")).respond_with(Breaks { file: Ranged(content()), later }).mount(&server).await;
        let (conns, relay, url) = fixture_for(&server);
        let local = relay.open(&conns, &url).await.unwrap();
        let r = client().get(&local).send().await.unwrap();
        assert_eq!(header_str(&r, "content-length"), Some(n.to_string().as_str()));
        assert!(r.bytes().await.is_err());
    }
}

#[tokio::test]
async fn closing_while_sending_stops_the_reading() {
    // 送り先が読まなければ、ソケットのバッファが埋まったところで読みが止まる。そうなるまで大きいファイルにする
    let parts = 16;
    let (s, conns, relay, url) = fixture(vec![1; (FIRST_PART + parts * PART) as usize]).await;
    let local = relay.open(&conns, &url).await.unwrap();
    let mut r = client().get(&local).send().await.unwrap();
    assert!(r.chunk().await.unwrap().is_some());
    relay.close(&local);
    let rest = async {
        while r.chunk().await?.is_some() {}
        Ok::<_, reqwest::Error>(())
    };
    assert!(rest.await.is_err(), "告げた長さまで送らずに終わる");
    assert!((s.received_requests().await.unwrap().len() as u64) < parts);
}

#[tokio::test]
async fn only_fixdav_urls_are_opened() {
    let (_s, conns, relay, _url) = fixture(vec![1]).await;
    for url in ["http://example.com/a.mp4", "asset://localhost/etc/passwd", "fixdav://localhostx/a", "fixdav://other/a"] {
        assert_eq!(relay.open(&conns, url).await.unwrap_err().code, "invalid", "{url}");
    }
}
