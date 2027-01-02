//! ネットワークの場所のファイルを開いて編集する。コピーをアプリのデータに置いて開き、保存されたらサーバーへ戻す。
//!  - コピーは、場所とパスごと。サーバーの版が開いた時と違えば、新しいコピーにする（開いたままのアプリのコピーは、そのまま）。
//!  - 送れていないコピーは消さない。送り終えたコピーは、デバイスを起動し直した後の起動で消す。
//!  - 書き込み中のファイルと、一時や控えかもしれない名前のファイルは、勝手には送らない。

mod device;
mod old;
// 各方式の試験から、書き戻しを確認する
pub(crate) mod server;
mod store;
mod sync;
mod watch;

pub use server::{Proto, Target};

use crate::fs::{FsError, FsResult};
use crate::settings::SettingsFile;
use crate::webdav::commands::{local_file_name, reporter, run_job, stop_signal, Conns, Jobs};
use crate::webdav::Progress;
use futures_util::future::BoxFuture;
use serde::Serialize;
use server::{Network, Server, Version};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;
use store::{hash_file, now_ms, Item, Notice, Record, Store};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_update_restart::WorkKind;

/// 送れていないか、送っている最中のファイル
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shown {
    id: String,
    place: String,
    place_name: String,
    base: String,
    /// 開いたファイルなら、開いた時のパス（一覧の印を付ける所）。別名で保存されたものは、送信先
    path: String,
    name: String,
    /// コピーの中の名前（1 つのファイルを指す）
    file: String,
    sending: bool,
    /// 他のアプリが書き込んでいる。書き終えたら送る
    editing: bool,
    /// 一時や控えかもしれない名前。「送る」を押すまで送らない
    manual: bool,
    /// 記録が壊れていて、送信先が分からない
    broken: bool,
    code: Option<String>,
    message: Option<String>,
    done: u64,
    total: u64,
}

/// 送らない理由（理由の種類, 文）。サーバーへの操作は、すべてこの失敗になる
struct Blocked(&'static str, &'static str);

impl Blocked {
    fn fail<'a, T: Send + 'a>(&self) -> BoxFuture<'a, FsResult<T>> {
        let error = FsError::new(self.0, self.1);
        Box::pin(async move { Err(error) })
    }
}

impl Server for Blocked {
    fn stat<'a>(&'a self, _: &'a Target, _: &'a str) -> BoxFuture<'a, FsResult<Option<Version>>> {
        self.fail()
    }

    fn fetch<'a>(&'a self, _: &'a Target, _: &'a str, _: &'a Path, _: Option<Progress>) -> BoxFuture<'a, FsResult<()>> {
        self.fail()
    }

    fn put<'a>(&'a self, _: &'a Target, _: &'a str, _: &'a Path, _: Option<&'a Version>, _: Option<Progress>, _: crate::webdav::commands::Stop) -> BoxFuture<'a, FsResult<Version>> {
        self.fail()
    }
}

/// 送れたファイルのあるフォルダ（一覧を読み直す）
#[derive(Debug, Clone, Serialize)]
struct Sent {
    place: String,
    dir: String,
}

/// コピーのフォルダの今の姿（名前・大きさ・更新時刻）
type Look = BTreeSet<(std::ffi::OsString, u64, Option<SystemTime>)>;

fn look(dir: &Path) -> Look {
    let Ok(rd) = std::fs::read_dir(dir) else { return Look::new() };
    rd.flatten().filter_map(|e| e.metadata().ok().map(|m| (e.file_name(), m.len(), m.modified().ok()))).collect()
}

#[derive(Debug, Serialize)]
pub struct Status {
    items: Vec<Shown>,
    notices: Vec<Notice>,
    /// 前の版が残したコピーが、新しく見つかった
    found_old: bool,
    /// トレイから終えようとした（送れていないファイルがあるので、画面で確認する）
    quit: bool,
}

struct Inner {
    app: AppHandle,
    store: Store,
    old: PathBuf,
    server: Network,
    config: Arc<SettingsFile>,
    watcher: watch::Watcher,
    /// コピーごと・開く先ごとに、1 つずつ扱う
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// 送るのを待っているコピー
    queued: Mutex<HashSet<String>>,
    status: Mutex<BTreeMap<String, Vec<Shown>>>,
    /// 中身を比べた時のコピーの姿。画面が前に出るたびに、変わっていない大きなファイルを読み直さないようにする
    seen: Mutex<HashMap<String, Look>>,
    sending: Mutex<HashSet<String>>,
    /// 送り終えたら終わる（トレイの無い Linux で、ウィンドウを閉じた後）
    quit_when_idle: AtomicBool,
    /// 終了の確認待ち
    quit_asked: AtomicBool,
    /// Android: ネットワークの場所のファイルを開いている間、アプリを動かし続ける
    #[cfg(target_os = "android")]
    hold: Mutex<Option<tauri_plugin_fixplor_storage::ForegroundOperation>>,
    #[cfg(target_os = "android")]
    in_front: AtomicBool,
}

#[derive(Clone)]
pub struct Edits(Arc<Inner>);

fn label() -> String {
    format!("{} {}", device::name(), device::stamp())
}

async fn hashed(path: PathBuf) -> FsResult<String> {
    tokio::task::spawn_blocking(move || hash_file(&path)).await.map_err(|e| FsError::new("io", e.to_string()))?
}

/// 作りかけのコピー。最後まで作れなければ（中止を含む）消す
struct Unfinished<'a>(Option<(&'a Store, &'a str)>);

impl Drop for Unfinished<'_> {
    fn drop(&mut self) {
        if let Some((store, id)) = self.0 {
            let _ = store.remove(id);
        }
    }
}

impl Edits {
    pub fn new(app: AppHandle, root: PathBuf, old: PathBuf, conns: Conns, config: Arc<SettingsFile>) -> Self {
        let slot: Arc<std::sync::OnceLock<std::sync::Weak<Inner>>> = Arc::default();
        let fired = slot.clone();
        let watcher = watch::Watcher::start(root.clone(), move |id| {
            if let Some(inner) = fired.get().and_then(std::sync::Weak::upgrade) {
                Edits(inner).fire(id);
            }
        });
        let inner = Arc::new(Inner {
            app,
            store: Store { root },
            old,
            server: Network(conns),
            config,
            watcher,
            locks: Mutex::default(),
            queued: Mutex::default(),
            status: Mutex::default(),
            seen: Mutex::default(),
            sending: Mutex::default(),
            quit_when_idle: AtomicBool::new(false),
            quit_asked: AtomicBool::new(false),
            #[cfg(target_os = "android")]
            hold: Mutex::default(),
            #[cfg(target_os = "android")]
            in_front: AtomicBool::new(true),
        });
        let _ = slot.set(Arc::downgrade(&inner));
        // 記録の無いフォルダは、開く途中で終わったもの（画面が開ける前に消す）
        inner.store.remove_unfinished();
        Self(inner)
    }

    /// 起動の時に 1 回、別のスレッドで呼ぶ。前の版のコピーを写し、終わったコピーを消し、残りを見て送る
    pub fn start(&self, temp: &Path) {
        old::take_over(temp, &self.0.old);
        // 画面が先に状態を読んでいても、写したことが伝わるようにする
        self.changed();
        let store = &self.0.store;
        let boot = device::booted();
        for id in store.ids() {
            let lock = self.lock_of(&id);
            // 開いている・送っている最中のものは、消さない
            if lock.try_lock().is_ok_and(|_one| sync::remove_if_finished(store, &id, boot)) {
                continue;
            }
            self.0.watcher.add(&store.files(&id));
            self.fire(id);
        }
    }

    fn lock_of(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.0.locks.lock().unwrap().entry(key.to_string()).or_default().clone()
    }

    fn changed(&self) {
        let _ = self.0.app.emit("edits-changed", ());
    }

    /// コピーに送るものがあれば、送る
    fn fire(&self, id: String) {
        if !self.0.queued.lock().unwrap().insert(id.clone()) {
            return;
        }
        let edits = self.clone();
        tauri::async_runtime::spawn(async move {
            let lock = edits.lock_of(&id);
            let _one = lock.lock().await;
            edits.0.queued.lock().unwrap().remove(&id);
            edits.send(&id, None).await;
            edits.idle();
        });
    }

    /// 送るもの（中身がサーバーと違うファイル）の表示
    async fn unsent(&self, id: &str) -> Vec<Shown> {
        let (edits, id) = (self.clone(), id.to_string());
        tokio::task::spawn_blocking(move || edits.listed(&id)).await.unwrap_or_default()
    }

    fn listed(&self, id: &str) -> Vec<Shown> {
        let store = &self.0.store;
        let Ok(mut record) = store.load(id) else {
            // 記録が壊れたコピーは、取り出せるようにファイルを出す
            if !store.has_record(id) {
                return Vec::new();
            }
            return sync::files(store, id).into_iter().map(|file| Shown { id: id.to_string(), name: crate::fs::name::shown(&file), file, broken: true, ..Shown::default() }).collect();
        };
        sync::unsent(store, id, &mut record)
            .into_iter()
            .filter_map(|(index, item)| {
                let manual = !sync::automatic(&record, index);
                let editing = self.0.watcher.held(id, &item.local);
                // 一時の名前で書き込み中のものは、保存の途中
                (!manual || !editing).then(|| Shown {
                    id: id.to_string(),
                    place: record.target.place.clone(),
                    place_name: record.place_name.clone(),
                    base: record.target.base.clone(),
                    path: record.shown_path(index).to_string(),
                    name: crate::fs::name::shown(&item.local),
                    editing,
                    manual,
                    code: item.error.as_ref().map(|e| e.code.clone()),
                    message: item.error.as_ref().map(|e| e.message.clone()),
                    file: item.local,
                    ..Shown::default()
                })
            })
            .collect()
    }

    /// 開いた場所が今の設定で使えなければ、送らない理由
    fn place_problem(&self, id: &str) -> Option<Blocked> {
        let mut record = self.0.store.load(id).ok()?;
        let settings = self.0.config.read().ok()??;
        match sync::place_of(settings.get("places").unwrap_or(&serde_json::Value::Null), &record.target) {
            sync::Place::Same => None,
            sync::Place::Now(place) => {
                record.target.place = place;
                let _ = self.0.store.save(id, &record);
                None
            }
            sync::Place::Changed => Some(Blocked("place_changed", "接続先が変わっています")),
            sync::Place::Removed => Some(Blocked("place_removed", "一覧から外した場所です")),
        }
    }

    fn set_status(&self, id: &str, shown: Vec<Shown>) {
        let changed = {
            let mut status = self.0.status.lock().unwrap();
            match shown.is_empty() {
                true => status.remove(id).is_some(),
                false => status.insert(id.to_string(), shown.clone()).as_ref() != Some(&shown),
            }
        };
        if changed {
            self.changed();
        }
    }

    /// 書き込み中で送らないファイルは、書き終えたらもう一度来るようにする
    fn wait_for<'a>(&self, id: &str, files: impl IntoIterator<Item = &'a str>) {
        for file in files {
            self.0.watcher.wait(id, file);
        }
    }

    /// `lock_of(id)` を持って呼ぶ。`asked` は、利用者が「送る」を押したファイル
    async fn send(&self, id: &str, asked: Option<&str>) {
        // 比べる前の姿を覚える（比べている間の変更は、次に見つかる）
        let now = look(&self.0.store.files(id));
        self.0.seen.lock().unwrap().insert(id.to_string(), now);
        let mut shown = self.unsent(id).await;
        let goes = |s: &Shown| !s.broken && (asked == Some(s.file.as_str()) || !(s.editing || s.manual));
        if !shown.iter().any(goes) {
            self.wait_for(id, shown.iter().filter(|s| s.editing).map(|s| s.file.as_str()));
            self.set_status(id, shown);
            return;
        }
        let before: Vec<(String, String)> = shown.iter().map(|s| (s.place.clone(), s.path.clone())).collect();
        let jobs = self.0.app.state::<Jobs>();
        // 更新のための終了の途中なら、次の起動で送る
        let Ok(_work) = jobs.start_work(WorkKind::Transfer) else { return };
        for s in shown.iter_mut() {
            s.sending = goes(s);
        }
        self.set_status(id, shown);
        self.0.sending.lock().unwrap().insert(id.to_string());
        let progress: Progress = {
            let (edits, id, step) = (self.clone(), id.to_string(), Mutex::new(u64::MAX));
            Arc::new(move |done, total| {
                let now = (done * 100).checked_div(total).unwrap_or(0);
                if std::mem::replace(&mut *step.lock().unwrap(), now) == now {
                    return;
                }
                if let Some(shown) = edits.0.status.lock().unwrap().get_mut(&id) {
                    for s in shown.iter_mut().filter(|s| s.sending) {
                        (s.done, s.total) = (done, total);
                    }
                }
                edits.changed();
            })
        };
        let held = Mutex::new(Vec::new());
        let skip = |record: &Record, index: usize| {
            let file = record.items[index].local.as_str();
            if asked == Some(file) {
                return false;
            }
            let writing = sync::automatic(record, index) && self.0.watcher.held(id, file);
            if writing {
                held.lock().unwrap().push(file.to_string());
            }
            writing || !sync::automatic(record, index)
        };
        let blocked = self.place_problem(id);
        let server: &dyn Server = match &blocked {
            Some(blocked) => blocked,
            None => &self.0.server,
        };
        // 失敗の理由は、記録に残る
        let _ = sync::send(server, &self.0.store, id, &label(), Some(progress), stop_signal(&jobs, None), &skip).await;
        self.0.sending.lock().unwrap().remove(id);
        self.wait_for(id, held.lock().unwrap().iter().map(String::as_str));
        let after = self.unsent(id).await;
        let sent: BTreeSet<(&str, &str)> = before.iter().filter(|(_, path)| !after.iter().any(|a| &a.path == path)).map(|(place, path)| (place.as_str(), sync::parent(path))).collect();
        for (place, dir) in sent {
            let _ = self.0.app.emit("edits-sent", Sent { place: place.to_string(), dir: dir.to_string() });
        }
        self.set_status(id, after);
        // 利用者へ伝えることがあれば、画面が取りに来る
        if self.0.store.load(id).is_ok_and(|r| !r.notices.is_empty()) {
            self.changed();
        }
    }

    /// 送っている最中か
    pub fn busy(&self) -> bool {
        !self.0.sending.lock().unwrap().is_empty() || !self.0.queued.lock().unwrap().is_empty()
    }

    /// 次の起動で送るファイルがあるか
    #[cfg(any(windows, target_os = "linux"))]
    pub fn has_unsent(&self) -> bool {
        self.0.status.lock().unwrap().values().flatten().any(|s| !s.manual && !s.broken)
    }

    /// 送り終えたら、アプリを終える
    #[cfg(any(windows, target_os = "linux"))]
    pub fn quit_when_idle(&self) {
        self.0.quit_when_idle.store(true, Ordering::Relaxed);
    }

    /// 終えてよいかを、画面で確認する
    #[cfg(any(windows, target_os = "linux"))]
    pub fn ask_quit(&self) {
        self.0.quit_asked.store(true, Ordering::Relaxed);
        self.changed();
    }

    fn idle(&self) {
        if self.busy() {
            return;
        }
        if self.0.quit_when_idle.load(Ordering::Relaxed) && self.0.app.webview_windows().is_empty() {
            self.0.app.exit(0);
        }
        #[cfg(target_os = "android")]
        if self.0.in_front.load(Ordering::Relaxed) {
            self.0.hold.lock().unwrap().take();
        }
    }

    /// 前に比べた時から変わったコピーを確認する（保存の合図を取りこぼしたときのため）。書き込み中だったものと
    /// つながらなかったものも、もう一度見る
    fn rescan(&self) {
        #[cfg(target_os = "android")]
        self.0.watcher.returned();
        for id in self.0.store.ids() {
            let now = look(&self.0.store.files(&id));
            let waiting = self.0.status.lock().unwrap().get(&id).is_some_and(|shown| shown.iter().any(|s| s.editing || s.code.as_deref() == Some("offline")));
            if waiting || self.0.seen.lock().unwrap().get(&id) != Some(&now) {
                self.fire(id);
            }
        }
    }

    /// 開くためのコピー。前のコピーがそのまま使えれば、それ
    async fn open(&self, target: Target, place_name: String, path: &str, progress: Option<Progress>) -> FsResult<PathBuf> {
        let key = format!("open\n{}\n{}\n{path}", target.place, target.base);
        let lock = self.lock_of(&key);
        let _one = lock.lock().await;
        let store = &self.0.store;
        if let Some(id) = sync::copy_of(store, &target, path) {
            if let Some(file) = self.reuse(&id, &target, path).await? {
                return Ok(file);
            }
        }
        // 版は、受け取る前のものを覚える（受け取る間に変わったら、送る時に中身を比べる）
        let version = self.0.server.stat(&target, path).await?.ok_or_else(|| FsError::new("not_found", format!("見つかりません: {path}")))?;
        let id = store.create()?;
        let mut unfinished = Unfinished(Some((store, &id)));
        let local = crate::fs::name::wire(local_file_name(sync::last(path)));
        let file = store.file(&id, &local).ok_or_else(|| FsError::new("bad_name", "この名前のファイルは、開けません"))?;
        self.0.server.fetch(&target, path, &file, progress).await?;
        let item = Item { local, send_to: path.to_string(), base: Some(version), base_hash: Some(hashed(file.clone()).await?), ..Item::default() };
        store.save(&id, &Record { target, place_name, path: path.to_string(), items: vec![item], touched: now_ms(), notices: Vec::new() })?;
        unfinished.0 = None;
        self.0.watcher.add(&store.files(&id));
        Ok(file)
    }

    /// 前のコピーをもう一度開ければ、そのパス。サーバーのファイルが変わっていれば None（新しいコピーを作る）
    async fn reuse(&self, id: &str, target: &Target, path: &str) -> FsResult<Option<PathBuf>> {
        let lock = self.lock_of(id);
        let _one = lock.lock().await;
        let store = &self.0.store;
        let mut record = store.load(id)?;
        let item = record.items[0].clone();
        let Some(file) = store.file(id, &item.local).filter(|f| f.is_file()) else { return Ok(None) };
        let local = hashed(file.clone()).await?;
        // 送っていない変更があれば、そのコピー
        let dirty = item.base_hash.as_deref() != Some(local.as_str());
        if !dirty {
            let same = match (self.0.server.stat(target, path).await?, item.base) {
                (Some(now), Some(base)) if now.tag == base.tag => (now.strong && base.strong) || sync::server_hash(&self.0.server, store, id, target, path).await? == local,
                _ => false,
            };
            if !same {
                return Ok(None);
            }
        }
        record.touched = now_ms();
        store.save(id, &record)?;
        if dirty {
            self.fire(id.to_string());
        }
        Ok(Some(file))
    }
}

/// ファイルのコピーを用意して、そのパスを返す（開くのは呼ぶ側）
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn edits_open(app: AppHandle, edits: State<'_, Edits>, jobs: State<'_, Jobs>, proto: Proto, place: String, base: String, place_name: String, path: String, job: Option<String>) -> FsResult<String> {
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let progress = reporter(app, job.clone());
    let target = Target { proto, place, base };
    let file = run_job(&jobs, job.as_deref(), edits.open(target, place_name, &path, progress)).await?;
    #[cfg(target_os = "android")]
    edits.0.hold.lock().unwrap().get_or_insert_with(tauri_plugin_fixplor_storage::ForegroundOperation::start);
    Ok(crate::fs::name::wire(file))
}

/// 「アプリを選択して開く」の一覧。開く前なので、名前だけで選ぶ
#[tauri::command]
pub async fn edits_apps(edits: State<'_, Edits>, name: String) -> FsResult<Option<Vec<crate::fs::OpenApp>>> {
    let file = edits.0.store.root.join(local_file_name(&name));
    crate::blocking("edits_apps", move || crate::fs::open_with_apps(&file)).await
}

#[tauri::command]
pub async fn edits_status(edits: State<'_, Edits>) -> FsResult<Status> {
    let mut notices = Vec::new();
    for id in edits.0.store.ids() {
        if !edits.0.store.load(&id).is_ok_and(|r| !r.notices.is_empty()) {
            continue;
        }
        // 送っている最中のものは、送り終えた後のイベントで取る
        let lock = edits.lock_of(&id);
        let Ok(_one) = lock.try_lock() else { continue };
        if let Ok(mut record) = edits.0.store.load(&id) {
            notices.append(&mut record.notices);
            edits.0.store.save(&id, &record)?;
        }
    }
    let items = edits.0.status.lock().unwrap().values().flatten().cloned().collect();
    Ok(Status { items, notices, found_old: old::untold(&edits.0.old), quit: edits.0.quit_asked.swap(false, Ordering::Relaxed) })
}

/// 画面が前に出た（Android は、後ろに回ったことも）
#[tauri::command]
pub fn edits_front(edits: State<'_, Edits>, visible: bool) {
    #[cfg(target_os = "android")]
    edits.0.in_front.store(visible, Ordering::Relaxed);
    if visible {
        edits.rescan();
        edits.idle();
    }
}

/// 場所につながった。送れていないものを送り直す
#[tauri::command]
pub fn edits_retry(edits: State<'_, Edits>, place: String) {
    let waiting = |s: &Shown| s.place == place && !(s.sending || s.editing || s.manual);
    let ids: Vec<String> = edits.0.status.lock().unwrap().iter().filter(|(_, shown)| shown.iter().any(waiting)).map(|(id, _)| id.clone()).collect();
    for id in ids {
        edits.fire(id);
    }
}

/// ダウンロードのフォルダ。OS に指定が無いデスクトップ（`user-dirs.dirs` の無い Linux）でも取り出せるように、ホームの下を使う
fn downloads() -> FsResult<PathBuf> {
    let dir = if cfg!(target_os = "android") { Some(PathBuf::from("/storage/emulated/0/Download")) } else { dirs::download_dir().or_else(|| dirs::home_dir().map(|home| home.join("Downloads"))) };
    dir.ok_or_else(|| FsError::new("not_found", "ダウンロードのフォルダがありません"))
}

/// `from` を、ダウンロードのフォルダへ新しい名前で写す。写した名前を返す
fn save_copy(from: &Path, dir: &Path) -> FsResult<String> {
    std::fs::create_dir_all(dir).map_err(|e| FsError::io(&e, dir))?;
    let name = crate::fs::name::wire(from.file_name().ok_or_else(|| FsError::new("invalid", "ファイルではありません"))?);
    let mut source = std::fs::File::open(from).map_err(|e| FsError::io(&e, from))?;
    for n in 1..1000 {
        let candidate = if n == 1 { name.clone() } else { sync::other_name(&name, &n.to_string(), 1) };
        let to = dir.join(local_file_name(&candidate));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&to) {
            Ok(mut out) => {
                std::io::copy(&mut source, &mut out).map_err(|e| FsError::io(&e, &to))?;
                return Ok(crate::fs::name::shown(&crate::fs::name::wire(to.file_name().unwrap_or_default())));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(FsError::io(&e, &to)),
        }
    }
    Err(FsError::new("exists", "同じ名前があります"))
}

/// 利用者が「送る」を押した。書き込み中でも、一時のような名前でも送る
#[tauri::command]
pub async fn edits_send(edits: State<'_, Edits>, id: String, file: String) -> FsResult<()> {
    let lock = edits.lock_of(&id);
    let _one = lock.lock().await;
    sync::request(&edits.0.store, &id, &file)?;
    edits.send(&id, Some(&file)).await;
    edits.idle();
    Ok(())
}

/// 送れていないファイルを、ダウンロードのフォルダへ写す。写した名前を返す
#[tauri::command]
pub async fn edits_save(edits: State<'_, Edits>, id: String, file: String) -> FsResult<String> {
    let lock = edits.lock_of(&id);
    let _one = lock.lock().await;
    let from = edits.0.store.file(&id, &file).filter(|f| f.is_file()).ok_or_else(|| FsError::new("not_found", "ファイルがありません"))?;
    let dir = downloads()?;
    crate::blocking("edits_save", move || save_copy(&from, &dir)).await
}

/// 送れていない 1 つのファイルを削除する
#[tauri::command]
pub async fn edits_discard(edits: State<'_, Edits>, id: String, file: String) -> FsResult<()> {
    let lock = edits.lock_of(&id);
    let _one = lock.lock().await;
    if sync::discard(&edits.0.store, &id, &file)? {
        edits.0.watcher.remove(&edits.0.store.files(&id));
    }
    let shown = edits.unsent(&id).await;
    edits.set_status(&id, shown);
    Ok(())
}

#[tauri::command]
pub async fn edits_old(edits: State<'_, Edits>) -> FsResult<Vec<old::Old>> {
    let dir = edits.0.old.clone();
    crate::blocking("edits_old", move || Ok(old::list(&dir))).await
}

#[tauri::command]
pub async fn edits_old_save(edits: State<'_, Edits>, id: String, name: String) -> FsResult<String> {
    let file = old::path(&edits.0.old, &id, &name)?;
    let dir = downloads()?;
    crate::blocking("edits_old_save", move || save_copy(&file, &dir)).await
}

#[tauri::command]
pub async fn edits_old_discard(edits: State<'_, Edits>, id: String, name: String) -> FsResult<()> {
    let dir = edits.0.old.clone();
    crate::blocking("edits_old_discard", move || old::discard(&dir, &id, &name)).await
}
