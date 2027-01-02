//! inotify でフォルダを 1 つ監視する

use super::Changed;
use notify::event::{AccessKind, AccessMode, ModifyKind};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub struct Watch {
    _watcher: RecommendedWatcher,
    alive: Arc<AtomicBool>,
}

impl Watch {
    /// フォルダ自身が消えた・移った後は、監視し直す
    pub fn alive(&self) -> bool {
        self.alive.load(Ordering::Relaxed)
    }
}

/// inotify が伝えるのは、このデバイスを通った変更だけ。ネットワークのフォルダは、他のデバイスの変更が届かない
pub fn unnoticed(dir: &Path) -> bool {
    crate::fs::is_remote(dir)
}

pub fn watch(dir: &Path, changed: Changed) -> Option<Watch> {
    let alive = Arc::new(AtomicBool::new(true));
    let (own, flag) = (dir.to_path_buf(), alive.clone());
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
        let Ok(event) = event else { return changed() };
        match event.kind {
            // 一覧を読むとフォルダやファイルを開くので、開いただけのことは変更にしない
            EventKind::Access(AccessKind::Close(AccessMode::Write)) => {}
            EventKind::Access(_) => return,
            EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)) if event.paths.contains(&own) => flag.store(false, Ordering::Relaxed),
            _ => {}
        }
        changed();
    })
    .ok()?;
    watcher.watch(dir, RecursiveMode::NonRecursive).ok()?;
    Some(Watch { _watcher: watcher, alive })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    fn watched(dir: &Path) -> (Watch, mpsc::Receiver<()>) {
        let (tx, rx) = mpsc::channel();
        let changed = Arc::new(move || {
            let _ = tx.send(());
        });
        let watch = watch(dir, changed).unwrap();
        (watch, rx)
    }

    fn told(rx: &mpsc::Receiver<()>) -> bool {
        let told = rx.recv_timeout(Duration::from_secs(5)).is_ok();
        std::thread::sleep(Duration::from_millis(100));
        while rx.try_recv().is_ok() {}
        told
    }

    #[test]
    fn changes_are_told_and_reading_is_not() {
        let tmp = tempfile::tempdir().unwrap();
        let (watch, rx) = watched(tmp.path());
        let file = tmp.path().join("a.txt");
        std::fs::write(&file, "1").unwrap();
        assert!(told(&rx));
        std::fs::read_dir(tmp.path()).unwrap().count();
        std::fs::read(&file).unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(500)).is_err());
        std::fs::rename(&file, tmp.path().join("b.txt")).unwrap();
        assert!(told(&rx));
        std::fs::remove_file(tmp.path().join("b.txt")).unwrap();
        assert!(told(&rx));
        assert!(watch.alive());
    }

    #[test]
    fn a_watched_folder_that_goes_away_ends_the_watch() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("d");
        std::fs::create_dir(&dir).unwrap();
        let (watch, rx) = watched(&dir);
        std::fs::rename(&dir, tmp.path().join("e")).unwrap();
        assert!(told(&rx));
        assert!(!watch.alive());
    }
}
