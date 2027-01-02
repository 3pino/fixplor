//! コピーのフォルダを見て、書き終えた合図を受けたら、送る側へ渡す。
//!
//! 合図は、確かなものから順に使う:
//!  - 名前の付け替え（別の名前に書いてから置き換える保存）と、書き込みで開いたファイルを閉じた通知（Linux・Android）
//!  - Windows は閉じた通知が無いので、変化の後、書き込みで開いているプログラムが無くなったこと
//!  - 閉じないアプリでは、上の合図が来ないので、変化の通知が `QUIET` の間無いこと（早すぎても、次の保存で送り直す）

use super::sync::ignored;
use notify::event::{AccessKind, AccessMode, ModifyKind, RenameMode};
use notify::{EventKind, RecursiveMode, Watcher as _};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const QUIET: Duration = Duration::from_secs(3);
/// Windows で、書き込みで開いているプログラムが無いかを確認する間隔
const PROBE: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    /// 書き終えた
    Saved,
    /// 変わったが、書き終えたかは分からない
    Changed,
}

fn signal_of(kind: &EventKind, file: &str) -> Option<Signal> {
    let signal = match kind {
        EventKind::Access(AccessKind::Close(AccessMode::Write)) => Signal::Saved,
        EventKind::Modify(ModifyKind::Name(RenameMode::To | RenameMode::Both)) => Signal::Saved,
        EventKind::Modify(ModifyKind::Metadata(_)) | EventKind::Access(_) | EventKind::Other => return None,
        _ => Signal::Changed,
    };
    // 保存の途中に使う別の名前のファイルは、閉じても、保存の終わりではない
    Some(if ignored(file) { Signal::Changed } else { signal })
}

/// 合図を待っているコピー
#[derive(Default)]
struct Pending {
    /// 書き込みで開いているプログラムを確認する（Windows）
    probe: bool,
    waiting: HashMap<String, Waiting>,
}

struct Waiting {
    /// 次に確認する時
    due: Instant,
    /// 最後の変化の時
    last: Instant,
    saved: bool,
}

impl Pending {
    fn on(&mut self, id: String, signal: Signal, now: Instant) {
        let probe = self.probe;
        let w = self.waiting.entry(id).or_insert(Waiting { due: now, last: now, saved: false });
        w.last = now;
        w.saved = signal == Signal::Saved;
        w.due = match signal {
            Signal::Saved => now,
            Signal::Changed => now + if probe { PROBE } else { QUIET },
        };
    }

    fn next(&self) -> Option<Instant> {
        self.waiting.values().map(|w| w.due).min()
    }

    /// 送る時になったもの
    fn due(&mut self, now: Instant, writing: impl Fn(&str) -> bool) -> Vec<String> {
        let mut ready = Vec::new();
        let probe = self.probe;
        self.waiting.retain(|id, w| {
            if w.due > now {
                return true;
            }
            if !w.saved && probe && now < w.last + QUIET && writing(id) {
                w.due = (now + PROBE).min(w.last + QUIET);
                return true;
            }
            ready.push(id.clone());
            false
        });
        ready
    }
}

/// `dir` の中に、他のプログラムが書き込みで開いているファイルがあるか
#[cfg(windows)]
fn writing(dir: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    const SHARE_READ_AND_DELETE: u32 = 0x1 | 0x4;
    const SHARING_VIOLATION: i32 = 32;
    let Ok(rd) = std::fs::read_dir(dir) else { return false };
    rd.flatten().filter(|e| !ignored(&crate::fs::name::wire(e.file_name()))).any(|e| {
        // 書き込みを共有しないで開けなければ、書き込みで開いているものがある
        let opened = std::fs::OpenOptions::new().read(true).share_mode(SHARE_READ_AND_DELETE).open(e.path());
        opened.is_err_and(|e| e.raw_os_error() == Some(SHARING_VIOLATION))
    })
}

#[cfg(not(windows))]
fn writing(_: &Path) -> bool {
    false
}

/// `<root>/<id>/file/<name>` の id と名前
fn parts(path: &Path) -> Option<(String, String)> {
    let file = crate::fs::name::wire(path.file_name()?);
    let id = path.parent()?.parent()?.file_name()?.to_str()?.to_string();
    Some((id, file))
}

pub struct Watcher {
    inner: Mutex<Option<notify::RecommendedWatcher>>,
}

impl Watcher {
    /// `root` の下のコピーを見る。書き終えたら、コピーの id を `fire` へ渡す
    pub fn start(root: PathBuf, fire: impl Fn(String) + Send + 'static) -> Self {
        let (tx, rx) = channel::<(String, Signal)>();
        std::thread::spawn(move || {
            let mut pending = Pending { probe: cfg!(windows), ..Pending::default() };
            loop {
                let received = match pending.next() {
                    Some(due) => rx.recv_timeout(due.saturating_duration_since(Instant::now())),
                    None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                };
                match received {
                    Ok((id, signal)) => pending.on(id, signal, Instant::now()),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
                for id in pending.due(Instant::now(), |id| writing(&root.join(id).join("file"))) {
                    fire(id);
                }
            }
        });
        Self { inner: Mutex::new(new_watcher(tx)) }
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
}

fn new_watcher(tx: Sender<(String, Signal)>) -> Option<notify::RecommendedWatcher> {
    let handler = move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        // 名前の付け替えは、元と先の順。保存の終わりは、先の名前で見る
        let Some((id, file)) = event.paths.last().and_then(|p| parts(p)) else { return };
        if let Some(signal) = signal_of(&event.kind, &file) {
            let _ = tx.send((id, signal));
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
    use notify::event::DataChange;

    fn fired(pending: &mut Pending, now: Instant, writing: bool) -> Vec<String> {
        pending.due(now, |_| writing)
    }

    #[test]
    fn a_finished_write_is_sent_at_once_and_others_after_a_quiet_time() {
        let (mut p, start) = (Pending::default(), Instant::now());
        p.on("a".into(), Signal::Saved, start);
        assert_eq!(fired(&mut p, start, false), ["a"]);
        p.on("b".into(), Signal::Changed, start);
        assert!(fired(&mut p, start + QUIET - Duration::from_millis(1), false).is_empty());
        p.on("b".into(), Signal::Changed, start + Duration::from_secs(2));
        assert!(fired(&mut p, start + QUIET, false).is_empty());
        assert_eq!(fired(&mut p, start + Duration::from_secs(2) + QUIET, false), ["b"]);
        assert_eq!(p.next(), None);
    }

    #[test]
    fn where_closing_is_not_told_it_waits_until_no_program_writes() {
        let (mut p, start) = (Pending { probe: true, ..Pending::default() }, Instant::now());
        p.on("a".into(), Signal::Changed, start);
        assert!(fired(&mut p, start + PROBE, true).is_empty());
        assert_eq!(fired(&mut p, start + PROBE * 2, false), ["a"]);
        // 開いたままのアプリでは、静かになったら送る
        p.on("b".into(), Signal::Changed, start);
        assert!(fired(&mut p, start + PROBE, true).is_empty());
        assert_eq!(fired(&mut p, start + QUIET, true), ["b"]);
    }

    #[test]
    fn closing_a_file_used_while_saving_is_not_the_end_of_a_save() {
        let close = EventKind::Access(AccessKind::Close(AccessMode::Write));
        assert_eq!(signal_of(&close, "note.txt"), Some(Signal::Saved));
        assert_eq!(signal_of(&close, "note.txt.tmp"), Some(Signal::Changed));
        assert_eq!(signal_of(&EventKind::Modify(ModifyKind::Data(DataChange::Any)), "note.txt"), Some(Signal::Changed));
        assert_eq!(signal_of(&EventKind::Access(AccessKind::Close(AccessMode::Read)), "note.txt"), None);
        assert_eq!(signal_of(&EventKind::Access(AccessKind::Open(AccessMode::Any)), "note.txt"), None);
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
        // 閉じた通知で、静かになるのを待たずに送る
        let wait = QUIET - Duration::from_secs(1);
        std::fs::write(dir.join("note.txt"), "second").unwrap();
        assert_eq!(rx.recv_timeout(wait).unwrap(), "copy");
        while rx.recv_timeout(Duration::from_millis(200)).is_ok() {}
        std::fs::write(dir.join("note.txt.tmp"), "third").unwrap();
        std::fs::rename(dir.join("note.txt.tmp"), dir.join("note.txt")).unwrap();
        assert_eq!(rx.recv_timeout(wait).unwrap(), "copy");
    }
}
