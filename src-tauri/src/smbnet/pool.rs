//! SMB の接続（つなぐ・共有へつなぐ・再利用）。

use crate::fs::{FsError, FsResult};
use crate::webdav::commands::Conns;
use crate::webdav::url::parse_any;
use percent_encoding::percent_decode_str;
use smbrs::{Client, ClientConfig, UncPath};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// 共有へつなぐ（認証まで）の上限
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// つないだ 1 つの置き場所
pub struct Conn {
    /// 接続先（正規の形）。置き場所の接続先が変わったら、使い回さない
    base: String,
    pub host: String,
    port: u16,
    /// 接続先が指す場所（段ごと。`[共有名, フォルダ…]`。共有名が無ければ空）
    pub root: Vec<String>,
    pub client: Client,
    user: String,
    pass: String,
    guest: bool,
    /// つないだ共有（小文字）
    shares: tokio::sync::Mutex<HashSet<String>>,
    /// 共有の一覧のための接続（IPC$）をしたか
    ipc: tokio::sync::Mutex<bool>,
    /// サーバーの中のコピー（server-side copy）が、同じ共有の中で使えなかった（この接続では、もう試さない）
    pub srv_copy_off_same: AtomicBool,
    /// 同じく、共有をまたいで使えなかった
    pub srv_copy_off_cross: AtomicBool,
    /// A job gave up waiting on it. It may have no credits left, so that every request on it would wait for ever
    pub abandoned: AtomicBool,
}

/// 認証の資格情報が無いときの名前
const GUEST: &str = "Guest";

impl Conn {
    fn auth_kind(&self) -> &'static str {
        if self.guest { "guest" } else { "user" }
    }

    /// Whether both are one account on one server. The server can then copy between them for one connection
    pub fn same_login(&self, other: &Conn) -> bool {
        self.host.eq_ignore_ascii_case(&other.host) && self.port == other.port && self.guest == other.guest && self.user.eq_ignore_ascii_case(&other.user)
    }

    /// 共有へつなぐ（つないでいれば何もしない）
    pub async fn connect_share(&self, share: &str) -> FsResult<UncPath> {
        let unc = UncPath::new(&self.host).and_then(|u| u.with_share(share)).map_err(super::ops::err)?;
        let key = share.to_lowercase();
        let mut shares = self.shares.lock().await;
        if !shares.contains(&key) {
            match tokio::time::timeout(CONNECT_TIMEOUT, self.client.share_connect_staged(&unc, &self.user, self.pass.clone())).await {
                Err(_) => return Err(super::ops::stage(&format!("share_connect:timeout:{}", self.auth_kind()), FsError::new("offline", "接続がタイムアウトしました"))),
                Ok(Err((st, e))) => return Err(super::ops::stage(&format!("share_connect:{st}:{}", self.auth_kind()), super::ops::err(e))),
                Ok(Ok(())) => {}
            }
            shares.insert(key);
        }
        Ok(unc)
    }

    /// 共有の一覧を読む前に、IPC$ へつなぐ
    pub async fn connect_ipc(&self) -> FsResult<()> {
        let mut done = self.ipc.lock().await;
        if !*done {
            match tokio::time::timeout(CONNECT_TIMEOUT, self.client.ipc_connect_staged(&self.host, &self.user, self.pass.clone())).await {
                Err(_) => return Err(super::ops::stage(&format!("ipc_connect:timeout:{}", self.auth_kind()), FsError::new("offline", "接続がタイムアウトしました"))),
                Ok(Err((st, e))) => return Err(super::ops::stage(&format!("ipc_connect:{st}:{}", self.auth_kind()), super::ops::err(e))),
                Ok(Ok(())) => {}
            }
            *done = true;
        }
        Ok(())
    }
}

/// 置き場所ごとの、つないだままの接続
#[derive(Default)]
pub struct Pool {
    conns: Mutex<HashMap<String, Arc<Conn>>>,
    /// つなぐ処理は 1 つずつ
    connecting: tokio::sync::Mutex<()>,
}

impl Pool {
    fn cached(&self, place: &str, base: &str) -> Option<Arc<Conn>> {
        self.conns.lock().unwrap().get(place).filter(|c| c.base == base && !c.abandoned.load(Ordering::Relaxed)).cloned()
    }

    fn put(&self, place: &str, conn: Arc<Conn>) {
        self.conns.lock().unwrap().insert(place.to_string(), conn);
    }

    /// 使えなくなった接続を外す（別の接続に替わっていたら外さない）
    pub fn forget(&self, place: &str, conn: &Arc<Conn>) {
        let removed = {
            let mut map = self.conns.lock().unwrap();
            if map.get(place).is_some_and(|c| Arc::ptr_eq(c, conn)) {
                map.remove(place)
            } else {
                None
            }
        };
        if let Some(c) = removed {
            close_in_bg(c);
        }
    }

    /// 置き場所の接続を外す（資格情報が変わったとき）
    pub fn forget_place(&self, place: &str) {
        let removed = self.conns.lock().unwrap().remove(place);
        if let Some(c) = removed {
            close_in_bg(c);
        }
    }
}

fn close_in_bg(conn: Arc<Conn>) {
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(async move {
            let _ = conn.client.close().await;
        });
    }
}

/// 接続先の URL から、ホストと、指している場所（段ごと）を取り出す
pub fn parse_base(base: &str) -> FsResult<(String, Vec<String>)> {
    let url = parse_any(base)?;
    if url.scheme() != "smb" {
        return Err(FsError::new("invalid", "smb:// の接続先ではありません"));
    }
    let host = url.host_str().filter(|h| !h.is_empty()).ok_or_else(|| FsError::new("invalid", "URL にホスト名がありません"))?.trim_start_matches('[').trim_end_matches(']').to_string();
    // Bytes that are not UTF-8 stay bytes (`fs::name`), and are refused when used: SMB cannot name them
    let segs: Vec<String> = url.path_segments().into_iter().flatten().filter(|s| !s.is_empty()).map(|s| crate::fs::name::from_bytes(&percent_decode_str(s).collect::<Vec<u8>>())).collect();
    if segs.iter().any(|s| s == ".." || s == "." || s.contains(['/', '\\', '\0'])) {
        return Err(FsError::new("invalid", "パスが正しくありません"));
    }
    Ok((host, segs))
}

/// 置き場所の接続（つないだものがあれば、それ。無ければ作る。共有へは、使うときにつなぐ）
pub async fn session(conns: &Conns, place: &str, base: &str) -> FsResult<Arc<Conn>> {
    let url = parse_any(base)?;
    if let Some(c) = conns.smbnet.cached(place, url.as_str()) {
        return Ok(c);
    }
    let _one = conns.smbnet.connecting.lock().await;
    if let Some(c) = conns.smbnet.cached(place, url.as_str()) {
        return Ok(c);
    }
    let (host, root) = parse_base(base)?;
    let creds = conns.creds.clone();
    let (p, u) = (place.to_string(), url.clone());
    // キーチェーンへの問い合わせは待つことがあるので、別のスレッドで行う
    let auth = tokio::task::spawn_blocking(move || creds.for_base(&p, &u)).await.map_err(|e| FsError::new("io", e.to_string()))??;
    let guest = auth.is_none();
    let (user, pass) = auth.unwrap_or_else(|| (GUEST.to_string(), String::new()));
    let mut cfg = ClientConfig::default();
    cfg.connection.port = url.port();
    // 資格情報なしのゲスト接続は、サーバーが署名を付けられないので許可する
    cfg.connection.allow_unsigned_guest_access = guest;
    // サーバーが署名を必須としていない場合、非署名の応答も許可する（署名があれば検証する）
    cfg.connection.allow_unsigned_if_not_required = true;
    let conn = Arc::new(new_conn(cfg, url.as_str().to_string(), host, root, user, pass, guest));
    conns.smbnet.put(place, conn.clone());
    Ok(conn)
}

fn new_conn(mut cfg: ClientConfig, base: String, host: String, root: Vec<String>, user: String, pass: String, guest: bool) -> Conn {
    // 読み書きを同時に出す（ops::DEPTH 個 × 1 MiB = 16 クレジットずつ）。他の操作の分も残す
    cfg.connection.credits_backlog = Some(CREDITS);
    Conn {
        base,
        host,
        port: cfg.connection.port.unwrap_or(SMB_PORT),
        root,
        client: Client::new(cfg),
        user,
        pass,
        guest,
        shares: Default::default(),
        ipc: Default::default(),
        srv_copy_off_same: AtomicBool::new(false),
        srv_copy_off_cross: AtomicBool::new(false),
        abandoned: AtomicBool::new(false),
    }
}

/// 接続先にポートが無いときのポート
const SMB_PORT: u16 = 445;

/// サーバーに求めるクレジットの数（同時に出せる要求の量。1 MiB の読み書きで 16）
const CREDITS: u16 = 512;

/// 資格情報を直に渡して接続を作る
#[cfg(test)]
pub fn connect_for_test(base: &str, user: &str, pass: &str) -> FsResult<Conn> {
    let url = parse_any(base)?;
    let (host, root) = parse_base(base)?;
    let mut cfg = ClientConfig::default();
    cfg.connection.port = url.port();
    cfg.connection.allow_unsigned_if_not_required = true;
    Ok(new_conn(cfg, url.as_str().to_string(), host, root, user.to_string(), pass.to_string(), false))
}

/// 接続をやり直すべき失敗（切断・認証失敗・入出力異常）は、壊れた接続をプールから外す
pub(crate) fn should_forget(e: &FsError) -> bool {
    matches!(e.code, "offline" | "auth" | "io")
}

/// 接続を使って操作する。接続が切れていた（`offline`）ら、つなぎ直して 1 回だけやり直す
pub async fn with<T, F, Fut>(conns: &Conns, place: &str, base: &str, f: F) -> FsResult<T>
where
    F: Fn(Arc<Conn>) -> Fut,
    Fut: Future<Output = FsResult<T>>,
{
    let conn = session(conns, place, base).await?;
    match f(conn.clone()).await {
        Err(e) if e.code == "offline" => {
            conns.smbnet.forget(place, &conn);
            let again = session(conns, place, base).await?;
            let res = f(again.clone()).await;
            if let Err(ref e2) = res {
                if should_forget(e2) {
                    conns.smbnet.forget(place, &again);
                }
            }
            res
        }
        Err(e) => {
            if should_forget(&e) {
                conns.smbnet.forget(place, &conn);
            }
            Err(e)
        }
        ok => ok,
    }
}
