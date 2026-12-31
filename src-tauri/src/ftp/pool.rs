//! FTP の接続（つなぐ・ログイン・FTPS の確認・再利用）。
//!
//! FTP は、1 本の制御接続で、同時に 1 つの操作しかできない。一覧を見ている間に大きなファイルを送れるように、
//! 置き場所ごとに、同時に 3 本まで（サーバーの接続数の上限に当たりにくい数）の接続を貸し出す（`Lease`）。
//! 使い終えて問題がなかった接続は、置いておいて次に使う（古くなっていたら `NOOP` で確認し、だめなら捨てる）。
//! 途中で失敗した・中止した接続は、状態が分からないので、返さずに捨てる。

use super::tls::{self, Seen, SeenSlot};
use crate::fs::{FsError, FsResult};
use crate::webdav::commands::Conns;
use crate::webdav::pin::{fingerprint_of, not_after, to_hex, Fingerprint, Probe, CERT_CHANGED, CERT_EXPIRED, CERT_UNTRUSTED};
use crate::webdav::url::parse_any;
use percent_encoding::percent_decode_str;
use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use suppaftp::tokio::{AsyncRustlsConnector, AsyncRustlsFtpStream};
use suppaftp::types::FileType;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub type Ftp = AsyncRustlsFtpStream;

/// つなぎ始めてから、ログインまでの上限
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// 置き場所ごとに、同時に持つ接続の数
const MAX_CONNS: usize = 3;
/// これより長く置いた接続は、使う前に `NOOP` で確認する
const STALE: Duration = Duration::from_secs(5);

/// つないだ 1 本
pub struct Conn {
    /// 制御接続（操作のあいだ、ロックする）
    pub ftp: tokio::sync::Mutex<Ftp>,
    /// サーバーの絶対パスの根（`/pub`。いちばん上は空文字）
    pub root: String,
    /// `MLSD`・`MLST` を使えるか（使えれば、一覧が機械的に読める）
    pub mlst: bool,
    /// 状態が分からなくなった（返さずに捨てる）
    pub broken: AtomicBool,
}

struct PlacePool {
    /// 接続先（正規の形）。置き場所の接続先が変わったら、別の入れ物にする
    base: String,
    idle: Mutex<Vec<(Arc<Conn>, Instant)>>,
    sem: Arc<Semaphore>,
}

impl PlacePool {
    fn new(base: &str) -> Self {
        Self { base: base.to_string(), idle: Mutex::new(Vec::new()), sem: Arc::new(Semaphore::new(MAX_CONNS)) }
    }
}

/// 置き場所ごとの接続の入れ物
#[derive(Default)]
pub struct Pool {
    places: Mutex<HashMap<String, Arc<PlacePool>>>,
}

impl Pool {
    fn place(&self, id: &str, base: &str) -> Arc<PlacePool> {
        let mut map = self.places.lock().unwrap();
        let slot = map.entry(id.to_string()).or_insert_with(|| Arc::new(PlacePool::new(base)));
        if slot.base != base {
            *slot = Arc::new(PlacePool::new(base));
        }
        slot.clone()
    }

    /// 置いてある接続の数（試験用）
    #[cfg(test)]
    pub fn idle_count(&self, id: &str, base: &str) -> usize {
        self.place(id, base).idle.lock().unwrap().len()
    }
}

/// 貸し出した接続。`release` で返す。返さずに落とすと、その接続は捨てる（貸し出し枠は空く）
pub struct Lease {
    pub conn: Arc<Conn>,
    pool: Arc<PlacePool>,
    _permit: OwnedSemaphorePermit,
}

impl Lease {
    /// 問題なく使い終えた接続を、置いておく
    pub fn release(self) {
        if !self.conn.broken.load(Ordering::Relaxed) {
            self.pool.idle.lock().unwrap().push((self.conn.clone(), Instant::now()));
        }
    }
}

fn io_failure(e: impl std::fmt::Display) -> FsError {
    FsError::new("io", e.to_string())
}

/// 接続が生きているか（`NOOP` が通るか）
async fn alive(c: &Conn) -> bool {
    let mut ftp = c.ftp.lock().await;
    tokio::time::timeout(Duration::from_secs(5), ftp.noop()).await.is_ok_and(|r| r.is_ok())
}

/// 接続を 1 本借りる。`fresh` が真なら、置いてある接続は使わず、新しくつなぐ
pub async fn lease(conns: &Conns, place: &str, base: &str, fresh: bool) -> FsResult<Lease> {
    let url = parse_any(base)?;
    if !matches!(url.scheme(), "ftp" | "ftps") {
        return Err(FsError::new("invalid", "ftp:// か ftps:// の接続先ではありません"));
    }
    let pool = conns.ftp.place(place, url.as_str());
    let permit = pool.sem.clone().acquire_owned().await.map_err(io_failure)?;
    if !fresh {
        loop {
            let candidate = pool.idle.lock().unwrap().pop();
            let Some((conn, since)) = candidate else { break };
            if since.elapsed() < STALE || alive(&conn).await {
                return Ok(Lease { conn, pool, _permit: permit });
            }
        }
    }
    let conn = Arc::new(open(conns, place, &url).await?);
    Ok(Lease { conn, pool, _permit: permit })
}

/// 接続を使って操作する。切れていた（`offline`）ら、つなぎ直して 1 回だけやり直す。
/// 失敗のあとの接続は、サーバーの返事が「だめ」だっただけのもの（見つからない・同名がある など）だけ、置いておく
pub async fn with<T, F, Fut>(conns: &Conns, place: &str, base: &str, f: F) -> FsResult<T>
where
    F: Fn(Arc<Conn>) -> Fut,
    Fut: Future<Output = FsResult<T>>,
{
    let mut fresh = false;
    loop {
        let lease = lease(conns, place, base, fresh).await?;
        match f(lease.conn.clone()).await {
            Ok(v) => {
                lease.release();
                return Ok(v);
            }
            Err(e) if keeps_connection(&e) => {
                lease.release();
                return Err(e);
            }
            Err(e) if e.code == "offline" && !fresh => {
                drop(lease);
                fresh = true;
            }
            Err(e) => return Err(e),
        }
    }
}

/// サーバーの「だめ」の返事で、接続は使い続けてよいもの
fn keeps_connection(e: &FsError) -> bool {
    matches!(e.code, "not_found" | "exists" | "denied" | "invalid" | "precondition" | "not_dir" | "is_dir" | "not_empty" | "same_path" | "into_self" | "unsupported" | "too_large" | "no_space" | "partial")
}

fn bare_host(url: &reqwest::Url) -> FsResult<String> {
    Ok(url.host_str().ok_or_else(|| FsError::new("invalid", "URL にホスト名がありません"))?.trim_start_matches('[').trim_end_matches(']').to_string())
}

/// FTPS の握手の失敗を、固定の話に直す。示された証明書が検証を通らなかったときだけ
fn tls_failure(seen: &SeenSlot, want: Option<Fingerprint>, e: impl std::fmt::Display) -> FsError {
    if let Some(Seen { der, ok: false, expired }) = seen.lock().unwrap().clone() {
        return match want {
            Some(w) if fingerprint_of(&der) != w => FsError::new("cert_changed", CERT_CHANGED),
            _ if expired => FsError::new("cert_expired", CERT_EXPIRED),
            _ => FsError::new("tls", CERT_UNTRUSTED),
        };
    }
    FsError::new("offline", format!("TLS で接続できません: {e}"))
}

/// Names on the server are bytes. Those that are not UTF-8 are carried as the marks of `fs::name`, so that a command
/// names the same file as the listing (the default decoding replaces them with U+FFFD, which names another file)
#[derive(Debug)]
struct RawNames;

impl suppaftp::Encoding for RawNames {
    fn decode(&self, bytes: &[u8]) -> String {
        crate::fs::name::from_bytes(bytes)
    }

    fn encode(&self, text: &str) -> std::io::Result<Vec<u8>> {
        crate::fs::name::to_bytes(text).ok_or_else(|| std::io::ErrorKind::InvalidInput.into())
    }
}

/// つないで、（FTPS なら TLS にして）、制御接続を返す。ログインはしない
async fn connect(url: &reqwest::Url, pin: Option<Fingerprint>, seen: &SeenSlot) -> FsResult<Ftp> {
    let host = bare_host(url)?;
    let port = url.port().unwrap_or(21);
    let secure = url.scheme() == "ftps";
    let tcp = tokio::time::timeout(CONNECT_TIMEOUT, Ftp::connect((host.clone(), port)));
    let mut ftp = match tcp.await {
        Err(_) => return Err(FsError::new("offline", "接続がタイムアウトしました")),
        Ok(Err(e)) => return Err(super::ops::err(e)),
        Ok(Ok(f)) => f,
    };
    if secure {
        let config = tls::config(pin, seen.clone())?;
        let connector = AsyncRustlsConnector::from(tokio_rustls::TlsConnector::from(Arc::new(config)));
        ftp = match tokio::time::timeout(CONNECT_TIMEOUT, ftp.into_secure(connector, &host)).await {
            Err(_) => return Err(FsError::new("offline", "TLS の開始がタイムアウトしました")),
            Ok(Err(e)) => return Err(tls_failure(seen, pin, e)),
            Ok(Ok(f)) => f,
        };
    }
    ftp.set_encoding(RawNames).await;
    Ok(ftp)
}

/// サーバーの絶対パスの根（`ftp://h/pub/` → `/pub`）
fn root_of(url: &reqwest::Url) -> String {
    crate::fs::name::from_bytes(&percent_decode_str(url.path()).collect::<Vec<u8>>()).trim_end_matches('/').to_string()
}

/// 新しくつなぐ（ログインまで）
async fn open(conns: &Conns, place: &str, url: &reqwest::Url) -> FsResult<Conn> {
    let creds = conns.creds.clone();
    let (p, u) = (place.to_string(), url.clone());
    // キーチェーンへの問い合わせは待つことがあるので、別のスレッドで行う
    let auth = tokio::task::spawn_blocking(move || creds.for_base(&p, &u)).await.map_err(io_failure)??;
    let pin = conns.pins.for_base(place, url);
    let seen: SeenSlot = Arc::default();
    let mut ftp = connect(url, pin, &seen).await?;
    // 資格情報が無ければ、匿名（anonymous）で入る
    let (user, pass) = auth.unwrap_or_else(|| ("anonymous".into(), "anonymous@".into()));
    match tokio::time::timeout(CONNECT_TIMEOUT, ftp.login(user.as_str(), pass.as_str())).await {
        Err(_) => return Err(FsError::new("offline", "ログインがタイムアウトしました")),
        Ok(Err(e)) => {
            let fe = super::ops::err(e);
            return Err(if fe.code == "auth" { FsError::new("auth", "認証できませんでした。ユーザー名とパスワードを確認してください") } else { fe });
        }
        Ok(Ok(())) => {}
    }
    // 中身はそのまま（バイナリ）で送る。ファイル名は UTF-8。NAT の内側のサーバーが、内側のアドレスを返してきても、つないだ先へつなぐ
    ftp.transfer_type(FileType::Binary).await.map_err(super::ops::err)?;
    let _ = ftp.opts("UTF8", Some("ON")).await;
    ftp.set_passive_nat_workaround(true);
    // FEAT の返事が 1 行だけ（`211 No features`）のサーバーでは、suppaftp が続きの行を待ち続けるので、時間で見切る（どちらにしろ、MLST は無い）
    let features = tokio::time::timeout(Duration::from_secs(3), ftp.feat()).await;
    let mlst = matches!(features, Ok(Ok(f)) if f.keys().any(|k| k.eq_ignore_ascii_case("MLST")));
    Ok(Conn { ftp: tokio::sync::Mutex::new(ftp), root: root_of(url), mlst, broken: AtomicBool::new(false) })
}

/// FTPS の証明書を確認する。通常の確認で通れば `trusted`。通らなければ、示された証明書の指紋を返す
/// （握手のあとは、ログインしない。パスワードも送らない）
pub async fn probe(base: &str) -> FsResult<Probe> {
    let url = parse_any(base)?;
    if url.scheme() != "ftps" {
        return Err(FsError::new("invalid", "証明書を確認できるのは ftps:// の接続先のみです"));
    }
    let seen: SeenSlot = Arc::default();
    match connect(&url, None, &seen).await {
        Ok(_) => Ok(Probe { trusted: true, fingerprint: None, not_after: None }),
        Err(e) if matches!(e.code, "tls" | "cert_expired") => {
            let seen = seen.lock().unwrap().clone();
            match seen {
                Some(Seen { der, .. }) => Ok(Probe { trusted: false, fingerprint: Some(to_hex(&fingerprint_of(&der))), not_after: not_after(&der) }),
                None => Err(e),
            }
        }
        Err(e) => Err(e),
    }
}
