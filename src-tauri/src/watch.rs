//! 画面に出ているフォルダを監視し、他のアプリの変更を一覧に届ける（画面の側は `src/lib/folderWatch.ts`）。
//!
//! 伝えるのは「どのフォルダが変わったか」だけで、中身は画面が読み直す。他のデバイスの変更が監視に届かない場所
//! （WebDAV・SFTP・FTPと、`fs_unnoticed` が答えるマウント）は、見えているあいだ画面が読み直し続ける。

use crate::webdav::commands::Conns;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;
use tokio_util::sync::CancellationToken;

#[cfg(target_os = "linux")]
#[path = "watch/linux.rs"]
mod local;
#[cfg(windows)]
#[path = "watch/windows.rs"]
mod local;
#[cfg(not(any(windows, target_os = "linux")))]
mod local {
    pub struct Watch;
    impl Watch {
        pub fn alive(&self) -> bool {
            true
        }
    }
    pub fn watch(_dir: &std::path::Path, _changed: super::Changed) -> Option<Watch> {
        None
    }
    pub fn unnoticed(_dir: &std::path::Path) -> bool {
        false
    }
}

/// 監視しているフォルダが変わったら呼ぶ
type Changed = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone, PartialEq, serde::Deserialize)]
#[serde(untagged)]
enum Target {
    Smb { place: String, base: String, path: String },
    Local { path: String },
}

#[derive(serde::Deserialize)]
pub struct Item {
    /// 画面が付ける名前。変更はこれで伝える
    key: String,
    #[serde(flatten)]
    target: Target,
}

struct Smb {
    stop: CancellationToken,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
    running: Arc<AtomicBool>,
}

impl Drop for Smb {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

enum Handle {
    Local(local::Watch),
    Smb(Smb),
}

impl Handle {
    fn alive(&self) -> bool {
        match self {
            Handle::Local(w) => w.alive(),
            Handle::Smb(w) => w.running.load(Ordering::Relaxed),
        }
    }
}

struct Window {
    /// The channel of the latest call, which every watch of the window answers through. A channel lives only as long
    /// as this side holds the one that came with its call: dropping it tells the screen to stop listening
    channel: Arc<Mutex<Channel<String>>>,
    watches: HashMap<String, (Target, Handle)>,
}

/// ウィンドウごとの監視
#[derive(Default)]
pub struct Watching(Mutex<HashMap<String, Window>>);

impl Watching {
    /// ウィンドウが閉じた
    pub fn close(&self, window: &str) {
        self.0.lock().unwrap().remove(window);
    }

    /// The window shows nothing: let go of its folders until it asks again
    pub fn pause(&self, window: &str) {
        if let Some(window) = self.0.lock().unwrap().get_mut(window) {
            window.watches.clear();
        }
    }

    /// SMB のフォルダと、その下の監視をやめて、閉じ終わるまで待つ。開いたままのフォルダがあると、
    /// サーバーがそのフォルダや上のフォルダの移動・削除を断る（または、消したフォルダが残る）
    pub async fn release(&self, place: &str, path: &str) {
        let under = format!("{path}/");
        let mut tasks = Vec::new();
        for window in self.0.lock().unwrap().values_mut() {
            window.watches.retain(|_, (target, handle)| match (target, handle) {
                (Target::Smb { place: p, path: watched, .. }, Handle::Smb(watch)) if p == place && (watched == path || watched.starts_with(&under)) => {
                    watch.stop.cancel();
                    tasks.extend(watch.task.take());
                    false
                }
                _ => true,
            });
        }
        for task in tasks {
            let _ = task.await;
        }
    }

    fn set(&self, label: &str, items: Vec<Item>, channel: Channel<String>, conns: &Conns) {
        let mut all = self.0.lock().unwrap();
        let window = all.entry(label.to_string()).or_insert_with(|| Window { channel: Arc::new(Mutex::new(channel.clone())), watches: HashMap::new() });
        *window.channel.lock().unwrap() = channel;
        window.watches.retain(|key, (target, handle)| handle.alive() && items.iter().any(|i| i.key == *key && i.target == *target));
        for Item { key, target } in items {
            if window.watches.contains_key(&key) {
                continue;
            }
            let (channel, name) = (window.channel.clone(), key.clone());
            let changed: Changed = Arc::new(move || {
                let _ = channel.lock().unwrap().send(name.clone());
            });
            let handle = match &target {
                Target::Local { path } => crate::fs::abs(path).ok().and_then(|dir| local::watch(&dir, changed)).map(Handle::Local),
                Target::Smb { place, base, path } => Some(Handle::Smb(watch_smb(conns.clone(), place.clone(), base.clone(), path.clone(), changed))),
            };
            if let Some(handle) = handle {
                window.watches.insert(key, (target, handle));
            }
        }
    }
}

fn watch_smb(conns: Conns, place: String, base: String, path: String, changed: Changed) -> Smb {
    let stop = CancellationToken::new();
    let running = Arc::new(AtomicBool::new(true));
    let (token, flag) = (stop.clone(), running.clone());
    let task = tauri::async_runtime::spawn(async move {
        // 監視できないサーバー・切れた接続は、次に画面が頼んだときに試し直す
        let _ = crate::smbnet::pool::with(&conns, &place, &base, |conn| {
            let (path, token, changed) = (path.clone(), token.clone(), changed.clone());
            async move { crate::smbnet::ops::watch(&conn, &path, token, &*changed).await }
        })
        .await;
        flag.store(false, Ordering::Relaxed);
    });
    Smb { stop, task: Some(task), running }
}

/// このデバイスのパスで開くフォルダのうち、他のデバイスの変更が監視に届かないものか（ネットワークのマウントの一部）。
/// 応答しないマウントで待たされうるので、別のスレッドで調べる
#[tauri::command]
pub async fn fs_unnoticed(path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || crate::fs::abs(&path).is_ok_and(|dir| local::unnoticed(&dir))).await.unwrap_or(false)
}

/// このウィンドウで監視するフォルダを入れ替える。続けて呼んだ順に効くように、同期のコマンドにする（待つ処理は別のスレッドで行う）
#[tauri::command]
pub fn fs_watch(window: tauri::WebviewWindow, watching: tauri::State<'_, Watching>, conns: tauri::State<'_, Conns>, items: Vec<Item>, on_change: Channel<String>) {
    watching.set(window.label(), items, on_change, &conns);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn a_watch_kept_over_calls_answers_through_the_latest_channel() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().to_str().unwrap().to_string();
        let conns = Conns::new(Arc::new(crate::webdav::secret::MemoryStore::default()));
        let watching = Watching::default();
        let ask = || {
            let (tx, rx) = std::sync::mpsc::channel();
            let channel = Channel::new(move |_| {
                let _ = tx.send(());
                Ok(())
            });
            watching.set("main", vec![Item { key: "k".into(), target: Target::Local { path: path.clone() } }], channel, &conns);
            rx
        };
        let first = ask();
        let second = ask();
        // the watch is armed by its own thread on Windows
        std::thread::sleep(std::time::Duration::from_millis(500));
        std::fs::write(tmp.path().join("a"), "1").unwrap();
        second.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert!(first.try_recv().is_err());
    }

    #[test]
    fn a_target_is_read_from_what_the_screen_sends() {
        let items: Vec<Item> = serde_json::from_str(r#"[{"key":"a","path":"/x"},{"key":"b","place":"p","base":"smb://h/","path":"s/d"}]"#).unwrap();
        assert!(matches!(&items[0].target, Target::Local { path } if path == "/x"));
        assert!(matches!(&items[1].target, Target::Smb { path, .. } if path == "s/d"));
    }
}
