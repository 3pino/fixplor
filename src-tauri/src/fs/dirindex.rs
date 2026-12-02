//! この端末のフォルダの索引（「フォルダへジャンプ」の、いちばん優先度の低い候補）。Tauri には依らない（`lib.rs` が、起動と、コマンドから使う）。
//!
//! - フォルダの絶対パスだけを、メモリに持つ（ファイルは入れない）。保存は、アプリのキャッシュの `dir-index.txt`（1 行に 1 パス。先頭行は版と作った時刻）。起動したら、保存があれば、すぐ使える。
//! - 作り直しは、起動の少し後（`START_DELAY`）に、裏のスレッドで 1 回。保存が `MAX_AGE` より古い・無いときだけ。作っている間も、前の索引で探せる。
//! - **邪魔をしない**: 数フォルダ読むごとに少し眠る（`Throttle`）。根の中は 1 つのスレッドで、順に深さ優先で下りる。
//! - 入れないもの: 名前が `.` で始まるフォルダ・`node_modules`・`__pycache__`・ごみ箱・`System Volume Information`・（Windows）ドライブ直下の `Windows`・（Linux）`/proc` `/sys` `/dev` `/run` `/snap`・
//!   OS が作る仮想・ネットワークのマウント先（`/proc/self/mounts` の種類で見分ける）。シンボリックリンク・ジャンクションは辿らない。Windows は、固定ドライブと取り外せるドライブだけ。
//! - 名前に改行を含むものは入れない。読めないフォルダは飛ばす。
//! - 探すのは、大文字小文字を区別しない部分一致（全部の語を含むもの）。名前に当たるものを先に、浅いものを先に、短いものを先に並べる。

use super::places::unescape_mount;
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 起動してから、作り始めるまでの待ち（起動の処理と取り合わない）
pub const START_DELAY: Duration = Duration::from_secs(30);
/// 保存した索引が、これより古ければ作り直す
pub const MAX_AGE: Duration = Duration::from_secs(12 * 60 * 60);
const HEADER: &str = "#fixplor-dirindex 1";

/// 索引の様子（画面が「作成中」の案内を出すため）
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct Status {
    pub building: bool,
    pub count: usize,
    /// 最後に作った時刻（UNIX 時間のミリ秒。まだ無ければ 0）
    pub updated: u64,
}

/// 読む間の眠り: `every` フォルダ読むごとに `nap` 眠る
#[derive(Debug, Clone, Copy)]
pub struct Throttle {
    pub every: u32,
    pub nap: Duration,
}

impl Throttle {
    pub const GENTLE: Throttle = Throttle { every: 16, nap: Duration::from_millis(1) };
    #[cfg(test)]
    pub const NONE: Throttle = Throttle { every: u32::MAX, nap: Duration::ZERO };
}

pub struct DirIndex {
    file: Option<PathBuf>,
    dirs: RwLock<Arc<Vec<String>>>,
    updated: AtomicU64,
    building: AtomicBool,
    /// 保存の書き込みが重ならないように
    saving: Mutex<()>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl DirIndex {
    /// 保存から読む。無い・読めない・形が違うときは、空から始める
    pub fn load(file: Option<PathBuf>) -> Self {
        let (dirs, updated) = file.as_deref().and_then(read_saved).unwrap_or_default();
        Self { file, dirs: RwLock::new(Arc::new(dirs)), updated: AtomicU64::new(updated), building: AtomicBool::new(false), saving: Mutex::new(()) }
    }

    pub fn status(&self) -> Status {
        Status { building: self.building.load(Ordering::Relaxed), count: self.dirs.read().unwrap().len(), updated: self.updated.load(Ordering::Relaxed) }
    }

    /// 作り直すべきか（まだ作っていない・保存が古い）
    pub fn stale(&self, max_age: Duration) -> bool {
        let at = self.updated.load(Ordering::Relaxed);
        at == 0 || now_ms().saturating_sub(at) > max_age.as_millis() as u64
    }

    /// 全部の語を含むフォルダ（大文字小文字は区別しない）を、`limit` 件まで。名前に当たるもの・浅いもの・短いものが先
    pub fn search(&self, words: &[String], limit: usize) -> Vec<String> {
        let words: Vec<String> = words.iter().map(|w| w.trim().to_lowercase()).filter(|w| !w.is_empty()).collect();
        if words.is_empty() || limit == 0 {
            return Vec::new();
        }
        let dirs = self.dirs.read().unwrap().clone();
        // (名前に当たらない=1, 深さ, 長さ, 番号)
        let mut found: Vec<(u8, usize, usize, usize)> = Vec::new();
        for (i, path) in dirs.iter().enumerate() {
            if !words.iter().all(|w| contains_ci(path, w)) {
                continue;
            }
            let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
            let named = words.iter().all(|w| contains_ci(name, w));
            let depth = path.bytes().filter(|b| *b == b'/' || *b == b'\\').count();
            found.push((u8::from(!named), depth, path.len(), i));
        }
        found.sort_unstable();
        found.into_iter().take(limit).map(|(.., i)| dirs[i].clone()).collect()
    }

    /// 根の下を調べて、索引を作り直す（呼んだスレッドで、終わるまで。ほかで作っている最中なら、何もしない）。作れたら保存する
    pub fn rebuild(&self, roots: &[PathBuf], skip_mounts: &HashSet<PathBuf>, throttle: Throttle) -> bool {
        if self.building.swap(true, Ordering::SeqCst) {
            return false;
        }
        let dirs = scan(roots, skip_mounts, throttle);
        *self.dirs.write().unwrap() = Arc::new(dirs);
        self.updated.store(now_ms(), Ordering::Relaxed);
        self.building.store(false, Ordering::SeqCst);
        self.save();
        true
    }

    /// 保存する（書けなくても、索引は使える）
    fn save(&self) {
        let Some(path) = &self.file else { return };
        let _guard = self.saving.lock().unwrap();
        let dirs = self.dirs.read().unwrap().clone();
        let at = self.updated.load(Ordering::Relaxed);
        let write = || -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("txt.tmp");
            let mut w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
            writeln!(w, "{HEADER} {at}")?;
            for d in dirs.iter() {
                writeln!(w, "{d}")?;
            }
            w.flush()?;
            drop(w);
            std::fs::rename(&tmp, path)
        };
        let _ = write();
    }
}

fn read_saved(path: &Path) -> Option<(Vec<String>, u64)> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines();
    let at = lines.next()?.strip_prefix(HEADER)?.trim().parse::<u64>().ok()?;
    Some((lines.filter(|l| !l.is_empty()).map(str::to_string).collect(), at))
}

/// `hay` が `needle`（小文字にそろえた語）を、大文字小文字を区別せずに含むか。ASCII だけなら、確保なしで比べる
fn contains_ci(hay: &str, needle: &str) -> bool {
    if needle.is_ascii() && hay.is_ascii() {
        let n = needle.as_bytes();
        return hay.as_bytes().windows(n.len()).any(|w| w.eq_ignore_ascii_case(n));
    }
    if !needle.is_ascii() && hay.is_ascii() {
        return false;
    }
    hay.to_lowercase().contains(needle)
}

/// 索引に入れないフォルダの名前（どこにあっても）
pub fn skip_name(name: &str) -> bool {
    name.starts_with('.')
        || ["node_modules", "__pycache__", "$recycle.bin", "system volume information", "lost+found"].iter().any(|s| name.eq_ignore_ascii_case(s))
}

/// 根の直下で入れないフォルダの名前
fn skip_top(name: &str) -> bool {
    if cfg!(windows) {
        name.eq_ignore_ascii_case("Windows")
    } else {
        ["proc", "sys", "dev", "run", "snap"].contains(&name)
    }
}

/// `/proc/self/mounts` から、入れないマウント先（仮想・ネットワーク・snap など）を取り出す。`/` 自身は入れない
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn skipped_mounts(text: &str) -> HashSet<PathBuf> {
    const SKIP: &[&str] = &[
        "proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "cgroup", "cgroup2", "pstore", "bpf", "debugfs", "tracefs", "securityfs", "configfs", "fusectl", "mqueue", "hugetlbfs", "autofs", "binfmt_misc", "nfs", "nfs4", "cifs", "smb3", "smbfs", "squashfs", "overlay", "ramfs",
        "efivarfs", "nsfs", "rpc_pipefs", "9p", "afs", "ceph", "glusterfs", "lustre", "ncpfs",
    ];
    let mut out = HashSet::new();
    for line in text.lines() {
        let mut f = line.split(' ');
        let (Some(_dev), Some(point), Some(fstype)) = (f.next(), f.next(), f.next()) else { continue };
        let point = unescape_mount(point);
        if point == "/" {
            continue;
        }
        if SKIP.contains(&fstype) || fstype.starts_with("fuse.") {
            out.insert(PathBuf::from(point));
        }
    }
    out
}

/// 根の下のフォルダを、全部集める（根も含める）。深さ優先
pub fn scan(roots: &[PathBuf], skip_mounts: &HashSet<PathBuf>, throttle: Throttle) -> Vec<String> {
    let mut out = Vec::new();
    let mut reads = 0u32;
    for root in roots {
        let mut stack: Vec<PathBuf> = vec![root.clone()];
        if let Some(s) = root.to_str().filter(|s| !s.contains('\n')) {
            out.push(s.to_string());
        }
        while let Some(dir) = stack.pop() {
            reads = reads.wrapping_add(1);
            if reads.is_multiple_of(throttle.every) {
                std::thread::sleep(throttle.nap);
            }
            let Ok(read) = std::fs::read_dir(&dir) else { continue };
            let top = dir == *root;
            for entry in read.flatten() {
                let Ok(ft) = entry.file_type() else { continue };
                // シンボリックリンク・ジャンクションは、is_dir が偽になる（辿らない）
                if !ft.is_dir() {
                    continue;
                }
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                if skip_name(name) || (top && skip_top(name)) || name.contains('\n') {
                    continue;
                }
                let path = entry.path();
                if skip_mounts.contains(&path) {
                    continue;
                }
                if let Some(s) = path.to_str() {
                    out.push(s.to_string());
                }
                stack.push(path);
            }
        }
    }
    out
}

/// 索引を作る根: Windows は固定・取り外せるドライブ、Linux は `/`。Android などは、作らない
pub fn default_roots() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::GetDriveTypeW;
        ('A'..='Z')
            .map(|c| format!("{c}:\\"))
            .filter(|p| {
                let w: Vec<u16> = std::ffi::OsStr::new(p).encode_wide().chain(std::iter::once(0)).collect();
                // SAFETY: 終わりが 0 の UTF-16 で、この呼び出しのあいだ生きている。2 = 取り外せる、3 = 固定
                let kind = unsafe { GetDriveTypeW(PCWSTR(w.as_ptr())) };
                (kind == 2 || kind == 3) && Path::new(p).is_dir()
            })
            .map(PathBuf::from)
            .collect()
    }
    #[cfg(all(not(windows), target_os = "linux"))]
    {
        vec![PathBuf::from("/")]
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        Vec::new()
    }
}

/// 入れないマウント先（Linux だけ。読めなければ、空）
pub fn default_skip_mounts() -> HashSet<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string("/proc/self/mounts").map(|t| skipped_mounts(&t)).unwrap_or_default()
    }
    #[cfg(not(target_os = "linux"))]
    {
        HashSet::new()
    }
}

/// 起動の少し後に、保存が古ければ、裏で作り直す（優先度の低いスレッドで、`Throttle::GENTLE`）
pub fn spawn_background(index: Arc<DirIndex>) {
    let roots = default_roots();
    if roots.is_empty() {
        return;
    }
    let _ = std::thread::Builder::new().name("dir-index".into()).spawn(move || {
        std::thread::sleep(START_DELAY);
        if index.stale(MAX_AGE) {
            index.rebuild(&roots, &default_skip_mounts(), Throttle::GENTLE);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(dir: &Path, paths: &[&str]) {
        for p in paths {
            std::fs::create_dir_all(dir.join(p)).unwrap();
        }
    }

    fn rel(dir: &Path, found: &[String]) -> Vec<String> {
        let base = dir.to_string_lossy().into_owned();
        found.iter().map(|p| p.strip_prefix(&base).unwrap_or(p).replace('\\', "/")).collect()
    }

    #[test]
    fn 隠し_node_modules_ごみ箱などは_入れず_ほかは全部入れる() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["docs/in", "pics", ".git/objects", ".cache/x", "app/node_modules/pkg", "app/src", "__pycache__", "$RECYCLE.BIN/s", "lost+found"]);
        std::fs::write(t.path().join("docs/file.txt"), "x").unwrap();
        let mut got = rel(t.path(), &scan(&[t.path().to_path_buf()], &HashSet::new(), Throttle::NONE));
        got.sort();
        assert_eq!(got, vec!["", "/app", "/app/src", "/docs", "/docs/in", "/pics"]);
    }

    #[cfg(unix)]
    #[test]
    fn シンボリックリンクは_辿らない() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["a/b"]);
        std::os::unix::fs::symlink(t.path().join("a"), t.path().join("a/loop")).unwrap();
        std::os::unix::fs::symlink(t.path().join("a"), t.path().join("link")).unwrap();
        let mut got = rel(t.path(), &scan(&[t.path().to_path_buf()], &HashSet::new(), Throttle::NONE));
        got.sort();
        assert_eq!(got, vec!["", "/a", "/a/b"]);
    }

    #[test]
    fn 飛ばすマウント先と_読めない根() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["keep/x", "mnt/nas/y"]);
        let skip = HashSet::from([t.path().join("mnt/nas")]);
        let mut got = rel(t.path(), &scan(&[t.path().to_path_buf(), t.path().join("none")], &skip, Throttle::NONE));
        got.sort();
        // 無い根は、根の名前だけ入る（読めないので、中は無い）
        assert!(got.contains(&"/mnt".to_string()) && !got.contains(&"/mnt/nas".to_string()) && !got.contains(&"/mnt/nas/y".to_string()), "{got:?}");
        assert!(got.contains(&"/keep/x".to_string()));
    }

    #[test]
    fn マウント一覧から_仮想とネットワークだけを取り出す() {
        let text = "/dev/sda1 / ext4 rw 0 0\nproc /proc proc rw 0 0\ntmpfs /run tmpfs rw 0 0\n/dev/sdb1 /mnt/data ext4 rw 0 0\nnas:/s /mnt/nas nfs4 rw 0 0\n//h/s /mnt/my\\040share cifs rw 0 0\ngvfsd-fuse /run/user/1000/gvfs fuse.gvfsd-fuse rw 0 0\n/dev/loop3 /snap/core/1 squashfs ro 0 0\n/dev/sdc1 /media/u/usb fuseblk rw 0 0\noverlay / overlay rw 0 0\n";
        let got = skipped_mounts(text);
        let mut names: Vec<String> = got.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, vec!["/mnt/my share", "/mnt/nas", "/proc", "/run", "/run/user/1000/gvfs", "/snap/core/1"]);
    }

    fn built(paths: &[&str]) -> (tempfile::TempDir, DirIndex) {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), paths);
        let idx = DirIndex::load(None);
        assert!(idx.rebuild(&[t.path().to_path_buf()], &HashSet::new(), Throttle::NONE));
        (t, idx)
    }

    fn q(words: &[&str]) -> Vec<String> {
        words.iter().map(|w| w.to_string()).collect()
    }

    #[test]
    fn 探す_全部の語を含むもの_大文字小文字は区別しない() {
        let (t, idx) = built(&["Docs/Reports", "docs2/notes", "pics/Holiday", "work/docs-old"]);
        let r = |w: &[&str]| {
            let mut v = rel(t.path(), &idx.search(&q(w), 50));
            v.sort();
            v
        };
        assert_eq!(r(&["docs"]), vec!["/Docs", "/Docs/Reports", "/docs2", "/docs2/notes", "/work/docs-old"]);
        assert_eq!(r(&["DOCS", "report"]), vec!["/Docs/Reports"]);
        assert_eq!(r(&["holi"]), vec!["/pics/Holiday"]);
        assert!(r(&["nothing"]).is_empty());
        assert!(r(&[]).is_empty());
        assert!(r(&["  "]).is_empty());
    }

    #[test]
    fn 並び_名前に当たるものが先_次に浅いもの_次に短いもの() {
        let (t, idx) = built(&["a/projects/x", "projects", "deep/er/projects", "b/projects-longer", "z/zprojects", "projects/sub"]);
        let got = rel(t.path(), &idx.search(&q(&["projects"]), 50));
        // 名前に当たる（浅い順）→ パスだけに当たる（/projects/sub 、/a/projects/x）
        assert_eq!(got, vec!["/projects", "/a/projects", "/z/zprojects", "/b/projects-longer", "/deep/er/projects", "/projects/sub", "/a/projects/x"]);
        assert_eq!(idx.search(&q(&["projects"]), 2).len(), 2);
        assert!(idx.search(&q(&["projects"]), 0).is_empty());
    }

    #[test]
    fn 日本語の名前も探せる() {
        let (t, idx) = built(&["書類/請求書", "docs"]);
        assert_eq!(rel(t.path(), &idx.search(&q(&["請求"]), 10)), vec!["/書類/請求書"]);
        assert!(idx.search(&q(&["請求", "docs"]), 10).is_empty());
    }

    #[test]
    fn 保存して_読み直すと同じ_作った時刻も残る() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["one/two", "three"]);
        let file = t.path().join("cache").join("dir-index.txt");
        let idx = DirIndex::load(Some(file.clone()));
        assert!(idx.stale(MAX_AGE));
        assert_eq!(idx.status(), Status { building: false, count: 0, updated: 0 });
        idx.rebuild(&[t.path().join("one"), t.path().join("three")], &HashSet::new(), Throttle::NONE);
        let st = idx.status();
        assert_eq!(st.count, 3);
        assert!(st.updated > 0 && !st.building);
        assert!(!idx.stale(MAX_AGE));
        let again = DirIndex::load(Some(file.clone()));
        assert_eq!(again.status(), st);
        assert_eq!(again.search(&q(&["two"]), 5).len(), 1);
        // 壊れた保存は、空から
        std::fs::write(&file, "not an index\nx").unwrap();
        assert_eq!(DirIndex::load(Some(file)).status().count, 0);
    }

    #[test]
    fn 作っている最中は_もう一つ作り始めない() {
        let idx = DirIndex::load(None);
        idx.building.store(true, Ordering::SeqCst);
        assert!(!idx.rebuild(&[], &HashSet::new(), Throttle::NONE));
        assert!(idx.status().building);
    }

    #[test]
    fn contains_ci_は_asciiでも日本語でも働く() {
        assert!(contains_ci("/Home/Me/Docs", "me/d"));
        assert!(contains_ci("/家/書類", "書類"));
        assert!(contains_ci("/Ünï/Docs", "ünï"));
        assert!(!contains_ci("/home", "書"));
        assert!(!contains_ci("/home", "homes"));
    }
}
