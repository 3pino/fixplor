//! コピーのフォルダを見て、書き終えた合図を受けたら、送る側へ渡す。
//!
//! 書きかけは送らない。書き終えたかは、時間では決めない:
//!  - 別の名前に書いてから置き換える保存は、名前の付け替えで分かる
//!  - その場で書き換える保存は、Linux と Android は閉じた通知。通知がまだのものは、書き込みで開いている
//!    プログラムがあるかをカーネルに聞く（読み取りのリース）。Windows は閉じた通知が無いので、`PROBE` ごとに共有の指定で確認する

use super::sync::lock_or_swap;
use notify::event::{AccessKind, AccessMode, ModifyKind, RenameMode};
use notify::{EventKind, RecursiveMode, Watcher as _};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Windows で、書き込みで開いているプログラムが無いかを確認する間隔
const PROBE: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    /// 書き込みで開いていたプログラムが閉じた
    Closed,
    /// 別の名前から付け替えて置かれた
    Replaced,
    /// 書き換わったが、書き終えたかは分からない
    Changed,
    Removed,
}

fn signal_of(kind: &EventKind) -> Option<Signal> {
    match kind {
        EventKind::Access(AccessKind::Close(AccessMode::Write)) => Some(Signal::Closed),
        EventKind::Modify(ModifyKind::Name(RenameMode::To | RenameMode::Both)) => Some(Signal::Replaced),
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) | EventKind::Remove(_) => Some(Signal::Removed),
        EventKind::Modify(ModifyKind::Metadata(_)) | EventKind::Access(_) | EventKind::Other => None,
        _ => Some(Signal::Changed),
    }
}

/// コピーの id と、その中のファイルの名前（`fs::name` の形）
type Key = (String, String);

#[derive(Default)]
struct Seen {
    /// 付け替えで置かれて、その後は書き換わっていないファイル（中身は揃っている）
    replaced: Mutex<HashSet<Key>>,
    /// 書き換わって、閉じた通知がまだ来ていないファイル
    open: Mutex<HashSet<Key>>,
    /// 閉じた通知が来て、その後は書き換わっていないファイル
    closed: Mutex<HashSet<Key>>,
}

impl Seen {
    /// 書きかけかもしれないか
    fn held(&self, root: &Path, key: &Key) -> bool {
        if self.replaced.lock().unwrap().contains(key) {
            return false;
        }
        let Some(name) = crate::fs::name::os(&key.1) else { return false };
        self.writing(&root.join(&key.0).join("file").join(name), key)
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn writing(&self, path: &Path, key: &Key) -> bool {
        // 閉じた通知は、カーネルが閉じ終える前に届く。ここでリースを聞くと、開いていると答えられて、次の合図も来ない
        if self.closed.lock().unwrap().contains(key) {
            #[cfg(target_os = "linux")]
            return open_for_writing(path);
            #[cfg(target_os = "android")]
            return false;
        }
        if let Some(writing) = leased_by_writer(path) {
            return writing;
        }
        // リースの無いファイルシステム。`/proc` には別のユーザーのプロセスが見えないので、閉じた通知がまだのものも書きかけとする
        #[cfg(target_os = "linux")]
        return self.open.lock().unwrap().contains(key) || open_for_writing(path);
        #[cfg(target_os = "android")]
        return self.open.lock().unwrap().contains(key);
    }

    #[cfg(windows)]
    fn writing(&self, path: &Path, _: &Key) -> bool {
        use std::os::windows::fs::OpenOptionsExt;
        const SHARE_READ_AND_DELETE: u32 = 0x1 | 0x4;
        const SHARING_VIOLATION: i32 = 32;
        // 書き込みを共有しないで開けなければ、書き込みで開いているものがある
        let opened = std::fs::OpenOptions::new().read(true).share_mode(SHARE_READ_AND_DELETE).open(path);
        opened.is_err_and(|e| e.raw_os_error() == Some(SHARING_VIOLATION))
    }

    #[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
    fn writing(&self, _: &Path, key: &Key) -> bool {
        self.open.lock().unwrap().contains(key)
    }
}

/// `path` を書き込みで開いているプログラムがあるか。読み取りのリースは、書き込みで開いているものがあると取れない。
/// プロセスのユーザーによらず分かる。聞けなければ None
#[cfg(any(target_os = "linux", target_os = "android"))]
fn leased_by_writer(path: &Path) -> Option<bool> {
    use std::os::fd::AsRawFd;
    // libc には無い（どの CPU でも 10）
    const F_SETSIG: libc::c_int = 10;
    let file = std::fs::File::open(path).ok()?;
    let fd = file.as_raw_fd();
    // SAFETY: 開いているファイルへの fcntl
    unsafe {
        // リースを外すまでの一瞬に書き込みで開かれると、信号が来る。既定の SIGIO はアプリを終わらせるので、
        // 既定で無視される信号に変える
        if libc::fcntl(fd, F_SETSIG, libc::SIGURG) != 0 {
            return None;
        }
        if libc::fcntl(fd, libc::F_SETLEASE, libc::F_RDLCK) == 0 {
            libc::fcntl(fd, libc::F_SETLEASE, libc::F_UNLCK);
            return Some(false);
        }
    }
    (std::io::Error::last_os_error().raw_os_error() == Some(libc::EAGAIN)).then_some(true)
}

/// このユーザーのプロセスが、`path` を書き込みで開いているか
#[cfg(target_os = "linux")]
fn open_for_writing(path: &Path) -> bool {
    // `/proc` の指す先は、リンクをたどった後のパス
    let Ok(path) = std::fs::canonicalize(path) else { return false };
    let writable = |info: &Path| {
        let flags = std::fs::read_to_string(info).ok().and_then(|text| text.lines().find_map(|l| l.strip_prefix("flags:").and_then(|f| u32::from_str_radix(f.trim(), 8).ok())));
        // 下の 2 ビットは、読み取り専用なら 0
        flags.is_some_and(|f| f & 3 != 0)
    };
    let Ok(processes) = std::fs::read_dir("/proc") else { return false };
    processes.flatten().filter(|p| p.file_name().as_encoded_bytes().iter().all(u8::is_ascii_digit)).any(|p| {
        let Ok(fds) = std::fs::read_dir(p.path().join("fd")) else { return false };
        fds.flatten().any(|fd| std::fs::read_link(fd.path()).is_ok_and(|to| to == path) && writable(&p.path().join("fdinfo").join(fd.file_name())))
    })
}

/// 合図の受け取り
#[derive(Default)]
struct Pending {
    /// 閉じた通知が無いので、書き込みで開いているプログラムを確認し続ける（Windows）
    probe: bool,
    waiting: HashMap<String, Waiting>,
    /// 書き換わったことを伝えたコピー（書き終えるまで、もう伝えない）
    told: HashSet<String>,
}

struct Waiting {
    due: Instant,
    files: HashSet<String>,
    /// 書き込み中であることを、送る側へ伝えた
    told: bool,
}

impl Pending {
    /// 合図を受ける。送る側へ渡すコピーがあれば返す
    fn on(&mut self, seen: &Seen, key: Key, signal: Signal, now: Instant) -> Option<String> {
        if signal == Signal::Changed {
            seen.replaced.lock().unwrap().remove(&key);
            seen.closed.lock().unwrap().remove(&key);
            seen.open.lock().unwrap().insert(key.clone());
            let (id, file) = key;
            if self.probe {
                self.waiting.entry(id).or_insert_with(|| Waiting { due: now + PROBE, files: HashSet::new(), told: false }).files.insert(file);
                return None;
            }
            return self.told.insert(id.clone()).then_some(id);
        }
        seen.open.lock().unwrap().remove(&key);
        let id = key.0.clone();
        match signal {
            Signal::Closed => {
                seen.closed.lock().unwrap().insert(key);
            }
            Signal::Replaced => {
                seen.closed.lock().unwrap().remove(&key);
                seen.replaced.lock().unwrap().insert(key);
            }
            _ => {
                seen.closed.lock().unwrap().remove(&key);
                seen.replaced.lock().unwrap().remove(&key);
            }
        }
        self.told.remove(&id);
        Some(id)
    }

    /// 書き込み中で送らなかったファイル。閉じた通知が無ければ、確認し続ける
    fn wait(&mut self, (id, file): Key, now: Instant) {
        if self.probe {
            let w = self.waiting.entry(id).or_insert_with(|| Waiting { due: now + PROBE, files: HashSet::new(), told: true });
            w.files.insert(file);
            w.told = true;
        }
    }

    fn next(&self) -> Option<Instant> {
        self.waiting.values().map(|w| w.due).min()
    }

    /// 確認の時になったもののうち、送る側へ渡すコピー（書き終えたものがある・書き込み中をまだ伝えていない）
    fn due(&mut self, now: Instant, held: impl Fn(&str, &str) -> bool) -> Vec<String> {
        let mut ready = Vec::new();
        self.waiting.retain(|id, w| {
            if w.due > now {
                return true;
            }
            let before = w.files.len();
            w.files.retain(|file| held(id, file));
            if w.files.len() < before || !w.told {
                w.told = true;
                ready.push(id.clone());
            }
            w.due = now + PROBE;
            !w.files.is_empty()
        });
        ready
    }
}

enum Message {
    Signal(Key, Signal),
    Wait(Key),
}

/// `<root>/<id>/file/<name>` の id と名前
fn parts(path: &Path) -> Option<Key> {
    let file = crate::fs::name::wire(path.file_name()?);
    let id = path.parent()?.parent()?.file_name()?.to_str()?.to_string();
    Some((id, file))
}

pub struct Watcher {
    inner: Mutex<Option<notify::RecommendedWatcher>>,
    root: PathBuf,
    seen: Arc<Seen>,
    tx: Sender<Message>,
}

impl Watcher {
    /// `root` の下のコピーを見る。送るかもしれないコピーの id を `fire` へ渡す
    pub fn start(root: PathBuf, fire: impl Fn(String) + Send + 'static) -> Self {
        let (tx, rx) = channel::<Message>();
        let seen = Arc::<Seen>::default();
        let (theirs, under) = (seen.clone(), root.clone());
        std::thread::spawn(move || {
            let mut pending = Pending { probe: cfg!(windows), ..Pending::default() };
            loop {
                let received = match pending.next() {
                    Some(due) => rx.recv_timeout(due.saturating_duration_since(Instant::now())),
                    None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                };
                match received {
                    Ok(Message::Signal(key, signal)) => {
                        if let Some(id) = pending.on(&theirs, key, signal, Instant::now()) {
                            fire(id);
                        }
                    }
                    Ok(Message::Wait(key)) => pending.wait(key, Instant::now()),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
                for id in pending.due(Instant::now(), |id, file| theirs.held(&under, &(id.to_string(), file.to_string()))) {
                    fire(id);
                }
            }
        });
        Self { inner: Mutex::new(new_watcher(tx.clone())), root, seen, tx }
    }

    /// 見られなくても、起動と画面を前に出した時の確認で送る
    pub fn add(&self, dir: &Path) {
        if let Some(w) = self.inner.lock().unwrap().as_mut() {
            if let Err(e) = w.watch(dir, RecursiveMode::NonRecursive) {
                eprintln!("Fixplor: 開いたファイルの変更を見られません: {e}");
            }
        }
    }

    pub fn remove(&self, dir: &Path) {
        if let Some(w) = self.inner.lock().unwrap().as_mut() {
            let _ = w.unwatch(dir);
        }
    }

    /// コピーの `file` が、書きかけかもしれないか
    pub fn held(&self, id: &str, file: &str) -> bool {
        self.seen.held(&self.root, &(id.to_string(), file.to_string()))
    }

    /// 書き込み中で送らなかった。書き終えたら、もう一度 `fire` へ渡す
    pub fn wait(&self, id: &str, file: &str) {
        let _ = self.tx.send(Message::Wait((id.to_string(), file.to_string())));
    }

}

fn new_watcher(tx: Sender<Message>) -> Option<notify::RecommendedWatcher> {
    let handler = move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        // 名前の付け替えは、元と先の順。置かれた側は、先の名前で見る
        let Some((id, file)) = event.paths.last().and_then(|p| parts(p)) else { return };
        if lock_or_swap(&file) {
            return;
        }
        if let Some(signal) = signal_of(&event.kind) {
            let _ = tx.send(Message::Signal((id, file), signal));
        }
    };
    match notify::recommended_watcher(handler) {
        Ok(w) => Some(w),
        Err(e) => {
            eprintln!("Fixplor: 開いたファイルの変更を見られません: {e}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(file: &str) -> Key {
        ("a".into(), file.into())
    }

    #[test]
    fn a_change_is_told_once_until_the_writing_ends() {
        let (mut p, seen, now) = (Pending::default(), Seen::default(), Instant::now());
        assert_eq!(p.on(&seen, key("x"), Signal::Changed, now).as_deref(), Some("a"));
        assert_eq!(p.on(&seen, key("x"), Signal::Changed, now), None);
        assert!(seen.open.lock().unwrap().contains(&key("x")));
        assert_eq!(p.on(&seen, key("x"), Signal::Closed, now).as_deref(), Some("a"));
        assert!(seen.open.lock().unwrap().is_empty());
        assert_eq!(p.next(), None);
    }

    #[test]
    fn a_file_renamed_into_place_is_complete_until_it_is_written_again() {
        let (mut p, seen, now) = (Pending::default(), Seen::default(), Instant::now());
        assert_eq!(p.on(&seen, key("x"), Signal::Replaced, now).as_deref(), Some("a"));
        assert!(!seen.held(Path::new("/nowhere"), &key("x")));
        assert!(seen.replaced.lock().unwrap().contains(&key("x")));
        p.on(&seen, key("x"), Signal::Changed, now);
        assert!(seen.replaced.lock().unwrap().is_empty());
    }

    #[test]
    fn where_closing_is_not_told_it_is_sent_only_once_no_program_writes_however_long_that_takes() {
        let (mut p, seen, start) = (Pending { probe: true, ..Pending::default() }, Seen::default(), Instant::now());
        assert_eq!(p.on(&seen, key("x"), Signal::Changed, start), None);
        // 最初の確認で書き込み中なら、その表示のために 1 回渡す
        assert_eq!(p.due(start + PROBE, |_, _| true), ["a"]);
        assert!(p.due(start + Duration::from_secs(3600), |_, _| true).is_empty());
        assert_eq!(p.due(start + Duration::from_secs(7200), |_, _| false), ["a"]);
        assert_eq!(p.next(), None);
        // 送る側が、書き込み中で送らなかったもの
        p.wait(key("x"), start);
        assert!(p.due(start + PROBE, |_, _| true).is_empty());
        assert_eq!(p.due(start + PROBE * 2, |_, _| false), ["a"]);
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn a_changed_file_is_held_until_it_is_closed_even_if_the_writer_cannot_be_seen() {
        let (mut p, seen, now) = (Pending::default(), Seen::default(), Instant::now());
        p.on(&seen, key("x"), Signal::Changed, now);
        assert!(seen.held(Path::new("/nowhere"), &key("x")));
        p.on(&seen, key("x"), Signal::Closed, now);
        assert!(!seen.held(Path::new("/nowhere"), &key("x")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_file_whose_length_was_changed_without_opening_it_is_not_held() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("a").join("file");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("x"), "first").unwrap();
        let (mut p, seen, now) = (Pending::default(), Seen::default(), Instant::now());
        // `truncate` は書き換わった通知のみで、閉じた通知は来ない
        p.on(&seen, key("x"), Signal::Changed, now);
        assert!(!seen.held(root.path(), &key("x")));
        let writing = std::fs::OpenOptions::new().append(true).open(dir.join("x")).unwrap();
        assert!(seen.held(root.path(), &key("x")));
        drop(writing);
        assert!(!seen.held(root.path(), &key("x")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_file_a_program_has_open_for_writing_is_held() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("copy").join("file");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("note.txt");
        std::fs::write(&path, "first").unwrap();
        let (seen, key) = (Seen::default(), ("copy".to_string(), "note.txt".to_string()));
        assert!(!seen.held(root.path(), &key));
        let reading = std::fs::File::open(&path).unwrap();
        assert!(!seen.held(root.path(), &key));
        let writing = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        assert!(seen.held(root.path(), &key));
        drop(writing);
        assert!(!seen.held(root.path(), &key));
        drop(reading);
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn saving_in_place_and_by_replacing_are_both_seen() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("copy").join("file");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("note.txt"), "first").unwrap();
        let (tx, rx) = channel::<String>();
        let watcher = Watcher::start(root.path().to_path_buf(), move |id| {
            let _ = tx.send(id);
        });
        watcher.add(&dir);
        let wait = Duration::from_secs(5);
        std::fs::write(dir.join("note.txt"), "second").unwrap();
        assert_eq!(rx.recv_timeout(wait).unwrap(), "copy");
        while rx.recv_timeout(Duration::from_millis(200)).is_ok() {}
        std::fs::write(dir.join("note.txt.tmp"), "third").unwrap();
        std::fs::rename(dir.join("note.txt.tmp"), dir.join("note.txt")).unwrap();
        assert_eq!(rx.recv_timeout(wait).unwrap(), "copy");
        // 置き換えで置かれたものは、開いているプログラムがあっても、送れる
        let _writing = std::fs::OpenOptions::new().append(true).open(dir.join("note.txt")).unwrap();
        while rx.recv_timeout(Duration::from_millis(200)).is_ok() {}
        assert!(!watcher.held("copy", "note.txt"));
    }
}
