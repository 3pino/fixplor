//! WebDAV の Tauri コマンド（`dav_*`）。画面（`src/lib/fs/webdav.ts`）が呼ぶ。
//! 置き場所は、呼ぶたびに `base`（接続先の URL）で受ける（接続の状態は持たない）。

use super::pin::{pinned_client, probe, Fingerprint, PinInfo, Pins, Probe};
use super::secret::{CredInfo, CredSecret, Creds, Migrated, SecretStore};
use super::{build_client, Dav, DavEntry, Progress};
use crate::fs::{FsError, FsResult};
use crate::work::{Operation, Operations};
use bytes::Bytes;
use futures_util::future::{abortable, pending, select, AbortHandle, BoxFuture, Either, FutureExt, Shared};
use serde::Serialize;
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, State};
use tauri_plugin_update_restart::WorkKind;

/// 進み具合や中止の対象になる、動いている操作（画面が付けた job の名前）
#[derive(Default)]
pub struct Jobs {
    handles: Mutex<HashMap<String, AbortHandle>>,
    /// 更新のための終了は、job の名前の有無に関係なく中止する
    work: Operations,
}

impl Jobs {
    pub fn with_work(self, work: Operations) -> Self {
        Self { work, ..self }
    }
    /// 更新のために中断する作業（ネットワークの場所の操作）を始める
    pub fn start_work(&self, kind: WorkKind) -> FsResult<Operation> {
        self.work.start(kind)
    }
    pub fn add(&self, id: &str, h: AbortHandle) {
        self.handles.lock().unwrap().insert(id.to_string(), h);
    }
    pub fn done(&self, id: &str) {
        self.handles.lock().unwrap().remove(id);
    }
    /// 中止する。動いていなければ false
    pub fn cancel(&self, id: &str) -> bool {
        match self.handles.lock().unwrap().remove(id) {
            Some(h) => {
                h.abort();
                true
            }
            None => false,
        }
    }
    /// 動いている操作の数（試験用）
    pub fn len(&self) -> usize {
        self.handles.lock().unwrap().len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// job の名前があれば、中止できる形で動かす。中止されたら `aborted`（部品の約束と同じ名前）。
/// 更新のための終了でも中止する
pub async fn run_job<T>(jobs: &Jobs, job: Option<&str>, fut: impl Future<Output = FsResult<T>>) -> FsResult<T> {
    let stopped = jobs.work.stopped();
    let fut = async move {
        match select(Box::pin(stopped), Box::pin(fut)).await {
            Either::Left(_) => Err(aborted()),
            Either::Right((r, _)) => r,
        }
    };
    let Some(id) = job else { return fut.await };
    let (fut, handle) = abortable(fut);
    jobs.add(id, handle);
    let r = fut.await;
    jobs.done(id);
    r.unwrap_or_else(|_| Err(FsError::new("aborted", "中止しました")))
}

/// Becomes ready when the job is cancelled. Unlike `run_job`, the work is not dropped: it stops by itself and cleans up what it wrote.
pub type Stop = Shared<BoxFuture<'static, ()>>;

pub fn aborted() -> FsError {
    FsError::new("aborted", "中止しました")
}

/// The stop signal of a job. The caller removes the job with `Jobs::done`. Without a job name it fires only when
/// the app is about to quit for an update
pub fn stop_signal(jobs: &Jobs, job: Option<&str>) -> Stop {
    let (wait, handle) = abortable(pending::<()>());
    if let Some(id) = job {
        jobs.add(id, handle);
    }
    select(wait, Box::pin(jobs.work.stopped())).map(|_| ()).boxed().shared()
}

#[cfg(test)]
pub fn never() -> Stop {
    stop_signal(&Jobs::default(), None)
}

/// Passes chunks on until the job is cancelled. The reader then sees a short stream, and discards its unfinished file
pub fn until_stopped(mut stop: Stop, mut rx: tokio::sync::mpsc::Receiver<Bytes>) -> tokio::sync::mpsc::Receiver<Bytes> {
    let (tx, out) = tokio::sync::mpsc::channel::<Bytes>(1);
    tokio::spawn(async move {
        loop {
            let chunk = match select(&mut stop, Box::pin(rx.recv())).await {
                Either::Right((Some(chunk), _)) => chunk,
                _ => return,
            };
            match select(&mut stop, Box::pin(tx.send(chunk))).await {
                Either::Right((Ok(()), _)) => {}
                _ => return,
            }
        }
    });
    out
}

/// How long cancelled work may take to clean up (a dead connection must not keep the screen waiting)
const CLEAN_UP: std::time::Duration = std::time::Duration::from_secs(20);

/// Waits for work that stops by itself. When it was cancelled, any failure is reported as `aborted`; work that had already finished stays a success
pub async fn settle<T>(stop: Stop, work: impl Future<Output = FsResult<T>>) -> FsResult<T> {
    match select(stop, Box::pin(work)).await {
        Either::Right((r, _)) => r,
        Either::Left((_, work)) => match tokio::time::timeout(CLEAN_UP, work).await {
            Ok(Ok(v)) => Ok(v),
            _ => Err(aborted()),
        },
    }
}

/// Runs one transfer inside a place (move, copy) as a job that can be cancelled
pub async fn run_stoppable<T, Fut: Future<Output = FsResult<T>>>(jobs: &Jobs, job: Option<&str>, work: impl FnOnce(Stop) -> Fut) -> FsResult<T> {
    let stop = stop_signal(jobs, job);
    let r = settle(stop.clone(), work(stop)).await;
    if let Some(id) = job {
        jobs.done(id);
    }
    r
}

/// 通信の入れ物と資格情報（アプリで 1 つ。複製は安い）
#[derive(Clone)]
pub struct Conns {
    pub http: reqwest::Client,
    pub creds: Arc<Creds>,
    /// 証明書の固定（置き場所ごと）
    pub pins: Arc<Pins>,
    /// 固定のある置き場所の入れ物（置き場所と指紋ごと。つないだままの接続を使い回す）
    pinned: Arc<Mutex<HashMap<(String, Fingerprint), reqwest::Client>>>,
    /// SFTP の接続（置き場所ごとにつないでおく）
    pub sftp: Arc<crate::sftp::Pool>,
    /// FTP の接続（置き場所ごとに、使い終えたものを置いておく）
    pub ftp: Arc<crate::ftp::Pool>,
    /// SMB（アプリの中で話すもの）の接続（置き場所ごとにつないでおく）
    pub smbnet: Arc<crate::smbnet::Pool>,
}

impl Conns {
    pub fn new(store: Arc<dyn SecretStore>) -> Self {
        Self::with_pins(store, Pins::memory())
    }

    pub fn with_pins(store: Arc<dyn SecretStore>, pins: Pins) -> Self {
        Self::with_creds(Creds::new(store), pins)
    }

    pub fn with_creds(creds: Creds, pins: Pins) -> Self {
        Self { http: build_client(), creds: Arc::new(creds), pins: Arc::new(pins), pinned: Arc::default(), sftp: Arc::default(), ftp: Arc::default(), smbnet: Arc::default() }
    }

    /// 置き場所の入れ物。固定があれば、その証明書だけを受け入れるもの。無ければ共通のもの
    fn client_for(&self, place: &str, base: &reqwest::Url) -> FsResult<reqwest::Client> {
        let Some(fp) = self.pins.for_base(place, base) else { return Ok(self.http.clone()) };
        let mut map = self.pinned.lock().unwrap();
        if let Some(c) = map.get(&(place.to_string(), fp)) {
            return Ok(c.clone());
        }
        let c = pinned_client(fp)?;
        map.insert((place.to_string(), fp), c.clone());
        Ok(c)
    }

    /// 置き場所（id と接続先）のクライアントを作る。保管してある資格情報があれば付ける。
    /// キーチェーンへの問い合わせは待つことがあるので、別のスレッドで行う
    pub async fn dav(&self, place: &str, base: &str) -> FsResult<Dav> {
        let client = self.client_for(place, &super::url::parse_base(base)?)?;
        let dav = Dav::new(client, base)?;
        let creds = self.creds.clone();
        let (place, url) = (place.to_string(), dav.base().clone());
        let auth = tokio::task::spawn_blocking(move || creds.for_base(&place, &url))
            .await
            .map_err(|e| FsError::new("io", e.to_string()))??;
        Ok(dav.with_auth(auth))
    }
}

pub fn state(creds: Creds, pins: Pins) -> (Conns, Jobs, Puts) {
    (Conns::with_creds(creds, pins), Jobs::default(), Puts::default())
}

/// 書き込み中の送信（チャンクごとに受けて、サーバーへ流す）。キーは job の名前
#[derive(Default)]
pub struct Puts(Mutex<HashMap<String, PutState>>);

impl Puts {
    /// 試験用: `dav_put_open` と同じ登録
    #[cfg(test)]
    pub fn insert_for_test(&self, job: &str, tx: tokio::sync::mpsc::Sender<Bytes>, task: tokio::task::JoinHandle<FsResult<DavEntry>>) {
        self.insert(job, tx, task);
    }

    /// 書き込みを登録する（`dav_put_chunk`・`dav_put_finish` が、job の名前で見つける。SFTP もこれを使う）
    pub fn insert(&self, job: &str, tx: tokio::sync::mpsc::Sender<Bytes>, task: tokio::task::JoinHandle<FsResult<DavEntry>>) {
        self.0.lock().unwrap().insert(job.to_string(), PutState { tx, task });
    }
}

struct PutState {
    tx: tokio::sync::mpsc::Sender<Bytes>,
    task: tokio::task::JoinHandle<FsResult<DavEntry>>,
}

#[derive(Serialize, Clone)]
struct ProgressEvent<'a> {
    job: &'a str,
    done: u64,
    total: u64,
}

pub fn reporter(app: tauri::AppHandle, job: Option<String>) -> Option<Progress> {
    let job = job?;
    // 1% 進むごと（と、最後）に通知する
    let last = Arc::new(Mutex::new(u64::MAX));
    Some(Arc::new(move |done, total| {
        let step = (done * 100).checked_div(total).unwrap_or(0);
        let mut l = last.lock().unwrap();
        if *l != step || done == total {
            *l = step;
            let _ = app.emit("dav-progress", ProgressEvent { job: &job, done, total });
        }
    }))
}

fn header(request: &tauri::ipc::Request<'_>, name: &str) -> Option<String> {
    let raw = request.headers().get(name)?.to_str().ok()?;
    percent_encoding::percent_decode_str(raw).decode_utf8().ok().map(|s| s.into_owned())
}

/// インデックス用の一覧だけ IPC へ渡す数を抑える。フォルダの上限はファイルと別に数える。
pub(crate) fn index_listing(mut entries: Vec<DavEntry>) -> Vec<DavEntry> {
    use crate::fs::Kind;
    let (mut dirs, mut files, mut bytes) = (0, 0, 0);
    entries.retain(|e| {
        if e.hidden || e.name.starts_with('.') || e.path.len() > 4096 {
            return false;
        }
        if e.kind == Kind::Dir && dirs < 512 {
            dirs += 1;
            true
        } else if e.kind == Kind::File && files < 4096 && bytes + e.path.len() <= 512 * 1024 {
            files += 1;
            bytes += e.path.len();
            true
        } else {
            false
        }
    });
    entries
}

#[tauri::command]
pub async fn dav_list(conns: State<'_, Conns>, place: String, base: String, path: String, index_only: Option<bool>) -> FsResult<Vec<DavEntry>> {
    let entries = conns.dav(&place, &base).await?.list(&path).await?;
    Ok(if index_only == Some(true) { index_listing(entries) } else { entries })
}

#[tauri::command]
pub async fn dav_stat(conns: State<'_, Conns>, place: String, base: String, path: String) -> FsResult<DavEntry> {
    conns.dav(&place, &base).await?.stat(&path).await
}

#[tauri::command]
pub async fn dav_mkdir(conns: State<'_, Conns>, place: String, base: String, path: String) -> FsResult<DavEntry> {
    conns.dav(&place, &base).await?.mkdir(&path).await
}

/// 書き込みの開始。中身は、`dav_put_chunk` で順に送り、`dav_put_finish` で終える（メモリに全部は載せない）。
/// `size` は中身の全体の長さ、`if_match` は上書きのとき、一覧で読んだ ETag（無ければ作成）。`job` は進み具合・中止の名前
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn dav_put_open(
    app: tauri::AppHandle,
    conns: State<'_, Conns>,
    jobs: State<'_, Jobs>,
    puts: State<'_, Puts>,
    place: String,
    base: String,
    path: String,
    size: u64,
    if_match: Option<String>,
    job: String,
) -> FsResult<()> {
    let dav = conns.dav(&place, &base).await?;
    let progress = reporter(app, Some(job.clone()));
    let (tx, task) = start_put(&jobs, dav, path, size, if_match, job.clone(), progress);
    puts.0.lock().unwrap().insert(job, PutState { tx, task });
    Ok(())
}

/// 書き込みの送信を始める（`jobs` に、中止の取っ手を登録する）。返す送信チャネルへ中身を流し込む
pub fn start_put(
    jobs: &Jobs,
    dav: Dav,
    path: String,
    size: u64,
    if_match: Option<String>,
    job: String,
    progress: Option<Progress>,
) -> (tokio::sync::mpsc::Sender<Bytes>, tokio::task::JoinHandle<FsResult<DavEntry>>) {
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
    let stream = futures_util::stream::unfold((rx, 0u64), move |(mut rx, done)| {
        let progress = progress.clone();
        async move {
            let chunk = rx.recv().await?;
            let done = done + chunk.len() as u64;
            if let Some(p) = &progress {
                p(done, size);
            }
            Some((Ok::<Bytes, std::convert::Infallible>(chunk), (rx, done)))
        }
    });
    let (fut, handle) = abortable(async move { dav.put_body(&path, size, reqwest::Body::wrap_stream(stream), if_match.as_deref()).await });
    jobs.add(&job, handle);
    let work = jobs.start_work(WorkKind::Transfer);
    let stopped = jobs.work.stopped();
    let task = tokio::spawn(async move {
        let _work = match work {
            Ok(work) => work,
            Err(e) => return Err(e),
        };
        match select(Box::pin(stopped), Box::pin(fut)).await {
            Either::Right((Ok(r), _)) => r,
            _ => Err(aborted()),
        }
    });
    (tx, task)
}

/// Runs `task` as `work`, which ends with it (not with the command that started it)
pub async fn working<T>(work: Operation, task: impl Future<Output = T>) -> T {
    let result = task.await;
    drop(work);
    result
}

/// 書き込みの中身を 1 つ送る（生のバイト列。ヘッダー `x-job`）。送れなければ失敗（本当の理由は `dav_put_finish` が返す）
#[tauri::command]
pub async fn dav_put_chunk(puts: State<'_, Puts>, request: tauri::ipc::Request<'_>) -> FsResult<()> {
    let tauri::ipc::InvokeBody::Raw(body) = request.body() else {
        return Err(FsError::new("invalid", "データがバイト列ではありません"));
    };
    let job = header(&request, "x-job").ok_or_else(|| FsError::new("invalid", "job がありません"))?;
    let tx = puts.0.lock().unwrap().get(&job).map(|p| p.tx.clone()).ok_or_else(|| FsError::new("invalid", "この書き込みは、始まっていないか、終わっています"))?;
    tx.send(Bytes::copy_from_slice(body)).await.map_err(|_| FsError::new("io", "送信が止まりました"))
}

/// 書き込みを終える（中身を送り終えた印）。サーバーの応答（書いたあとの姿・または失敗）を返す
#[tauri::command]
pub async fn dav_put_finish(jobs: State<'_, Jobs>, puts: State<'_, Puts>, job: String) -> FsResult<DavEntry> {
    finish_put(&jobs, &puts, &job).await
}

pub async fn finish_put(jobs: &Jobs, puts: &Puts, job: &str) -> FsResult<DavEntry> {
    let state = puts.0.lock().unwrap().remove(job);
    let Some(PutState { tx, task }) = state else { return Err(FsError::new("invalid", "この書き込みは、始まっていないか、終わっています")) };
    drop(tx);
    let r = task.await.map_err(|e| FsError::new("io", e.to_string()))?;
    jobs.done(job);
    r
}

#[tauri::command]
pub async fn dav_move(conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, from: String, to: String, overwrite: Option<bool>) -> FsResult<DavEntry> {
    // サーバーの中で 1 回で済むので中止せず、更新は終わりを待つ（移動・削除も同じ）
    let _work = jobs.start_work(WorkKind::Transfer)?;
    conns.dav(&place, &base).await?.mv(&from, &to, overwrite.unwrap_or(false)).await
}

#[tauri::command]
pub async fn dav_copy(conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, from: String, to: String, overwrite: Option<bool>) -> FsResult<DavEntry> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    conns.dav(&place, &base).await?.copy(&from, &to, overwrite.unwrap_or(false)).await
}

/// 完全に削除する（元に戻せない）
#[tauri::command]
pub async fn dav_remove(conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, path: String, expect_kind: Option<crate::fs::Kind>) -> FsResult<()> {
    let _work = jobs.start_work(WorkKind::Files)?;
    let dav = conns.dav(&place, &base).await?;
    match expect_kind {
        Some(kind) => dav.remove_empty(&path, kind == crate::fs::Kind::Dir).await,
        None => dav.remove(&path).await,
    }
}

#[derive(Serialize)]
pub struct DavSize {
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub partial: bool,
}

#[tauri::command]
pub async fn dav_size(conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, path: String, job: Option<String>) -> FsResult<DavSize> {
    let dav = conns.dav(&place, &base).await?;
    let (size, files, dirs, partial) = run_job(&jobs, job.as_deref(), async move { dav.size(&path).await }).await?;
    Ok(DavSize { size, files, dirs, partial })
}

/// ファイルを、このデバイスの一時のフォルダへ受け取って、その絶対パスを返す（開くため）
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn dav_download(app: tauri::AppHandle, conns: State<'_, Conns>, jobs: State<'_, Jobs>, place: String, base: String, path: String, job: Option<String>, dnd_cache: Option<bool>) -> FsResult<String> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let dav = conns.dav(&place, &base).await?;
    let name = path.rsplit('/').next().filter(|n| !n.is_empty()).ok_or_else(|| FsError::new("invalid", "ファイルを指していません"))?.to_string();
    let for_dnd = dnd_cache.unwrap_or(false);
    let dest = download_dest(&app, &name, for_dnd)?;
    let progress = reporter(app, job.clone());
    let out = dest.clone();
    if let Err(err) = run_job(&jobs, job.as_deref(), async move { dav.download(&path, &out, progress).await }).await {
        cleanup_download_dest(&dest, for_dnd);
        return Err(err);
    }
    Ok(crate::fs::name::wire(&dest))
}

/// Download destination inside app cache (`dnd-out/`) for Android cross-app drag out,
/// or the ordinary temp folder (`fixplor-dav/`) for opening files.
pub fn download_dest(app: &tauri::AppHandle, name: &str, dnd_cache: bool) -> FsResult<PathBuf> {
    if !dnd_cache {
        return temp_dest(name);
    }
    let root = dnd_out_root(app)?;
    cleanup_old_dnd_out(&root);
    temp_dest_in(&root, name)
}

/// Remove failed/cancelled downloads inside `dnd-out/` immediately so partial files never accumulate.
pub fn cleanup_download_dest(dest: &std::path::Path, dnd_cache: bool) {
    if !dnd_cache {
        return;
    }
    if let Some(dir) = dest.parent() {
        let _ = std::fs::remove_dir_all(dir);
    }
}

fn cleanup_old_dnd_out(root: &std::path::Path) {
    let max_age = std::time::Duration::from_secs(15 * 60);
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(modified) = meta.modified() else { continue };
        if modified.elapsed().is_ok_and(|age| age >= max_age) {
            let p = entry.path();
            if meta.is_dir() {
                let _ = std::fs::remove_dir_all(p);
            } else {
                let _ = std::fs::remove_file(p);
            }
        }
    }
}

/// Directory under app cache guaranteed to be exposed by Android FileProvider `<cache-path>`.
pub fn dnd_out_root(app: &tauri::AppHandle) -> FsResult<PathBuf> {
    use tauri::Manager;
    Ok(app.path().app_cache_dir().map_err(|e| FsError::new("io", e.to_string()))?.join("dnd-out"))
}

/// Validate that `raw` points to an existing regular file strictly inside `app_cache_dir/dnd-inbox/`.
pub fn resolve_dnd_inbox_file(app: &tauri::AppHandle, raw: &str) -> FsResult<PathBuf> {
    use tauri::Manager;
    let inbox = app.path().app_cache_dir().map_err(|e| FsError::new("io", e.to_string()))?.join("dnd-inbox");
    let root = std::fs::canonicalize(&inbox).map_err(|e| FsError::io(&e, &inbox))?;
    let path = std::fs::canonicalize(raw).map_err(|e| FsError::io(&e, std::path::Path::new(raw)))?;
    if !path.starts_with(&root) || !path.is_file() {
        return Err(FsError::new("denied", "このファイルは受け取れません"));
    }
    Ok(path)
}

fn temp_dest_in(root: &std::path::Path, name: &str) -> FsResult<PathBuf> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let dir = root.join(format!("{nanos:x}-{}", std::process::id()));
    std::fs::create_dir_all(root).map_err(|e| FsError::io(&e, &dir))?;
    std::fs::create_dir(&dir).map_err(|e| FsError::io(&e, &dir))?;
    Ok(dir.join(local_file_name(name)))
}

/// The name of the temporary copy (not of the file that is read). It keeps the bytes of the remote name where this OS
/// can hold them; on Windows and Android, which hand the path on as text, it is the name as it reads
fn local_file_name(wire: &str) -> std::ffi::OsString {
    use crate::fs::name;
    let read = cfg!(any(windows, target_os = "android")) || name::os(wire).is_none();
    let safe = download_file_name(&if read { name::shown(wire) } else { wire.to_owned() }, cfg!(windows));
    // A name that was read has no marks left, so this is the name itself
    name::os(&safe).unwrap_or_else(|| safe.into())
}

/// 受け取り先（一時のフォルダの下に、受け取りごとの新しいフォルダ）
pub fn temp_dest(name: &str) -> FsResult<PathBuf> {
    temp_dest_in(&temp_root(), name)
}

/// Upload a staged file from `app_cache_dir/dnd-inbox/` directly to WebDAV, SFTP, FTP, or SMB
/// without buffering the file in JS memory. Supports `dav-progress` and `dav_cancel`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn net_dnd_put_local(
    app: tauri::AppHandle,
    conns: State<'_, Conns>,
    jobs: State<'_, Jobs>,
    puts: State<'_, Puts>,
    proto: String,
    place: String,
    base: String,
    path: String,
    local: String,
    if_match: Option<String>,
    job: String,
) -> FsResult<DavEntry> {
    use tokio::io::AsyncReadExt;

    let _work = jobs.start_work(WorkKind::Transfer)?;
    let src = resolve_dnd_inbox_file(&app, &local)?;
    let size = tokio::fs::metadata(&src).await.map_err(|e| FsError::io(&e, &src))?.len();
    let progress = reporter(app, Some(job.clone()));
    let (tx, task): (tokio::sync::mpsc::Sender<Bytes>, tokio::task::JoinHandle<FsResult<DavEntry>>) = match proto.as_str() {
        "dav" => {
            let dav = conns.dav(&place, &base).await?;
            start_put(&jobs, dav, path, size, if_match, job.clone(), progress)
        }
        "sftp" => {
            let conn = crate::sftp::pool::session(&conns, &place, &base).await?;
            let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
            let stop = stop_signal(&jobs, Some(&job));
            let rx = until_stopped(stop.clone(), rx);
            let task = tokio::spawn(settle(stop, async move { crate::sftp::ops::put_stream(&conn.sftp, &conn.root, &path, size, if_match, rx, progress).await }));
            (tx, task)
        }
        "ftp" => {
            let held = crate::ftp::pool::lease(&conns, &place, &base, false).await?;
            let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
            let all = conns.inner().clone();
            let stop = stop_signal(&jobs, Some(&job));
            let rx = until_stopped(stop.clone(), rx);
            let (p, b) = (place.clone(), base.clone());
            let task = tokio::spawn(settle(stop, async move { crate::ftp::ops::put_stream(held, all, p, b, path, size, if_match, rx, progress).await }));
            (tx, task)
        }
        "smbnet" => {
            let conn = crate::smbnet::pool::session(&conns, &place, &base).await?;
            let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);
            let smbnet = conns.smbnet.clone();
            let stop = stop_signal(&jobs, Some(&job));
            let rx = until_stopped(stop.clone(), rx);
            let p = place.clone();
            let task = tokio::spawn(settle(stop, async move {
                let res = crate::smbnet::ops::put_stream(&conn, &path, size, if_match, rx, progress).await;
                if let Err(ref e) = res {
                    if crate::smbnet::pool::should_forget(e) {
                        smbnet.forget(&p, &conn);
                    }
                }
                res
            }));
            (tx, task)
        }
        _ => return Err(FsError::new("unsupported", "この接続方式には対応していません")),
    };
    puts.insert(&job, tx.clone(), task);

    let read_res: FsResult<()> = async {
        let mut file = tokio::fs::File::open(&src).await.map_err(|e| FsError::io(&e, &src))?;
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = file.read(&mut buf).await.map_err(|e| FsError::io(&e, &src))?;
            if n == 0 {
                break;
            }
            if tx.send(Bytes::copy_from_slice(&buf[..n])).await.is_err() {
                break;
            }
        }
        Ok(())
    }
    .await;
    drop(tx);
    let finish_res = finish_put(&jobs, &puts, &job).await;
    match (read_res, finish_res) {
        (Ok(()), r) => r,
        (Err(read_err), Ok(_)) => Err(read_err),
        (Err(_), Err(finish_err)) => Err(finish_err),
    }
}

fn download_file_name(name: &str, windows: bool) -> String {
    let safe: String = name
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | '\0')
                || (windows && (c < ' ' || matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*')))
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name = if windows {
        safe.trim_end_matches([' ', '.'])
    } else {
        safe.as_str()
    };
    if matches!(name, "" | "." | "..") {
        return "_".into();
    }
    if windows {
        let stem = name
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end_matches(' ')
            .to_ascii_uppercase();
        let numbered_device = stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit() || matches!(n, "¹" | "²" | "³"));
        if numbered_device
            || matches!(stem.as_str(), "CON" | "CONIN$" | "CONOUT$" | "PRN" | "AUX" | "NUL")
        {
            return format!("_{name}");
        }
    }
    name.to_string()
}

#[cfg(test)]
#[test]
fn the_temporary_copy_gets_a_name_this_os_can_hand_on() {
    use crate::fs::name;
    let sjis = name::from_bytes(b"\x83e\x83X\x83g.txt");
    let want = if cfg!(windows) { "テスト.txt".into() } else { name::os(&sjis).expect("bytes are a name here") };
    assert_eq!(local_file_name(&sjis), want);
    assert_eq!(local_file_name(&name::from_wide(&[0x61, 0xD800])), std::ffi::OsString::from("a\u{FFFD}"));
}

#[cfg(test)]
#[test]
fn download_file_name_remains_a_regular_file_on_windows() {
    assert_eq!(download_file_name("資料.pdf", true), "資料.pdf");
    assert_eq!(download_file_name("report.pdf:stream", true), "report.pdf_stream");
    assert_eq!(download_file_name("Nul .txt", true), "_Nul .txt");
    assert_eq!(download_file_name("LPT¹", true), "_LPT¹");
    assert_eq!(download_file_name("..", true), "_");
    assert_eq!(download_file_name("..", false), "_");
}

/// 動いている操作を中止する。動いていなければ false
#[tauri::command]
pub fn dav_cancel(jobs: State<'_, Jobs>, job: String) -> bool {
    jobs.cancel(&job)
}

/// 受け取り用の一時のフォルダの親（`temp_dest` の親）
pub fn temp_root() -> PathBuf {
    std::env::temp_dir().join("fixplor-dav")
}

/// 一時のフォルダの下の、古い受け取りを消す（`max_age` より前に作ったもの。開いている最中のファイルを消さないよう、起動のときだけ呼ぶ）。
/// 消せたフォルダの数を返す。失敗しても、他は続ける
pub fn clean_temp(root: &std::path::Path, max_age: std::time::Duration) -> usize {
    let Ok(rd) = std::fs::read_dir(root) else { return 0 };
    let now = std::time::SystemTime::now();
    let mut removed = 0;
    for e in rd.flatten() {
        let Ok(meta) = e.metadata() else { continue };
        let old = meta.modified().ok().and_then(|m| now.duration_since(m).ok()).is_some_and(|age| age > max_age);
        if old && meta.is_dir() && std::fs::remove_dir_all(e.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// 保管している資格情報の様子（ユーザー名・接続先。パスワードは返さない）。無ければ null
#[tauri::command]
pub async fn dav_cred_info(conns: State<'_, Conns>, place: String) -> FsResult<Option<CredInfo>> {
    let creds = conns.creds.clone();
    tokio::task::spawn_blocking(move || creds.info(&place)).await.map_err(|e| FsError::new("io", e.to_string()))?
}

/// 資格情報を保管する（fixplor 独自の保管先。暗号化しない）。`password` が無ければ、保管済みのパスワードを使い続ける
#[tauri::command]
pub async fn dav_cred_set(conns: State<'_, Conns>, place: String, base: String, user: String, password: Option<String>, key: Option<String>) -> FsResult<()> {
    conns.smbnet.forget_place(&place);
    let creds = conns.creds.clone();
    tokio::task::spawn_blocking(move || creds.set_with_key(&place, &base, &user, password.as_deref(), key.as_deref())).await.map_err(|e| FsError::new("io", e.to_string()))?
}

/// これらの置き場所の保管している資格情報を、パスワード・秘密鍵も含めて全部返す（設定の「ネットワークの場所」が、一括の「表示」のために使う）
#[tauri::command]
pub async fn dav_cred_all(conns: State<'_, Conns>, places: Vec<String>) -> FsResult<Vec<CredSecret>> {
    let creds = conns.creds.clone();
    tokio::task::spawn_blocking(move || creds.all(&places)).await.map_err(|e| FsError::new("io", e.to_string()))?
}

/// 以前のキーチェーンに残っている資格情報を、新しい保管先へ移す（起動時に、置き場所の id を渡して呼ぶ。済んでいれば何もしない）
#[tauri::command]
pub async fn dav_cred_migrate(conns: State<'_, Conns>, places: Vec<String>) -> FsResult<Migrated> {
    let creds = conns.creds.clone();
    tokio::task::spawn_blocking(move || creds.migrate(&places)).await.map_err(|e| FsError::new("io", e.to_string()))?
}

/// 保管している資格情報を消す
#[tauri::command]
pub async fn dav_cred_clear(conns: State<'_, Conns>, place: String) -> FsResult<()> {
    conns.smbnet.forget_place(&place);
    let creds = conns.creds.clone();
    tokio::task::spawn_blocking(move || creds.clear(&place)).await.map_err(|e| FsError::new("io", e.to_string()))?
}

/// 証明書を確認する。通常の確認で通れば `trusted`。通らなければ、示された証明書の指紋（握手だけ。要求は送らない）
#[tauri::command]
pub async fn dav_cert_probe(base: String) -> FsResult<Probe> {
    // sftp:// は、証明書ではなくホスト鍵の指紋を確認する。ftps:// は、FTP の制御接続の TLS の証明書
    if base.trim_start().starts_with("sftp:") {
        return crate::sftp::probe(&base).await;
    }
    if base.trim_start().starts_with("ftps:") {
        return crate::ftp::probe(&base).await;
    }
    probe(&base).await
}

/// 固定している証明書の様子（接続先・指紋）。無ければ null
#[tauri::command]
pub async fn dav_pin_info(conns: State<'_, Conns>, place: String) -> FsResult<Option<PinInfo>> {
    Ok(conns.pins.info(&place))
}

/// 置き場所の証明書を固定する（https の接続先だけ。前の固定は置き換える）
#[tauri::command]
pub async fn dav_pin_set(conns: State<'_, Conns>, place: String, base: String, fingerprint: String) -> FsResult<()> {
    conns.pins.set(&place, &base, &fingerprint)
}

/// 固定を解除する（通常の確認に戻る）
#[tauri::command]
pub async fn dav_pin_clear(conns: State<'_, Conns>, place: String) -> FsResult<()> {
    conns.pins.clear(&place)
}
