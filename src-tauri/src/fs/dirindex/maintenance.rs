//! ローカル索引を操作とは別のスレッドで更新する。通知は変更の手がかりにし、一覧の再読み込みに成功してから反映する。

use super::super::ntfs_service::{path_drive_bit, Drives};
use super::*;
use notify::event::{CreateKind, ModifyKind, RemoveKind};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};

const WATCH_LIMIT: usize = 128;
const QUEUE_LIMIT: usize = 1024;
const BATCH_SIZE: usize = 16;
const TICK: Duration = Duration::from_millis(150);
const RECHECK: Duration = Duration::from_secs(60);
/// NTFS 索引サービスが初めて読んでいるあいだの、確認の間隔
const RECHECK_WAITING: Duration = Duration::from_secs(2);
const SAVE_DELAY: Duration = Duration::from_secs(30);
const REBUILD_AFTER_LOSS: Duration = Duration::from_secs(3600);

#[derive(Default)]
pub(super) struct Work {
    parents: Mutex<VecDeque<(PathBuf, bool)>>,
    missed: AtomicBool,
    pub(super) rebuild: AtomicBool,
    pub(super) check: AtomicBool,
    /// 根とサービスの様子を、次の定期の確認を待たずに調べ直す
    pub(super) recheck: AtomicBool,
    /// サービスが 2 回続けて答えきれなかったドライブ（文字ごとに 1 ビット）
    pub(super) short: std::sync::atomic::AtomicU32,
    /// 最後に尋ねたとき、答えきれなかったドライブ
    pub(super) last_short: std::sync::atomic::AtomicU32,
    /// 最後に尋ねたとき、サービスが答えなかった
    pub(super) failed: AtomicBool,
    /// サービスが受け持つドライブがある
    pub(super) covered: AtomicBool,
}

/// どの根を調べるか
#[derive(Default)]
pub(super) struct Plan {
    crawl: Vec<PathBuf>,
    /// NTFS 索引サービスが受け持つ根。調べず、前に調べた分を残す
    covered: Vec<PathBuf>,
    skip: HashSet<PathBuf>,
    /// サービスが読み終えるのを待っている
    waiting: bool,
    /// Roots which left while this process ran (an unplugged drive). What is known of them stays for when they are back
    away: Vec<PathBuf>,
    /// The serial number of the volume at each root, where it can be read
    volumes: HashMap<PathBuf, u32>,
}

impl Plan {
    /// `short`: サービスが答えきれなかったドライブ（受け持っていても調べる）
    pub(super) fn new(roots: Vec<PathBuf>, skip: HashSet<PathBuf>, service: Drives, short: u32) -> Self {
        let has = |root: &PathBuf, mask: u32| root.to_str().and_then(path_drive_bit).is_some_and(|bit| mask & !short & bit != 0);
        let waiting = roots.iter().any(|r| has(r, service.building));
        let (covered, crawl) = roots.into_iter().partition(|r| has(r, service.ready | service.building));
        Self { crawl, covered, skip, waiting, ..Self::default() }
    }

    pub(super) fn with_volumes(mut self, serial: impl Fn(&Path) -> Option<u32>) -> Self {
        self.volumes = self.crawl.iter().chain(&self.covered).filter_map(|root| Some((root.clone(), serial(root)?))).collect();
        self
    }

    fn has(&self, root: &PathBuf) -> bool {
        self.crawl.contains(root) || self.covered.contains(root)
    }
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

    /// `os` false only keeps the folder for the periodic rechecks
    fn add(&mut self, path: &Path, os: bool) {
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
        let active = active || (os && self.watcher.as_mut().is_some_and(|watcher| watcher.watch(path, RecursiveMode::NonRecursive).is_ok()));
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
    dirs.binary_search(&super::names::wire(path)).is_ok()
}

fn allowed(roots: &[PathBuf], skip: &HashSet<PathBuf>, ignore: &Ignore, path: &Path) -> bool {
    roots.iter().any(|root| path.starts_with(root) && !ignore.skips_under(root, path)) && !path.ancestors().any(|p| skip.contains(p))
}

/// インデックス作成後に親がリンクへ置き換わっていないか確認する。
fn real_path(path: &Path) -> bool {
    path.ancestors().all(|p| std::fs::symlink_metadata(p).is_ok_and(|meta| is_local_dir(&meta)))
}

/// `plan` は、答えきれなかったドライブ（`Work::short`）を受け取る。起動して最初の走査の前にも呼ぶ
pub(super) fn spawn(index: &Arc<DirIndex>, plan: impl Fn(u32) -> Plan + Send + 'static) {
    let weak = Arc::downgrade(index);
    let work = index.work.clone();
    let _ = std::thread::Builder::new().name("dir-index".into()).spawn(move || {
        lower_priority();
        let mut watches = Watches::new(work.clone());
        let mut current = Plan::default();
        let mut recheck_at = Instant::now();
        let mut rebuild_at = Instant::now() + MAX_AGE;
        let mut save_at = None;
        let mut first = true;
        // The volume each root had, also while it is away
        let mut serials: HashMap<PathBuf, u32> = HashMap::new();
        // 通知漏れのときは、次のバッチから監視先を少しずつ読み直す。
        let mut recover = VecDeque::new();
        while let Some(index) = weak.upgrade() {
            let now = Instant::now();
            let manual = work.rebuild.load(Ordering::Relaxed);
            let check = work.check.swap(false, Ordering::Relaxed);
            let mut rebuild = manual || now >= rebuild_at;
            if manual || work.recheck.swap(false, Ordering::Relaxed) || now >= recheck_at {
                let mut next = plan(work.short.load(Ordering::Relaxed));
                for (root, serial) in &next.volumes {
                    // Another volume under the same letter: what is known is of the one before
                    if serials.insert(root.clone(), *serial).is_some_and(|before| before != *serial) {
                        index.forget_root(root);
                        rebuild = true;
                    }
                }
                // While the service reads its own index (after it starts or is updated) this one is what can be searched,
                // so a root the app never read is read once though the service covers it
                let (covered, unread): (Vec<_>, Vec<_>) = std::mem::take(&mut next.covered).into_iter().partition(|root| index.has_root(root));
                next.covered = covered;
                next.crawl.extend(unread);
                next.away = current.away.iter().chain(&current.crawl).chain(&current.covered).filter(|root| !next.has(root)).cloned().collect();
                if !first {
                    rebuild |= next.crawl.iter().any(|root| !current.crawl.contains(root));
                    if current.skip != next.skip {
                        rebuild_at = rebuild_at.min(now + REBUILD_AFTER_LOSS);
                    }
                }
                for root in current.crawl.iter().filter(|root| !next.crawl.contains(root)) {
                    watches.remove(root);
                }
                current = next;
                work.covered.store(!current.covered.is_empty(), Ordering::Relaxed);
                recheck_at = Instant::now() + if current.waiting { RECHECK_WAITING } else { RECHECK };
                recover = watches.recheck();
                for root in &current.crawl {
                    work.add(root, true);
                }
            }
            let Plan { crawl: roots, covered, away, skip, .. } = &current;
            rebuild |= (first || check) && (index.stale(MAX_AGE) || roots.iter().any(|root| !index.has_root(root)));
            // 一つのスレッドが保存・再構築・差分反映を担当する。再構築中の通知は保留する。
            if rebuild {
                if manual {
                    work.rebuild.store(false, Ordering::Relaxed);
                }
                if !roots.is_empty() {
                    let keep: Vec<PathBuf> = covered.iter().chain(away).cloned().collect();
                    index.rebuild_keeping(roots, &keep, skip, Throttle::GENTLE);
                }
                rebuild_at = Instant::now() + MAX_AGE;
            }
            if first || rebuild {
                for root in roots {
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
                if !indexed(&next, &dir) || !allowed(roots, skip, &ignore, &dir) {
                    watches.remove(&dir);
                    continue;
                }
                if !real_path(&dir) {
                    watches.pause(&dir);
                    index.changed(&dir);
                    continue;
                }
                // 登録の直前に起きた変更も拾うため、監視登録してから読む。
                // Windows refuses to rename or delete a folder while one below it is held open, so only the roots
                // keep a watch there (the screen watches what it shows and lets go when asked, `watch.rs`)
                if watch {
                    watches.add(&dir, cfg!(not(windows)) || roots.contains(&dir));
                }
                let Ok((listed, files)) = super::read_children(&dir, skip, &ignore, true) else { continue };
                let before = next.len();
                if let Some(added) = reconcile(&mut next, &dir, listed) {
                    removed_dir |= next.len() < before.saturating_add(added.len());
                    for child in added {
                        work.add(&super::real(&child), false);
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
            watches.add(&tmp.path().join(i.to_string()), true);
        }
        let recover = watches.recheck();
        assert_eq!(recover.len(), WATCH_LIMIT);
        assert_eq!(recover.front(), Some(&(tmp.path().join("1"), true)));
        assert_eq!(recover.back(), Some(&(tmp.path().join(WATCH_LIMIT.to_string()), true)));
    }

    #[test]
    fn drives_the_service_answers_for_are_not_crawled() {
        let roots = || ["C:\\", "D:\\", "E:\\", "F:\\"].map(PathBuf::from).to_vec();
        let service = Drives { ready: 1 << 2, building: 1 << 3, too_large: 1 << 4 };
        let plan = Plan::new(roots(), HashSet::new(), service, 0);
        assert_eq!(plan.covered, roots()[..2]);
        assert_eq!(plan.crawl, roots()[2..]);
        assert!(plan.waiting);
        let plan = Plan::new(roots(), HashSet::new(), service, 0b1100);
        assert_eq!(plan.crawl, roots());
        assert!(!plan.waiting);
        assert_eq!(Plan::new(roots(), HashSet::new(), Drives::default(), 0).crawl, roots());
    }

    fn wait(what: &str, ok: &dyn Fn() -> bool) {
        let until = Instant::now() + Duration::from_secs(10);
        while !ok() {
            assert!(Instant::now() < until, "timed out: {what}");
            std::thread::sleep(TICK);
        }
    }

    fn has_file(index: &DirIndex, name: &str) -> bool {
        index.files.read().unwrap().paths().any(|p| p.ends_with(name))
    }

    #[test]
    fn covered_roots_keep_what_was_read_until_the_service_is_gone() {
        let tmp = tempfile::tempdir().unwrap();
        let (covered, other) = (tmp.path().join("covered"), tmp.path().join("other"));
        std::fs::create_dir_all(covered.join("inside")).unwrap();
        std::fs::write(covered.join("inside/note.txt"), "").unwrap();
        std::fs::write(covered.join("at-the-top.txt"), "").unwrap();
        std::fs::create_dir_all(other.join("plain")).unwrap();
        let running = Arc::new(AtomicBool::new(true));
        let index = Arc::new(DirIndex::load(None));
        // read before the service took it over
        assert!(index.rebuild(std::slice::from_ref(&covered), &HashSet::new(), Throttle::NONE));
        std::fs::write(covered.join("inside/later.txt"), "").unwrap();
        let (c, o, r) = (covered.clone(), other.clone(), running.clone());
        spawn(&index, move |_| {
            let (c, o) = (c.clone(), o.clone());
            if r.load(Ordering::Relaxed) {
                Plan { crawl: vec![o], covered: vec![c], ..Default::default() }
            } else {
                Plan { crawl: vec![c, o], ..Default::default() }
            }
        });
        wait("the other root is read", &|| index.has_root(&other.join("plain")) && !index.status().building);
        // not read again; the root itself and the files directly in it stay
        assert!(index.has_root(&covered) && index.has_root(&covered.join("inside")));
        assert!(has_file(&index, "at-the-top.txt") && has_file(&index, "note.txt") && !has_file(&index, "later.txt"));
        // 定期の確認（毎分）を待たない。
        running.store(false, Ordering::Relaxed);
        index.recheck_service();
        wait("the root is read without the service", &|| has_file(&index, "later.txt") && !index.status().building);
        // サービスが戻っても、調べた分は、また止まったときのために残る。
        running.store(true, Ordering::Relaxed);
        index.recheck_service();
        std::thread::sleep(TICK * 3);
        std::fs::create_dir_all(other.join("new/deep")).unwrap();
        index.request_rebuild();
        wait("the other root is read again", &|| index.has_root(&other.join("new/deep".replace('/', std::path::MAIN_SEPARATOR_STR))) && !index.status().building);
        assert!(index.has_root(&covered) && index.has_root(&covered.join("inside")));
        assert!(has_file(&index, "at-the-top.txt") && has_file(&index, "note.txt"));
    }

    #[test]
    fn a_covered_root_never_read_is_read_once() {
        let tmp = tempfile::tempdir().unwrap();
        let covered = tmp.path().to_path_buf();
        std::fs::create_dir_all(covered.join("inside")).unwrap();
        let index = Arc::new(DirIndex::load(None));
        let c = covered.clone();
        spawn(&index, move |_| Plan { covered: vec![c.clone()], ..Default::default() });
        wait("read", &|| index.has_root(&covered.join("inside")) && !index.status().building);
        // covered again: its watch is gone and it is not read
        index.recheck_service();
        std::thread::sleep(TICK * 3);
        std::fs::create_dir(covered.join("later")).unwrap();
        std::thread::sleep(TICK * 3);
        assert!(!index.has_root(&covered.join("later")));
    }

    #[test]
    fn a_root_which_left_stays_until_another_volume_takes_its_place() {
        let tmp = tempfile::tempdir().unwrap();
        let (drive, other) = (tmp.path().join("drive"), tmp.path().join("other"));
        std::fs::create_dir_all(drive.join("inside")).unwrap();
        std::fs::write(drive.join("inside/note.txt"), "").unwrap();
        std::fs::create_dir_all(&other).unwrap();
        // the serial number of the volume at `drive`; 0: not there
        let volume = Arc::new(std::sync::atomic::AtomicU32::new(1));
        let index = Arc::new(DirIndex::load(None));
        let (d, o, v) = (drive.clone(), other.clone(), volume.clone());
        spawn(&index, move |_| match v.load(Ordering::Relaxed) {
            0 => Plan { crawl: vec![o.clone()], ..Default::default() },
            serial => Plan { crawl: vec![d.clone(), o.clone()], volumes: HashMap::from([(d.clone(), serial)]), ..Default::default() },
        });
        wait("read", &|| index.has_root(&drive.join("inside")) && !index.status().building);
        volume.store(0, Ordering::Relaxed);
        index.recheck_service();
        std::thread::sleep(TICK * 3);
        std::fs::rename(&drive, tmp.path().join("unplugged")).unwrap();
        std::fs::create_dir(other.join("new")).unwrap();
        index.request_rebuild();
        wait("read without the drive", &|| index.has_root(&other.join("new")) && !index.status().building);
        assert!(index.has_root(&drive.join("inside")) && has_file(&index, "note.txt"));
        // another volume at the same place, which cannot be read: nothing of the one before is shown for it
        volume.store(2, Ordering::Relaxed);
        index.recheck_service();
        wait("forgotten", &|| !index.has_root(&drive.join("inside")) && !has_file(&index, "note.txt"));
    }

    #[test]
    fn the_service_is_not_relied_on_after_it_fell_short() {
        let index = DirIndex::load(None);
        let asked = || index.work.recheck.swap(false, Ordering::Relaxed);
        // 1 回のみなら、サービスに任せたままにする。
        index.service_answered(1 << 2);
        index.service_answered(0);
        index.service_answered(1 << 2);
        assert!(!asked());
        index.service_answered(0b1100);
        assert!(asked());
        assert_eq!(index.work.short.load(Ordering::Relaxed), 1 << 2);
        index.service_answered(1 << 2);
        assert!(!asked());
        // 1 回だけ答えないのは、更新などで止まったときにも起きる。
        index.service_failed();
        assert!(asked());
        assert_eq!(index.work.short.load(Ordering::Relaxed), 1 << 2);
        index.service_failed();
        assert_eq!(index.work.short.load(Ordering::Relaxed), u32::MAX);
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
        spawn(&index, move |_| Plan { crawl: roots.clone(), ..Default::default() });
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
        let has_file = |path: &Path| index.files.read().unwrap().paths().any(|p| Path::new(&p) == path);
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
