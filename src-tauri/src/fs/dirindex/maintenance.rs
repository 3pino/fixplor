//! ローカル索引を操作とは別のスレッドで更新する。通知は変更の手がかりにし、一覧の読み直しに成功してから反映する。

use super::*;
use notify::event::{CreateKind, ModifyKind, RemoveKind};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::borrow::Cow;
use std::collections::VecDeque;

const WATCH_LIMIT: usize = 128;
const QUEUE_LIMIT: usize = 1024;
const BATCH_SIZE: usize = 16;
const TICK: Duration = Duration::from_millis(150);
const RECHECK: Duration = Duration::from_secs(60);
const SAVE_DELAY: Duration = Duration::from_secs(30);
const REBUILD_AFTER_LOSS: Duration = Duration::from_secs(3600);

#[derive(Default)]
pub(super) struct Work {
    parents: Mutex<VecDeque<(PathBuf, bool)>>,
    missed: AtomicBool,
    pub(super) rebuild: AtomicBool,
    pub(super) check: AtomicBool,
}

impl Work {
    /// 同じ親への通知をまとめる。通知元ではディスクを読まない。
    pub(super) fn add(&self, dir: &Path, watch: bool) {
        if !dir.is_absolute() {
            return;
        }
        #[cfg(windows)]
        let normalized: PathBuf = dir.components().collect();
        #[cfg(windows)]
        let dir = normalized.as_path();
        let mut parents = self.parents.lock().unwrap();
        if let Some((_, want_watch)) = parents.iter_mut().find(|(queued, _)| queued == dir) {
            *want_watch |= watch;
        } else if parents.len() < QUEUE_LIMIT {
            parents.push_back((dir.to_path_buf(), watch));
        } else {
            self.missed.store(true, Ordering::Relaxed);
        }
    }

    fn batch(&self) -> Vec<(PathBuf, bool)> {
        let mut parents = self.parents.lock().unwrap();
        let len = parents.len().min(BATCH_SIZE);
        parents.drain(..len).collect()
    }

    fn event(&self, event: notify::Result<Event>) {
        let Ok(event) = event else {
            self.missed.store(true, Ordering::Relaxed);
            return;
        };
        if event.need_rescan() || event.paths.is_empty() {
            self.missed.store(true, Ordering::Relaxed);
        }
        match event.kind {
            EventKind::Create(CreateKind::File) | EventKind::Remove(RemoveKind::File) => return,
            EventKind::Any | EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Any | ModifyKind::Name(_) | ModifyKind::Metadata(_)) => {}
            _ => return,
        }
        for path in event.paths {
            if let Some(parent) = path.parent() {
                self.add(parent, false);
            }
            // 監視中のフォルダ自身の変更（権限変更など）にも対応する。
            self.add(&path, false);
        }
    }
}

#[derive(Default)]
struct Watches {
    watcher: Option<RecommendedWatcher>,
    paths: VecDeque<(PathBuf, bool)>,
}

impl Watches {
    fn new(work: Arc<Work>) -> Self {
        Self { watcher: notify::recommended_watcher(move |event| work.event(event)).ok(), paths: VecDeque::new() }
    }

    fn add(&mut self, path: &Path) {
        let active = if let Some(i) = self.paths.iter().position(|(p, _)| p == path) {
            self.paths.remove(i).unwrap().1
        } else {
            if self.paths.len() == WATCH_LIMIT {
                let (oldest, active) = self.paths.pop_front().unwrap();
                if active {
                    if let Some(watcher) = &mut self.watcher {
                        let _ = watcher.unwatch(&oldest);
                    }
                }
            }
            false
        };
        let active = active || self.watcher.as_mut().is_some_and(|watcher| watcher.watch(path, RecursiveMode::NonRecursive).is_ok());
        // OS で登録できなくても、定期の再検査には残す。
        self.paths.push_back((path.to_path_buf(), active));
    }

    fn pause(&mut self, path: &Path) {
        if let Some((_, active)) = self.paths.iter_mut().find(|(p, _)| p == path) {
            if std::mem::take(active) {
                if let Some(watcher) = &mut self.watcher {
                    let _ = watcher.unwatch(path);
                }
            }
        }
    }

    fn remove(&mut self, path: &Path) {
        self.pause(path);
        self.paths.retain(|(p, _)| p != path);
    }

    fn recheck(&self) -> VecDeque<(PathBuf, bool)> {
        self.paths.iter().map(|(p, active)| (p.clone(), !active)).collect()
    }
}

fn indexed(dirs: &[String], path: &Path) -> bool {
    path.to_str().is_some_and(|dir| dirs.binary_search_by(|p| p.as_str().cmp(dir)).is_ok())
}

fn allowed(roots: &[PathBuf], skip: &HashSet<PathBuf>, ignore: &Ignore, path: &Path) -> bool {
    roots.iter().any(|root| path.starts_with(root) && !ignore.skips_under(root, path)) && !path.ancestors().any(|p| skip.contains(p))
}

/// インデックス作成後に親がリンクへ置き換わっていないか確認する。
fn real_path(path: &Path) -> bool {
    path.ancestors().all(|p| std::fs::symlink_metadata(p).is_ok_and(|meta| is_local_dir(&meta)))
}

pub(super) fn spawn(index: &Arc<DirIndex>, mounts: impl Fn() -> (Vec<PathBuf>, HashSet<PathBuf>) + Send + 'static) {
    let weak = Arc::downgrade(index);
    let work = index.work.clone();
    let _ = std::thread::Builder::new().name("dir-index".into()).spawn(move || {
        lower_priority();
        let mut watches = Watches::new(work.clone());
        let (mut roots, mut skip) = mounts();
        let mut recheck_at = Instant::now() + RECHECK;
        let mut rebuild_at = Instant::now() + MAX_AGE;
        let mut save_at = None;
        let mut first = true;
        #[cfg(windows)]
        let mut service_init_since: Option<Instant> = None;
        // 通知漏れのときは、次のバッチから監視先を少しずつ読み直す。
        let mut recover = VecDeque::new();
        while let Some(index) = weak.upgrade() {
            let now = Instant::now();
            let manual = work.rebuild.load(Ordering::Relaxed);
            let check = work.check.swap(false, Ordering::Relaxed);
            let mut rebuild = manual || now >= rebuild_at || ((first || check) && index.stale(MAX_AGE));
            if manual || now >= recheck_at {
                #[cfg(windows)]
                let (next_roots, next_skip, defer_crawl) = {
                    let (all_roots, skip) = mounts();
                    let cov = super::super::ntfs_service::coverage();
                    let uncovered: Vec<PathBuf> = all_roots
                        .into_iter()
                        .filter(|r| !r.to_str().and_then(super::super::ntfs_service::path_drive_bit).is_some_and(|b| cov.ready_mask & b != 0))
                        .collect();
                    let defer = if cov.running && cov.ready_mask == 0 && !uncovered.is_empty() && !manual {
                        let since = *service_init_since.get_or_insert(now);
                        now.duration_since(since) < Duration::from_secs(15)
                    } else {
                        service_init_since = None;
                        false
                    };
                    (uncovered, skip, defer)
                };
                #[cfg(not(windows))]
                let (next_roots, next_skip, defer_crawl) = {
                    let (r, s) = mounts();
                    (r, s, false)
                };
                rebuild |= roots != next_roots;
                if skip != next_skip {
                    rebuild_at = rebuild_at.min(now + REBUILD_AFTER_LOSS);
                }
                for root in &roots {
                    if !next_roots.contains(root) {
                        watches.remove(root);
                    }
                }
                roots = next_roots;
                skip = next_skip;
                recheck_at = now + if defer_crawl { Duration::from_secs(2) } else { RECHECK };
                if defer_crawl {
                    rebuild = false;
                }
                recover = watches.recheck();
                for root in &roots {
                    work.add(root, true);
                }
            }
            // 一つのスレッドが保存・再構築・差分反映を担当する。再構築中の通知は保留する。
            if rebuild {
                if manual {
                    work.rebuild.store(false, Ordering::Relaxed);
                }
                if !roots.is_empty() {
                    index.rebuild(&roots, &skip, Throttle::GENTLE);
                }
                rebuild_at = Instant::now() + MAX_AGE;
            }
            if first || rebuild {
                for root in &roots {
                    work.add(root, true);
                }
            }
            first = false;
            if work.missed.swap(false, Ordering::Relaxed) {
                if recover.is_empty() {
                    recover = watches.recheck();
                }
                // 監視外の作業がキューから溢れた場合も、定期の再構築を待つだけにしない。
                rebuild_at = rebuild_at.min(now + REBUILD_AFTER_LOSS);
            }
            let ignore = index.ignore();
            let mut batch = work.batch();
            // 継続的に通知が来ていても、補完の再検査が進むようにする。
            batch.extend(recover.pop_front());
            let snapshot = index.dirs.read().unwrap().clone();
            let mut next = Cow::Borrowed(snapshot.as_slice());
            let mut file_updates = Vec::new();
            let mut removed_dir = false;
            for (dir, watch) in batch {
                if !indexed(&next, &dir) || !allowed(&roots, &skip, &ignore, &dir) {
                    watches.remove(&dir);
                    continue;
                }
                if !real_path(&dir) {
                    watches.pause(&dir);
                    index.changed(&dir);
                    continue;
                }
                // 登録の直前に起きた変更も拾うため、監視登録してから読む。
                if watch {
                    watches.add(&dir);
                }
                let Ok((listed, files)) = super::read_children(&dir, &skip, &ignore, true) else { continue };
                let before = next.len();
                if let Some(added) = reconcile(&mut next, &dir, listed) {
                    removed_dir |= next.len() < before.saturating_add(added.len());
                    for child in added {
                        work.add(Path::new(&child), false);
                    }
                }
                file_updates.push((dir, files));
            }
            if removed_dir || !file_updates.is_empty() {
                let mut stored = index.files.write().unwrap();
                let files = Arc::make_mut(&mut *stored);
                if removed_dir {
                    files.prune(&next);
                    save_at.get_or_insert_with(|| Instant::now() + SAVE_DELAY);
                }
                for (dir, listed) in file_updates {
                    if indexed(&next, &dir) && files.replace(&dir, listed) {
                        save_at.get_or_insert_with(|| Instant::now() + SAVE_DELAY);
                    }
                }
            }
            if let Cow::Owned(next) = next {
                *index.dirs.write().unwrap() = Arc::new(next);
                save_at.get_or_insert_with(|| Instant::now() + SAVE_DELAY);
            }
            if save_at.is_some_and(|at| Instant::now() >= at) {
                index.save();
                save_at = None;
            }
            drop(index);
            std::thread::sleep(TICK);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::RenameMode;

    #[test]
    fn rename_queues_both_parents_and_duplicate_observations_coalesce() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        let work = Work::default();
        work.event(Ok(Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both))).add_path(a.join("old")).add_path(b.join("new"))));
        work.add(&b, true);
        let batch = work.batch();
        assert!(batch.contains(&(a, false)));
        assert!(batch.contains(&(b.clone(), true)));
        assert_eq!(batch.iter().filter(|(p, _)| p == &b).count(), 1);
    }

    #[test]
    fn queue_overflow_requests_recovery_and_is_bounded() {
        let tmp = tempfile::tempdir().unwrap();
        let work = Work::default();
        for i in 0..=QUEUE_LIMIT {
            work.add(&tmp.path().join(i.to_string()), false);
        }
        assert!(work.missed.load(Ordering::Relaxed));
        assert_eq!(work.parents.lock().unwrap().len(), QUEUE_LIMIT);
        assert_eq!(work.batch().len(), BATCH_SIZE);
    }

    #[test]
    fn watch_limit_keeps_recent_parents_for_rechecks_even_without_os_watches() {
        let tmp = tempfile::tempdir().unwrap();
        let mut watches = Watches::default();
        for i in 0..=WATCH_LIMIT {
            watches.add(&tmp.path().join(i.to_string()));
        }
        let recover = watches.recheck();
        assert_eq!(recover.len(), WATCH_LIMIT);
        assert_eq!(recover.front(), Some(&(tmp.path().join("1"), true)));
        assert_eq!(recover.back(), Some(&(tmp.path().join(WATCH_LIMIT.to_string()), true)));
    }

    #[test]
    fn external_rename_updates_the_index_and_discovers_the_new_subtree() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        std::fs::create_dir_all(root.join("old/child")).unwrap();
        std::fs::write(root.join("old/child/note.txt"), "note").unwrap();
        let index = Arc::new(DirIndex::load(None));
        assert!(index.rebuild(std::slice::from_ref(&root), &HashSet::new(), Throttle::NONE));
        let roots = vec![root.clone()];
        // 登録後に読むテスト用の目印。変更は OS の通知だけで拾う。
        std::fs::create_dir(root.join("ready")).unwrap();
        spawn(&index, move || (roots.clone(), HashSet::new()));
        // 索引が保持する OS の区切りで比較する（Windows の join は引数内の `/` を変換しない）。
        let has = |path: &str| indexed(&index.dirs.read().unwrap(), &root.join(path.replace('/', std::path::MAIN_SEPARATOR_STR)));
        let wait = |path: &str, present: bool| {
            let until = Instant::now() + Duration::from_secs(5);
            while has(path) != present {
                assert!(Instant::now() < until, "index update timed out: {path}, expected present = {present}");
                std::thread::sleep(TICK);
            }
        };
        wait("ready", true);
        std::fs::rename(root.join("old"), root.join("new")).unwrap();
        wait("new/child", true);
        assert!(!has("old/child"));
        let has_file = |path: &Path| index.files.read().unwrap().paths().any(|p| Path::new(p) == path);
        let new_file = root.join("new/child/note.txt");
        let until = Instant::now() + Duration::from_secs(5);
        while !has_file(&new_file) {
            assert!(Instant::now() < until, "file index update timed out: {}", new_file.display());
            std::thread::sleep(TICK);
        }
        assert!(!has_file(&root.join("old/child/note.txt")));
        // アプリの操作は監視していない親も検査する。
        std::fs::create_dir_all(root.join("ready/copied/nested")).unwrap();
        index.changed(&root.join("ready/copied"));
        wait("ready/copied/nested", true);
        index.configure(&["new".into()]);
        wait("new", false);
        assert!(!has("new/child"));
        assert!(has("ready/copied/nested"));
    }
}
