//! このデバイスのフォルダのインデックス（「フォルダへジャンプ」の、いちばん優先度の低い候補）。Tauri には依らない。
//!
//! - フォルダの絶対パスと、フォルダごとのファイルの名前（`dirindex/files.rs`）をメモリに持つ。件数の上限は無い。`dir-index.txt` に保存し、次の起動ですぐ使う。
//! - 起動時に古い保存を作り直す。起動後は、`maintenance` が操作・変更通知の検査と定期・手動の再作成を扱う。作っている間も、前のインデックスで探せる。
//! - **邪魔をしない**: 数フォルダ読むごとに少し眠る（`Throttle`）。根の中は 1 つのスレッドで、順に深さ優先で下りる。
//! - 入れないもの（`Ignore`。利用者が設定で編集できる。既定は `default_ignore`）: 名前（`*`・`?` が使える。`.*` は `.` で始まるもの）か、パス（`/` か `\` を含む。その下も入れない）。
//!   これとは別に、いつも入れないもの: OS が作る仮想・ネットワークのマウント先（`/proc/self/mounts` の種類で見分ける）・シンボリックリンク・ジャンクション。Windows は、固定ドライブと取り外せるドライブだけ。
//! - Windows の NTFS 索引サービス（`ntfs_service.rs`）が受け持つドライブは調べない。前に調べた分は、サービスが止まったときのために残す。
//! - 入れないものを変えたら、保存のインデックスは古い扱い（保存に、作ったときのリストの印を持つ）。設定から、すぐ作り直せる。
//! - 名前に改行を含むものは入れない。読めないフォルダは飛ばす。
//! - 探すのは、大文字小文字を区別しない部分一致（全部の語を含むもの）。並べ方は `jump.rs`（名前の当たり方・頻度・基準点からの近さ）。`search` は、名前・浅さ・短さだけの簡易な並べ方。
//! - 初めて作るとき（保存が無い）は、ホームなど先に読むフォルダ（`set_priority`）を読み終えた分から、続けて読んだ分も少しずつ、探せるようにする（`partial`）。全部読めたら、完全なものに入れ替える。
//!   作り直すときは、前のインデックスで探し続ける。読み切れなかったフォルダの下は、除外対象を除き、前の中身を残す。

use super::name as names;
use super::places::unescape_mount;
use std::collections::HashSet;
#[cfg(any(test, windows, target_os = "linux"))]
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
// 子の `maintenance` も使う
#[cfg(any(test, windows, target_os = "linux"))]
use std::time::Instant;

mod files;
pub(super) use files::join;
use files::Files;
#[cfg(any(windows, target_os = "linux"))]
mod maintenance;

/// 保存したインデックスが、これより古ければ作り直す
pub const MAX_AGE: Duration = Duration::from_secs(12 * 60 * 60);
const HEADER: &str = "#fixplor-dirindex 3";
/// 以前の形（ファイルを 1 行に 1 つのパスで書く）。読めるが、古い扱いにして作り直す
const HEADER_2: &str = "#fixplor-dirindex 2";
const FILE_SECTION: &str = "#files";

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub building: bool,
    pub count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum IndexState {
    /// 使える（作っている最中ではない）
    Ready,
    /// 前のインデックスで探している。裏で再作成中
    Rebuilding,
    /// 初めて作っている最中。読めた分だけで探している（見つからなくても、まだ無いだけかもしれない）
    First,
    /// Some drives can be searched and some cannot yet
    Partial,
    /// まだ無い・作っていない（Android など）
    None,
}

#[derive(Debug, Clone, Copy)]
pub struct Throttle {
    pub workers: usize,
    pub low_priority: bool,
}

impl Throttle {
    /// 裏で作るとき: 複数のスレッドで、優先度を下げて読む
    #[cfg(any(windows, target_os = "linux"))]
    pub const GENTLE: Throttle = Throttle { workers: 4, low_priority: true };
    #[cfg(test)]
    pub const NONE: Throttle = Throttle { workers: 1, low_priority: false };
}

/// このスレッドの優先度を下げる（Windows だけ。他の OS では何もしない）
#[cfg(any(test, windows, target_os = "linux"))]
fn lower_priority() {
    #[cfg(windows)]
    {
        use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};
        // SAFETY: 現在のスレッドの擬似ハンドルに、優先度を設定するだけ
        let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL) };
    }
}

pub struct DirIndex {
    #[cfg(any(test, windows, target_os = "linux"))]
    file: Option<PathBuf>,
    dirs: RwLock<Arc<Vec<String>>>,
    files: RwLock<Arc<Files>>,
    files_ready: AtomicBool,
    updated: AtomicU64,
    building: AtomicBool,
    /// 入れないもの（利用者の編集か、既定）
    ignore: RwLock<Vec<String>>,
    /// 持っているインデックスを作ったときの、入れないものの印
    built_sig: AtomicU64,
    #[cfg(any(windows, target_os = "linux"))]
    work: Arc<maintenance::Work>,
    /// 初めて作っている間の、読めた分（まとまりごと。探すときは、まとまりの一覧だけを写す）
    partial: RwLock<Vec<Arc<Vec<String>>>>,
    priority: Mutex<Vec<PathBuf>>,
}

/// 入れないものの一覧の印（FNV-1a。一覧が変わったかを見分けるだけ）
fn signature(list: &[String]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in list.iter().flat_map(|s| s.bytes().chain(std::iter::once(b'\n'))) {
        h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// 入れないものの既定。Windows・Linux で共通（どちらのものも入れてよい：ドライブ直下の Windows は Linux のパスに当たらず、`/proc` などは Windows のパス（`C:/...`）に当たらない）
pub fn default_ignore() -> Vec<String> {
    [".*", "node_modules", "__pycache__", "$RECYCLE.BIN", "System Volume Information", "lost+found", "?:\\Windows", "/proc", "/sys", "/dev", "/run", "/snap"].into_iter().map(str::to_string).collect()
}

/// 利用者が書いた入れないものを整える（前後の空白を除く・空の行と `#` で始まる行を捨てる・同じものは 1 つ）
pub fn clean_ignore(list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for s in list {
        let s = s.trim();
        if s.is_empty() || s.starts_with('#') || out.iter().any(|o| o == s) {
            continue;
        }
        out.push(s.to_string());
    }
    out
}

/// 入れないものの照合（`*`・`?` つき。Windows は大文字小文字を区別しない）
#[derive(Debug, Clone, Default)]
pub struct Ignore {
    /// 名前だけで当てるもの
    names: Vec<String>,
    /// パスで当てるもの（`/` で区切った段ごと。その下も入れない）
    paths: Vec<Vec<String>>,
}

fn fold(s: &str) -> String {
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s.to_string()
    }
}

/// `*`（0 文字以上）・`?`（1 文字）だけの照合
fn glob(pat: &[char], text: &[char]) -> bool {
    let (mut p, mut t) = (0, 0);
    let mut back: Option<(usize, usize)> = None;
    while t < text.len() {
        if p < pat.len() && pat[p] == '*' {
            back = Some((p, t));
            p += 1;
        } else if p < pat.len() && (pat[p] == '?' || pat[p] == text[t]) {
            p += 1;
            t += 1;
        } else if let Some((bp, bt)) = back {
            p = bp + 1;
            t = bt + 1;
            back = Some((bp, bt + 1));
        } else {
            return false;
        }
    }
    pat[p..].iter().all(|c| *c == '*')
}

fn glob_str(pat: &str, text: &str) -> bool {
    glob(&pat.chars().collect::<Vec<_>>(), &text.chars().collect::<Vec<_>>())
}

impl Ignore {
    pub fn new(list: &[String]) -> Self {
        let mut names = Vec::new();
        let mut paths = Vec::new();
        for s in clean_ignore(list) {
            let s = fold(&s.replace('\\', "/"));
            if s.contains('/') {
                let segs: Vec<String> = s.trim_end_matches('/').split('/').map(str::to_string).collect();
                paths.push(segs);
            } else {
                names.push(s);
            }
        }
        Self { names, paths }
    }

    /// 名前だけで除外するパターン（`.*`・`node_modules` など）
    pub fn names(&self) -> &[String] {
        &self.names
    }

    /// 探索の根 `root` の直下から除外する相対パス（先頭 `/` 付き。`fd --exclude`・`rg --glob` 用）
    pub fn rel_excludes(&self, root: &Path) -> Vec<String> {
        if self.paths.is_empty() {
            return Vec::new();
        }
        let r = fold(&root.to_string_lossy().replace('\\', "/"));
        let trimmed = r.trim_end_matches('/');
        let r_segs: Vec<&str> = if trimmed.is_empty() { vec![""] } else { trimmed.split('/').collect() };
        let mut out = Vec::new();
        for p in &self.paths {
            if p.len() > r_segs.len() && p[..r_segs.len()].iter().zip(&r_segs).all(|(a, b)| glob_str(a, b)) {
                out.push(format!("/{}", p[r_segs.len()..].join("/")));
            }
        }
        out
    }

    pub fn skips(&self, name: &str, path: &str) -> bool {
        let name = fold(name);
        if self.names.iter().any(|p| glob_str(p, &name)) {
            return true;
        }
        if self.paths.is_empty() {
            return false;
        }
        let path = fold(&path.replace('\\', "/"));
        let segs: Vec<&str> = path.split('/').collect();
        self.paths.iter().any(|p| segs.len() >= p.len() && p.iter().zip(&segs).all(|(a, b)| glob_str(a, b)))
    }

    /// `root` より下にある `path`（途中の親フォルダを含む）が除外対象に当たるか
    pub fn skips_under(&self, root: &Path, path: &Path) -> bool {
        if self.names.is_empty() && self.paths.is_empty() {
            return false;
        }
        let Ok(rel) = path.strip_prefix(root) else {
            let name = path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default();
            return self.skips(&name, &path.to_string_lossy());
        };
        let mut cur = root.to_path_buf();
        for comp in rel.components() {
            cur.push(comp.as_os_str());
            let name = comp.as_os_str().to_string_lossy();
            if self.skips(&name, &cur.to_string_lossy()) {
                return true;
            }
        }
        false
    }
}

/// インデックスの文字列（UTF-8 でない名前は `name.rs` の形）→ ディスクのパス
fn real(path: &str) -> PathBuf {
    names::os(path).map_or_else(|| PathBuf::from(path), PathBuf::from)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl DirIndex {
    /// 保存から読む。無い・読めない・形が違うときは、空から始める
    pub fn load(file: Option<PathBuf>) -> Self {
        Self::load_from(file, None)
    }

    /// `file` から読む。無ければ `other`（キャッシュのフォルダに置いていたころの保存）から読む。保存は、いつも `file` へ
    pub fn load_from(file: Option<PathBuf>, other: Option<PathBuf>) -> Self {
        let (dirs, files, updated, sig) = file
            .as_deref()
            .and_then(read_saved)
            .or_else(|| {
                let old = other?;
                let saved = read_saved(&old)?;
                // With every drive left to the index service nothing else may save under the new name, and the old file
                // stays until the new one is there
                if let Some(new) = &file {
                    copy_whole(&old, new);
                }
                Some(saved)
            })
            .unwrap_or_default();
        Self {
            #[cfg(any(test, windows, target_os = "linux"))]
            file,
            dirs: RwLock::new(Arc::new(dirs)),
            files_ready: AtomicBool::new(files.is_some()),
            files: RwLock::new(Arc::new(files.unwrap_or_default())),
            updated: AtomicU64::new(updated),
            building: AtomicBool::new(false),
            ignore: RwLock::new(default_ignore()),
            built_sig: AtomicU64::new(sig),
            #[cfg(any(windows, target_os = "linux"))]
            work: Arc::default(),
            partial: RwLock::new(Vec::new()),
            priority: Mutex::new(Vec::new()),
        }
    }

    /// 初めて作るとき、先に読むフォルダ（ホームなど）
    pub fn set_priority(&self, dirs: Vec<PathBuf>) {
        *self.priority.lock().unwrap() = dirs;
    }

    /// 探すときの様子と、探せる件数
    pub fn note(&self) -> (IndexState, usize) {
        let done = self.dirs.read().unwrap().len() + self.files.read().unwrap().len();
        if !self.building.load(Ordering::Relaxed) {
            return (if done == 0 { IndexState::None } else { IndexState::Ready }, done);
        }
        if done == 0 {
            (IndexState::First, self.partial.read().unwrap().iter().map(|c| c.len()).sum())
        } else {
            (IndexState::Rebuilding, done)
        }
    }

    /// 全部の語を含むフォルダを、`jump` の点数で上位 `limit` 件（`exclude` のものは除く）。(点数, OS のパス)。`cancel` が立ったら、空を返す。
    /// 初めて作っている最中は、読めた分から探す
    #[cfg(test)]
    pub fn search_ranked(&self, q: &super::jump::Query, limit: usize, anchors: &super::jump::Anchors, place: &str, exclude: &HashSet<String>, cancel: &AtomicBool) -> Vec<(f64, String)> {
        self.search_ranked_excluding_drives(q, limit, anchors, place, exclude, 0, cancel)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn search_ranked_excluding_drives(&self, q: &super::jump::Query, limit: usize, anchors: &super::jump::Anchors, place: &str, exclude: &HashSet<String>, skip_drives: u32, cancel: &AtomicBool) -> Vec<(f64, String)> {
        use super::jump::{normal, score_found, top};
        if q.words.is_empty() || limit == 0 {
            return Vec::new();
        }
        let complete = self.dirs.read().unwrap().clone();
        let chunks: Vec<Arc<Vec<String>>> = if complete.is_empty() { self.partial.read().unwrap().clone() } else { Vec::new() };
        // 除くものが上位に混ざっても足りるように、多めに取る
        let keep = limit + exclude.len();
        let mut found: Vec<(f64, String)> = Vec::new();
        let mut seen: HashSet<&str> = HashSet::new();
        let dedupe = !chunks.is_empty();
        let mut n = 0usize;
        let sources: Vec<&Vec<String>> = if dedupe { chunks.iter().map(|c| &**c).collect() } else { vec![&*complete] };
        for list in sources {
            for path in list {
                n += 1;
                if n.is_multiple_of(4096) && cancel.load(Ordering::Relaxed) {
                    return Vec::new();
                }
                if skip_drives != 0 && super::ntfs_service::path_drive_bit(path).is_some_and(|b| skip_drives & b != 0) {
                    continue;
                }
                if !super::jump::matches_path(path, q) || (dedupe && !seen.insert(path.as_str())) {
                    continue;
                }
                found.push((score_found(path, q, anchors, place), path.clone()));
                // 溜めすぎないように、ときどき絞る（最終の上位は、途中の上位に必ず入る）
                if found.len() >= keep * 8 + 4096 {
                    found = top(found, keep);
                }
            }
        }
        let mut out = top(found, keep);
        out.retain(|(_, p)| !exclude.contains(&normal(p)));
        out.truncate(limit);
        out
    }

    /// ファイルをフォルダと同じ点数で探す。この間も差分更新を止めない。
    #[cfg(test)]
    pub fn search_files(&self, q: &super::jump::Query, limit: usize, anchors: &super::jump::Anchors, place: &str, cancel: &AtomicBool) -> Vec<(f64, String)> {
        self.search_files_excluding_drives(q, limit, anchors, place, 0, cancel)
    }

    pub fn search_files_excluding_drives(&self, q: &super::jump::Query, limit: usize, anchors: &super::jump::Anchors, place: &str, skip_drives: u32, cancel: &AtomicBool) -> Vec<(f64, String)> {
        use super::jump::{score_found, top, Folder};
        if q.words.is_empty() || limit == 0 {
            return Vec::new();
        }
        let snapshot = self.files.read().unwrap().clone();
        let folders: Vec<(&str, &str)> = snapshot.folders().collect();
        let scan = |part: &[(&str, &str)]| {
            let mut found = Vec::new();
            let mut n = 0usize;
            for &(parent, list) in part {
                if skip_drives != 0 && super::ntfs_service::path_drive_bit(parent).is_some_and(|b| skip_drives & b != 0) {
                    continue;
                }
                let folder = Folder::new(parent, q);
                for name in list.split(files::SEP) {
                    if n.is_multiple_of(4096) && cancel.load(Ordering::Relaxed) {
                        return Vec::new();
                    }
                    n += 1;
                    if let Some(path) = folder.matched(name, q) {
                        found.push((score_found(&path, q, anchors, place), path));
                        if found.len() >= limit * 8 + 4096 {
                            found = top(found, limit);
                        }
                    }
                }
            }
            top(found, limit)
        };
        // 件数の上限が無いので、名前の量で分けて、手分けして探す
        let workers = std::thread::available_parallelism().map_or(1, usize::from).min(8);
        let share = folders.iter().map(|(_, list)| list.len()).sum::<usize>() / workers + 1;
        let scan = &scan;
        let found = std::thread::scope(|scope| {
            let mut handles = Vec::new();
            let (mut start, mut size) = (0, 0);
            for (i, (_, list)) in folders.iter().enumerate() {
                size += list.len();
                if size >= share || i + 1 == folders.len() {
                    let part = &folders[start..=i];
                    handles.push(scope.spawn(move || scan(part)));
                    (start, size) = (i + 1, 0);
                }
            }
            handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect::<Vec<_>>()
        });
        if cancel.load(Ordering::Relaxed) {
            return Vec::new();
        }
        top(found, limit)
    }

    /// Puts a listing made elsewhere (inside WSL) in place of what was known at and below `root`, and saves
    #[cfg(any(test, windows))]
    pub(super) fn replace_root(&self, root: &str, folders: Vec<String>, files: std::collections::BTreeMap<String, Vec<String>>) {
        self.splice(|p| !at_or_below(p, root), folders, files);
    }

    /// Forgets what is not at or below one of `roots`
    #[cfg(any(test, windows))]
    pub(super) fn retain_roots(&self, roots: &[String]) {
        let kept = |p: &str| roots.iter().any(|root| at_or_below(p, root));
        let all = self.dirs.read().unwrap().clone();
        if !all.iter().all(|p| kept(p)) {
            self.splice(kept, Vec::new(), Default::default());
        }
    }

    #[cfg(any(test, windows))]
    fn splice(&self, kept: impl Fn(&str) -> bool, folders: Vec<String>, files: std::collections::BTreeMap<String, Vec<String>>) {
        let mut next: Vec<String> = self.dirs.read().unwrap().iter().filter(|p| kept(p)).cloned().collect();
        let mut all = Files::clone(&self.files.read().unwrap());
        all.prune(&next);
        next.extend(folders);
        next.sort_unstable();
        next.dedup();
        for (parent, mut names) in files {
            names.sort_unstable();
            all.read(&next, &parent, &names.join("/"));
        }
        *self.dirs.write().unwrap() = Arc::new(next);
        *self.files.write().unwrap() = Arc::new(all);
        self.files_ready.store(true, Ordering::Relaxed);
        self.updated.store(now_ms(), Ordering::Relaxed);
        self.built_sig.store(signature(&self.ignore.read().unwrap()), Ordering::Relaxed);
        self.save();
    }

    /// Drops what is known of a root: another volume is there now
    #[cfg(any(test, windows, target_os = "linux"))]
    fn forget_root(&self, root: &Path) {
        let prefix = names::wire(root);
        let mut dirs = self.dirs.write().unwrap();
        let next: Vec<String> = dirs.iter().filter(|p| !real(p).starts_with(&prefix)).cloned().collect();
        let mut stored = self.files.write().unwrap();
        Arc::make_mut(&mut stored).prune(&next);
        *dirs = Arc::new(next);
    }

    pub fn ignore(&self) -> Ignore {
        Ignore::new(&self.ignore.read().unwrap())
    }

    pub fn ignore_patterns(&self) -> Vec<String> {
        self.ignore.read().unwrap().clone()
    }

    /// 開いたフォルダは裏で監視し、直下を再検査する。一覧の表示を待たせない。
    pub fn observe(&self, dir: &Path) {
        #[cfg(any(windows, target_os = "linux"))]
        self.work.add(dir, true);
        let _ = dir;
    }

    /// 操作した項目の親を裏で再検査する（親の監視は増やさない）。
    pub fn changed(&self, path: &Path) {
        #[cfg(any(windows, target_os = "linux"))]
        if let Some(parent) = path.parent() {
            self.work.add(parent, false);
        }
        let _ = path;
    }

    /// NTFS 索引サービスが受け持つドライブを、すぐに調べ直す
    pub fn recheck_service(&self) {
        #[cfg(any(windows, target_os = "linux"))]
        self.work.recheck.store(true, Ordering::Relaxed);
    }

    /// サービスが答えた。`short` は答えきれなかったドライブ。2 回続いたら、アプリを終えるまでこちらのインデックスにも入れる
    /// （PC を起動した直後など、最初の 1 回のみ間に合わないことがあるため）
    pub fn service_answered(&self, short: u32) {
        #[cfg(any(windows, target_os = "linux"))]
        {
            self.work.failed.store(false, Ordering::Relaxed);
            let again = short & self.work.last_short.swap(short, Ordering::Relaxed);
            if again & !self.work.short.fetch_or(again, Ordering::Relaxed) != 0 {
                self.recheck_service();
            }
        }
        let _ = short;
    }

    /// サービスが無かった。さっきまで受け持っていたなら、すぐにこちらで調べ始める
    pub fn service_absent(&self) {
        #[cfg(any(windows, target_os = "linux"))]
        if self.work.covered.load(Ordering::Relaxed) {
            self.recheck_service();
        }
    }

    /// An index as left by an earlier run which knows only these folders
    #[cfg(all(test, windows))]
    pub fn knowing(folders: &[PathBuf]) -> Self {
        let index = Self::load(None);
        let mut list: Vec<String> = folders.iter().map(names::wire).collect();
        list.sort();
        *index.dirs.write().unwrap() = Arc::new(list);
        index.updated.store(now_ms(), Ordering::Relaxed);
        index.built_sig.store(signature(&index.ignore.read().unwrap()), Ordering::Relaxed);
        index
    }

    #[cfg(all(test, windows))]
    pub fn service_shortfall(&self) -> u32 {
        self.work.short.load(Ordering::Relaxed)
    }

    /// サービスは動いているのに答えなかった。止まっただけなら調べ直せば分かる。続けて答えなければ、全部のドライブをこちらで調べる
    pub fn service_failed(&self) {
        #[cfg(any(windows, target_os = "linux"))]
        if self.work.failed.swap(true, Ordering::Relaxed) {
            self.work.short.store(u32::MAX, Ordering::Relaxed);
        }
        self.recheck_service();
    }

    /// このドライブ（根）を調べたことがあるか
    pub fn has_root(&self, root: &Path) -> bool {
        let root = names::wire(root);
        self.dirs.read().unwrap().binary_search(&root).is_ok()
    }

    pub fn request_rebuild(&self) {
        #[cfg(any(windows, target_os = "linux"))]
        self.work.rebuild.store(true, Ordering::Relaxed);
    }

    #[cfg(test)]
    fn reconcile(&self, dir: &Path, listed: Vec<String>) -> Option<Vec<String>> {
        let old = self.dirs.read().unwrap().clone();
        let mut next = std::borrow::Cow::Borrowed(old.as_slice());
        let added = reconcile(&mut next, dir, listed)?;
        *self.dirs.write().unwrap() = Arc::new(next.into_owned());
        Some(added)
    }

    /// 入れないものを決め、保存と違っていれば裏で作り直す。
    pub fn configure(&self, list: &[String]) {
        *self.ignore.write().unwrap() = clean_ignore(list);
        #[cfg(any(windows, target_os = "linux"))]
        self.work.check.store(true, Ordering::Relaxed);
    }

    pub fn status(&self) -> Status {
        let building = self.building.load(Ordering::Relaxed);
        #[cfg(any(windows, target_os = "linux"))]
        let building = building || self.work.rebuild.load(Ordering::Relaxed);
        Status { building, count: self.dirs.read().unwrap().len() + self.files.read().unwrap().len() }
    }

    /// 作り直すべきか（まだ作っていない・保存が古い）
    pub fn stale(&self, max_age: Duration) -> bool {
        let at = self.updated.load(Ordering::Relaxed);
        !self.files_ready.load(Ordering::Relaxed) || at == 0 || now_ms().saturating_sub(at) > max_age.as_millis() as u64 || signature(&self.ignore.read().unwrap()) != self.built_sig.load(Ordering::Relaxed)
    }

    /// 全部の語を含むフォルダ（大文字小文字は区別しない）を、`limit` 件まで。名前に当たるもの・浅いもの・短いものが先。照合の確認用（画面の検索は `search_ranked`）
    #[cfg(test)]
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

    /// 根の下を調べて、インデックスを作り直す（呼んだスレッドで、終わるまで。他で作っている最中なら、何もしない）。作れたら保存する
    #[cfg(any(test, windows, target_os = "linux"))]
    pub fn rebuild(&self, roots: &[PathBuf], skip_mounts: &HashSet<PathBuf>, throttle: Throttle) -> bool {
        self.rebuild_keeping(roots, &[], skip_mounts, throttle)
    }

    /// `rebuild`, without reading `keep`: what is known of those roots stays
    #[cfg(any(test, windows, target_os = "linux"))]
    fn rebuild_keeping(&self, roots: &[PathBuf], keep: &[PathBuf], skip_mounts: &HashSet<PathBuf>, throttle: Throttle) -> bool {
        if (roots.is_empty() && keep.is_empty()) || self.building.swap(true, Ordering::SeqCst) {
            return false;
        }
        let mut updated = false;
        loop {
            let list = self.ignore.read().unwrap().clone();
            let sig = signature(&list);
            let ignore = Ignore::new(&list);
            let old = self.dirs.read().unwrap().clone();
            // 初めて作るときは、読めた分から探せるようにする（先にホームなどを読む）
            let first = old.is_empty();
            let files = Mutex::new(Files::default());
            let publish = |batch: &[String]| self.partial.write().unwrap().push(Arc::new(batch.to_vec()));
            if first {
                self.partial.write().unwrap().clear();
            }
            // 先に読んだホームなどは、全体の走査で読み直さない。
            let priority: Vec<PathBuf> = self.priority.lock().unwrap().iter().filter(|p| {
                !roots.contains(p) && roots.iter().any(|r| p.starts_with(r) && !ignore.skips_under(r, p)) && !p.ancestors().any(|a| skip_mounts.contains(a)) && p.ancestors().all(|a| std::fs::symlink_metadata(a).is_ok_and(|m| is_local_dir(&m)))
            }).cloned().collect();
            let on_batch: Option<&Publish<'_>> = if first { Some(&publish) } else { None };
            let (mut scanned, mut failed) = if priority.is_empty() { (Vec::new(), HashSet::new()) } else { scan_with(&priority, skip_mounts, &ignore, throttle, on_batch, Some(&files), &[]) };
            let (rest, unread) = scan_with(roots, skip_mounts, &ignore, throttle, on_batch, Some(&files), &priority);
            scanned.extend(rest);
            failed.extend(unread);
            // 空のフォルダと読めないフォルダは別。読み切れなかった範囲は、前の中身を残す。
            if !roots.is_empty() && roots.iter().all(|r| failed.contains(r)) {
                self.partial.write().unwrap().clear();
                break;
            }
            failed.extend(keep.iter().cloned());
            let dirs = retain_unread(&old, scanned, &failed, skip_mounts, &ignore);
            let mut files = files.into_inner().unwrap();
            files.keep_under(&self.files.read().unwrap(), &failed);
            files.prune(&dirs);
            *self.dirs.write().unwrap() = Arc::new(dirs);
            *self.files.write().unwrap() = Arc::new(files);
            self.files_ready.store(true, Ordering::Relaxed);
            updated = true;
            self.partial.write().unwrap().clear();
            self.updated.store(now_ms(), Ordering::Relaxed);
            self.built_sig.store(sig, Ordering::Relaxed);
            self.save();
            // 作っている間に、入れないものが変わっていたら、もう一度
            if signature(&self.ignore.read().unwrap()) == sig {
                break;
            }
        }
        self.building.store(false, Ordering::SeqCst);
        updated
    }

    /// 保存する（書けなくても、インデックスは使える）
    #[cfg(any(test, windows, target_os = "linux"))]
    fn save(&self) {
        let Some(path) = &self.file else { return };
        let dirs = self.dirs.read().unwrap().clone();
        let at = self.updated.load(Ordering::Relaxed);
        let write = || -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("txt.tmp");
            let mut w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
            writeln!(w, "{HEADER} {at} {}", self.built_sig.load(Ordering::Relaxed))?;
            for d in dirs.iter() {
                writeln!(w, "{d}")?;
            }
            if self.files_ready.load(Ordering::Relaxed) {
                writeln!(w, "{FILE_SECTION}")?;
                let files = self.files.read().unwrap().clone();
                // 1 行に 1 つのフォルダ: パス、NUL、名前をつないだもの（パスと名前に、改行と NUL は入らない）
                for (parent, list) in files.folders() {
                    writeln!(w, "{parent}\0{list}")?;
                }
            }
            w.flush()?;
            drop(w);
            std::fs::rename(&tmp, path)
        };
        let _ = write();
    }
}

/// 読み切れた直下の一覧で差分を反映し、新しく見つけたフォルダを返す。
/// まとめて更新する間、索引の複製は最初の変更時の一度だけ。
#[cfg(any(test, windows, target_os = "linux"))]
fn reconcile(current: &mut std::borrow::Cow<'_, [String]>, dir: &Path, mut want: Vec<String>) -> Option<Vec<String>> {
    let dir = names::wire(dir);
    let dir = dir.as_str();
    current.binary_search_by(|p| p.as_str().cmp(dir)).ok()?;
    let sep = std::path::MAIN_SEPARATOR;
    let prefix = if dir.ends_with(sep) { dir.to_string() } else { format!("{dir}{sep}") };
    let start = current.partition_point(|p| p.as_str() <= prefix.as_str());
    let mut i = start;
    let mut have = Vec::new();
    while let Some(path) = current.get(i).and_then(|p| p.strip_prefix(&prefix)) {
        if let Some((child, _)) = path.split_once(sep) {
            // 並び順でひとまとまりになっている子孫を飛ばす。
            let end = prefix.len() + child.len() + sep.len_utf8();
            i += current[i..].partition_point(|p| p.starts_with(&current[i][..end]));
        } else {
            have.push(i);
            i += 1;
        }
    }
    want.sort_unstable();
    want.dedup();
    let mut remove = Vec::new();
    for i in have.iter().copied().filter(|&i| want.binary_search(&current[i]).is_err()) {
        remove.push(i..i + 1);
        let child_prefix = format!("{}{sep}", current[i]);
        let from = current.partition_point(|p| p < &child_prefix);
        let len = current[from..].partition_point(|p| p.starts_with(&child_prefix));
        if len != 0 {
            remove.push(from..from + len);
        }
    }
    let added: Vec<_> = want.into_iter().filter(|p| have.binary_search_by(|&i| current[i].cmp(p)).is_err()).collect();
    if remove.is_empty() && added.is_empty() {
        return None;
    }
    let next = current.to_mut();
    if !remove.is_empty() {
        remove.sort_unstable_by_key(|r| r.start);
        let mut ranges = remove.into_iter().peekable();
        let mut i = 0;
        next.retain(|_| {
            while ranges.peek().is_some_and(|r| r.end <= i) {
                ranges.next();
            }
            let keep = ranges.peek().is_none_or(|r| !r.contains(&i));
            i += 1;
            keep
        });
    }
    next.extend(added.iter().cloned());
    next.sort_unstable();
    Some(added)
}

/// `list`（並んでいる）のうち、`root` の下（root 自身を除く）
#[cfg(any(test, windows, target_os = "linux"))]
fn under<'a>(list: &'a [String], root: &str) -> &'a [String] {
    let prefix = if root.ends_with(std::path::MAIN_SEPARATOR) || root.ends_with('/') { root.to_string() } else { format!("{root}{}", std::path::MAIN_SEPARATOR) };
    let start = list.partition_point(|p| p.as_str() < prefix.as_str());
    let len = list[start..].partition_point(|p| p.starts_with(&prefix));
    let slice = &list[start..start + len];
    // 根自身（`C:\\` や `/`）は、下に数えない
    let skip = slice.iter().take_while(|p| p.len() == prefix.len()).count();
    &slice[skip..]
}

#[cfg(any(test, windows))]
fn at_or_below(path: &str, root: &str) -> bool {
    path.strip_prefix(root).is_some_and(|rest| rest.is_empty() || rest.starts_with('\\'))
}

/// Folders which were not read keep what was known of them and below them. The new exclusions apply
#[cfg(any(test, windows, target_os = "linux"))]
fn retain_unread(old: &[String], mut new: Vec<String>, failed: &HashSet<PathBuf>, skip: &HashSet<PathBuf>, ignore: &Ignore) -> Vec<String> {
    for dir in failed {
        let wire = names::wire(dir);
        // A root which is not read at all (covered by the service, or away) is listed by nothing else
        if old.binary_search(&wire).is_ok() {
            new.push(wire.clone());
        }
        new.extend(under(old, &wire).iter().filter(|p| {
            let p = real(p);
            !ignore.skips_under(dir, &p) && !p.ancestors().any(|a| skip.contains(a))
        }).cloned());
    }
    new.sort_unstable();
    new.dedup();
    new
}

type Saved = (Vec<String>, Option<Files>, u64, u64);

/// Copies through a temporary file, so a run which is ended meanwhile leaves no part of it (a failure leaves things as
/// they are: the old file is still read)
fn copy_whole(from: &Path, to: &Path) {
    let copy = || -> std::io::Result<()> {
        if let Some(dir) = to.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = to.with_extension("txt.tmp");
        std::fs::copy(from, &tmp)?;
        std::fs::rename(&tmp, to)
    };
    if let Err(e) = copy() {
        eprintln!("Fixplor: could not copy the folder index: {}", e.kind());
    }
}

fn read_saved(path: &Path) -> Option<Saved> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines();
    let first = lines.next()?;
    let (head, old) = match first.strip_prefix(HEADER) {
        Some(head) => (head, false),
        None => (first.strip_prefix(HEADER_2)?, true),
    };
    let head = head.strip_prefix(' ')?;
    let mut f = head.split_whitespace();
    let at = f.next()?.parse::<u64>().ok()?;
    let sig = f.next()?.parse::<u64>().ok()?;
    let mut dirs = Vec::new();
    let mut marker = false;
    for path in lines.by_ref() {
        if path == FILE_SECTION {
            marker = true;
            break;
        }
        dirs.push(path.to_string());
    }
    if dirs.iter().any(|p| !Path::new(p).is_absolute()) || dirs.windows(2).any(|p| p[0] >= p[1]) {
        return None;
    }
    let files = marker.then(|| {
        let mut files = Files::default();
        if old {
            let mut folders = std::collections::BTreeMap::<&str, Vec<&str>>::new();
            for path in lines.map(Path::new) {
                if let (Some(parent), Some(name)) = (path.parent().and_then(Path::to_str), path.file_name().and_then(|n| n.to_str())) {
                    folders.entry(parent).or_default().push(name);
                }
            }
            for (parent, list) in folders {
                files.read(&dirs, parent, &list.join("/"));
            }
        } else {
            for (parent, list) in lines.filter_map(|line| line.split_once('\0')) {
                files.read(&dirs, parent, list);
            }
        }
        files
    });
    // 以前の形はファイルを途中までしか持たないので、古い扱いにして作り直す（それまでは、これで探す）
    Some((dirs, files, at, if old { 0 } else { sig }))
}

/// `hay` が `needle`（小文字にそろえた語）を、大文字小文字を区別せずに含むか。ASCII だけなら、確保なしで比べる
pub(super) fn contains_ci(hay: &str, needle: &str) -> bool {
    if needle.is_ascii() && hay.is_ascii() {
        let n = needle.as_bytes();
        return hay.as_bytes().windows(n.len()).any(|w| w.eq_ignore_ascii_case(n));
    }
    if !needle.is_ascii() && hay.is_ascii() {
        return false;
    }
    hay.to_lowercase().contains(needle)
}

/// `/proc/self/mounts` から、入れないマウント先（仮想・ネットワーク・snap など）を取り出す。`/` 自身は入れない
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn skipped_mounts(text: &str) -> HashSet<PathBuf> {
    const SKIP: &[&str] = &[
        "proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "cgroup", "cgroup2", "pstore", "bpf", "debugfs", "tracefs", "securityfs", "configfs", "fusectl", "mqueue", "hugetlbfs", "autofs", "binfmt_misc", "nfs", "nfs4", "cifs", "smb3", "smbfs", "squashfs", "overlay", "ramfs",
        "efivarfs", "nsfs", "rpc_pipefs", "9p", "afs", "ceph", "glusterfs", "lustre", "ncpfs", "davfs",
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

#[cfg(any(test, windows, target_os = "linux"))]
fn is_local_dir(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Reparse point（ジャンクションなど）を辿らない。
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_dir()
}

/// 直下を読む: (フォルダのパス, ファイルの名前)。途中のエラーでも一覧全体を失敗とし、削除の根拠にはしない。
#[cfg(any(test, windows, target_os = "linux"))]
fn read_children(dir: &Path, skip: &HashSet<PathBuf>, ignore: &Ignore, collect_files: bool) -> std::io::Result<(Vec<String>, Vec<String>)> {
    if !is_local_dir(&std::fs::symlink_metadata(dir)?) {
        return Err(std::io::Error::from(std::io::ErrorKind::NotADirectory));
    }
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        // UTF-8 でない名前も、印の形で入れる（フォルダへジャンプで開けるように）
        let name = names::wire(entry.file_name());
        if name.contains(['\r', '\n']) {
            continue;
        }
        let path = entry.path();
        let text = names::wire(&path);
        if skip.contains(&path) || ignore.skips(&name, &text) {
            continue;
        }
        let kind = entry.file_type()?;
        if kind.is_dir() {
            #[cfg(windows)]
            if !is_local_dir(&entry.metadata()?) {
                continue;
            }
            dirs.push(text);
        } else if collect_files && kind.is_file() && !name.starts_with('.') {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                // 隠し属性・再解析ポイントは候補にしない。フォルダの一覧には影響させない。
                if !entry.metadata().is_ok_and(|m| m.file_attributes() & (0x2 | 0x400) == 0) {
                    continue;
                }
            }
            files.push(name);
        }
    }
    Ok((dirs, files))
}

/// 読んでいる途中の結果を、探せるようにするまとまりの大きさ
#[cfg(any(test, windows, target_os = "linux"))]
const BATCH: usize = 1024;

/// 根の下のフォルダを、全部集める（根も含める）。複数のスレッドで読む（共有のスタックから取る）。結果はパスの順に並べる
#[cfg(test)]
fn scan(roots: &[PathBuf], skip_mounts: &HashSet<PathBuf>, ignore: &Ignore, throttle: Throttle) -> Vec<String> {
    scan_with(roots, skip_mounts, ignore, throttle, None, None, &[]).0
}

#[cfg(any(test, windows, target_os = "linux"))]
type Publish<'a> = dyn Fn(&[String]) + Sync + 'a;

/// 見つけた分をまとまりごとに `on_batch` へ渡しながら、根の下を読む（`scan` と同じ。渡した分は、返す一覧にも入る）
#[cfg(any(test, windows, target_os = "linux"))]
fn scan_with(roots: &[PathBuf], skip_mounts: &HashSet<PathBuf>, ignore: &Ignore, throttle: Throttle, on_batch: Option<&Publish<'_>>, files: Option<&Mutex<Files>>, visited: &[PathBuf]) -> (Vec<String>, HashSet<PathBuf>) {
    let mut first = Vec::new();
    let mut stack: Vec<PathBuf> = Vec::new();
    for root in roots {
        let s = names::wire(root);
        if !s.contains(['\r', '\n']) {
            first.push(s);
        }
        stack.push(root.clone());
    }
    // これから読むフォルダ（スタック）と、読んでいる最中の数。どちらも空になったら終わり
    let shared = Mutex::new(stack);
    let failed = Mutex::new(HashSet::new());
    let busy = std::sync::atomic::AtomicUsize::new(0);
    let workers = throttle.workers.max(1);
    if let Some(f) = on_batch {
        f(&first);
    }
    let mut parts: Vec<Vec<String>> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                scope.spawn(|| {
                    if throttle.low_priority {
                        lower_priority();
                    }
                    let mut out: Vec<String> = Vec::new();
                    // `on_batch` へ渡し済みの数
                    let mut sent = 0usize;
                    let mut processed = 0usize;
                    loop {
                        let next = {
                            let mut s = shared.lock().unwrap();
                            let n = s.pop();
                            if n.is_some() {
                                busy.fetch_add(1, Ordering::SeqCst);
                            }
                            n
                        };
                        let Some(dir) = next else {
                            if busy.load(Ordering::SeqCst) == 0 {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(1));
                            continue;
                        };
                        match read_children(&dir, skip_mounts, ignore, files.is_some()) {
                            Ok((found, paths)) => {
                                if let Some(files) = files.filter(|_| !paths.is_empty()) {
                                    files.lock().unwrap().replace(&dir, paths);
                                }
                                // 見つけたフォルダを積んでから、このフォルダを読み終えたことにする
                                shared.lock().unwrap().extend(found.iter().map(|p| real(p)).filter(|p| !visited.contains(p)));
                                out.extend(found);
                            }
                            Err(_) => {
                                failed.lock().unwrap().insert(dir);
                            }
                        }
                        busy.fetch_sub(1, Ordering::SeqCst);
                        processed += 1;
                        if throttle.low_priority && processed.is_multiple_of(32) {
                            std::thread::sleep(Duration::from_millis(2));
                        }
                        if let Some(f) = on_batch {
                            if out.len() - sent >= BATCH {
                                f(&out[sent..]);
                                sent = out.len();
                            }
                        }
                    }
                    if let Some(f) = on_batch {
                        if out.len() > sent {
                            f(&out[sent..]);
                        }
                    }
                    out
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap_or_default()).collect()
    });
    let mut out = first;
    for p in &mut parts {
        out.append(p);
    }
    out.sort_unstable();
    (out, failed.into_inner().unwrap())
}

/// Drive letters which are not there now, a bit each (Windows only). What the index knows of them is kept for when
/// they are back, and left out of searches meanwhile
pub(super) fn absent_drives() -> u32 {
    #[cfg(windows)]
    {
        // SAFETY: takes nothing and returns a bit mask
        !unsafe { windows::Win32::Storage::FileSystem::GetLogicalDrives() }
    }
    #[cfg(not(windows))]
    {
        0
    }
}

/// The serial number of the volume at a root (Windows only). `None`: no medium, or not readable
#[cfg(any(windows, target_os = "linux"))]
fn volume_serial(root: &Path) -> Option<u32> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::GetVolumeInformationW;
        let wide: Vec<u16> = root.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let mut serial = 0;
        // SAFETY: the path is null-terminated UTF-16 which lives through the call, and `serial` is a valid place
        unsafe { GetVolumeInformationW(PCWSTR(wide.as_ptr()), None, Some(&mut serial), None, None, None) }.ok().map(|()| serial)
    }
    #[cfg(not(windows))]
    {
        let _ = root;
        None
    }
}

/// インデックスを作る根: Windows は固定・取り外せるドライブ、Linux は `/`。Android などは、作らない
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
                // 読めるかは調べない。一時的に読めないドライブを、外れた（インデックスから消す）とみなさないため
                kind == 2 || kind == 3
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

/// 起動時の確認・変更通知・設定からの再作成を、同じ裏のスレッドで扱う。
pub fn spawn_background(index: &Arc<DirIndex>) {
    #[cfg(any(windows, target_os = "linux"))]
    maintenance::spawn(index, |short| maintenance::Plan::new(default_roots(), default_skip_mounts(), super::ntfs_service::drives(), short).with_volumes(volume_serial));
    let _ = index;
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
    fn 隠し_node_modules_ごみ箱などは_入れず_他は全部入れる() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["docs/in", "pics", ".git/objects", ".cache/x", "app/node_modules/pkg", "app/src", "__pycache__", "$RECYCLE.BIN/s", "lost+found"]);
        std::fs::write(t.path().join("docs/file.txt"), "x").unwrap();
        let mut got = rel(t.path(), &scan(&[t.path().to_path_buf()], &HashSet::new(), &Ignore::new(&default_ignore()), Throttle::NONE));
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
        let mut got = rel(t.path(), &scan(&[t.path().to_path_buf()], &HashSet::new(), &Ignore::new(&default_ignore()), Throttle::NONE));
        got.sort();
        assert_eq!(got, vec!["", "/a", "/a/b"]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn folders_that_are_not_utf8_are_indexed_saved_and_found() {
        use std::os::unix::ffi::OsStrExt;
        let t = tempfile::tempdir().unwrap();
        // 「テスト」の Shift_JIS と、その下の EUC-JP
        let deep = t.path().join(std::ffi::OsStr::from_bytes(b"\x83e\x83X\x83g")).join(std::ffi::OsStr::from_bytes(b"\xa5\xc6\xa5\xb9\xa5\xc8"));
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join(std::ffi::OsStr::from_bytes(b"a\x80.txt")), "x").unwrap();
        let saved = tempfile::tempdir().unwrap();
        let file = saved.path().join("dir-index.txt");
        let built = DirIndex::load(Some(file.clone()));
        assert!(built.rebuild(&[t.path().to_path_buf()], &HashSet::new(), Throttle::NONE));
        // The folders are read back from the saved file; the files are only in memory
        let index = DirIndex::load(Some(file));
        assert!(index.has_root(t.path()));
        let anchors = super::super::jump::Anchors::new(&[], Vec::<String>::new());
        let query = |word: &str| super::super::jump::Query::new(&[word.to_string()]);
        let found = index.search_ranked(&query("テスト/テスト"), 10, &anchors, "local", &HashSet::new(), &AtomicBool::new(false));
        assert_eq!(found.iter().map(|(_, p)| real(p)).collect::<Vec<_>>(), vec![deep.clone()]);
        let files = built.search_files(&query(".txt"), 10, &anchors, "local", &AtomicBool::new(false));
        assert_eq!(files.iter().map(|(_, p)| real(p)).collect::<Vec<_>>(), vec![deep.join(std::ffi::OsStr::from_bytes(b"a\x80.txt"))]);
    }

    #[test]
    fn 飛ばすマウント先と_読めない根() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["keep/x", "mnt/nas/y"]);
        let skip = HashSet::from([t.path().join("mnt/nas")]);
        let mut got = rel(t.path(), &scan(&[t.path().to_path_buf(), t.path().join("none")], &skip, &Ignore::new(&default_ignore()), Throttle::NONE));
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
        assert_eq!(idx.status(), Status { building: false, count: 0 });
        idx.rebuild(&[t.path().join("one"), t.path().join("three")], &HashSet::new(), Throttle::NONE);
        let st = idx.status();
        assert_eq!(st.count, 3);
        assert!(!st.building);
        assert!(!idx.stale(MAX_AGE));
        let again = DirIndex::load(Some(file.clone()));
        assert_eq!(again.status(), st);
        assert!(!again.stale(MAX_AGE), "作った時刻が残っている");
        // with the separator, which the random name of the temporary folder cannot contain
        assert_eq!(again.search(&q(&[&format!("one{}two", std::path::MAIN_SEPARATOR)]), 5).len(), 1);
        std::fs::write(&file, "not an index\nx").unwrap();
        assert_eq!(DirIndex::load(Some(file.clone())).status().count, 0);
        std::fs::write(&file, format!("{HEADER} 1 1 1\nrelative\n")).unwrap();
        assert_eq!(DirIndex::load(Some(file)).status().count, 0);
    }

    #[test]
    fn 見たフォルダの中身で_増えたものを足し_無くなったものとその下を消す() {
        let (t, idx) = built(&["a/b/c", "a/x", "z"]);
        let a = t.path().join("a");
        let count = |idx: &DirIndex| idx.status().count;
        // 根・a・a/b・a/b/c・a/x・z
        assert_eq!(count(&idx), 6);
        // 取り除く: b（と、その下の c）が無くなり、new ができた
        let listed = || [a.join("x"), a.join("new")].iter().map(|p| p.to_str().unwrap().to_string()).collect();
        assert_eq!(idx.reconcile(&a, listed()), Some(vec![a.join("new").to_str().unwrap().to_string()]));
        assert_eq!(count(&idx), 5);
        let sep = std::path::MAIN_SEPARATOR;
        assert_eq!(idx.search(&q(&[&format!("{sep}a{sep}new")]), 5).len(), 1);
        assert!(idx.search(&q(&[&format!("{sep}a{sep}b")]), 5).is_empty());
        // 同じ中身では何も変わらない（重複もしない）。インデックスに無いフォルダも変更しない。
        assert_eq!(idx.reconcile(&a, listed()), None);
        assert_eq!(count(&idx), 5);
        assert_eq!(idx.reconcile(&t.path().join("outside"), Vec::new()), None);
        assert_eq!(count(&idx), 5);
    }

    #[test]
    fn 差分更新で似た名前の隣のフォルダは消さない() {
        let (t, idx) = built(&["a/x", "a-1/y", "aa/z"]);
        let keep = ["a-1", "aa"].map(|p| t.path().join(p).to_str().unwrap().to_string());
        assert_eq!(idx.reconcile(t.path(), keep.to_vec()), Some(Vec::new()));
        assert_eq!(rel(t.path(), &idx.dirs.read().unwrap()), vec!["", "/a-1", "/a-1/y", "/aa", "/aa/z"]);
    }

    #[test]
    fn 保存は_もう一つの場所からも読める・何も見つからない再作成では_捨てない() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["one/two"]);
        let old = t.path().join("cache").join("dir-index.txt");
        let new = t.path().join("data").join("dir-index.txt");
        let first = DirIndex::load(Some(old.clone()));
        first.rebuild(&[t.path().join("one")], &HashSet::new(), Throttle::NONE);
        let moved = DirIndex::load_from(Some(new.clone()), Some(old.clone()));
        assert_eq!(moved.status().count, 2);
        // written under the new name as it was read
        assert_eq!(std::fs::read(&new).unwrap(), std::fs::read(&old).unwrap());
        // 読めない根（何も見つからない）: 今あるものを残す
        moved.rebuild(&[t.path().join("no-such-root")], &HashSet::new(), Throttle::NONE);
        assert_eq!(moved.status().count, 2);
        assert!(!moved.status().building);
    }

    #[test]
    fn 作っている最中は_もう一つ作り始めない() {
        let idx = DirIndex::load(None);
        idx.building.store(true, Ordering::SeqCst);
        assert!(!idx.rebuild(&[], &HashSet::new(), Throttle::NONE));
        assert!(idx.status().building);
    }

    fn ign(list: &[&str]) -> Ignore {
        Ignore::new(&list.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn 入れないもの_名前とパス_ワイルドカード() {
        let i = ign(&[".*", "node_modules", "build-*", "tmp?", "/srv/cache", "/data/*/old", "  ", "# メモ"]);
        assert!(i.skips(".git", "/x/.git"));
        assert!(i.skips("node_modules", "/x/node_modules"));
        assert!(i.skips("build-1", "/x/build-1"));
        assert!(i.skips("build-", "/x/build-"));
        assert!(!i.skips("rebuild-1", "/x/rebuild-1"));
        assert!(i.skips("tmp1", "/x/tmp1") && !i.skips("tmp", "/x/tmp") && !i.skips("tmp12", "/x/tmp12"));
        assert!(i.skips("cache", "/srv/cache"));
        assert!(i.skips("deep", "/srv/cache/deep"));
        assert!(!i.skips("cache", "/srv/cache2"));
        assert!(!i.skips("cache", "/home/srv/cache"));
        assert!(i.skips("old", "/data/a/old"));
        assert!(!i.skips("old", "/data/a/b/old"));
        assert!(!i.skips("docs", "/x/docs"));
        assert!(ign(&["\\srv\\cache"]).skips("cache", "/srv/cache"));
        assert!(!ign(&[]).skips(".git", "/x/.git"));
    }

    #[test]
    fn 既定の入れないものと_整え方() {
        let d = default_ignore();
        assert!(d.contains(&".*".to_string()) && d.contains(&"node_modules".to_string()));
        assert!(d.contains(&"/proc".to_string()) && d.contains(&"?:\\Windows".to_string()));
        let i = Ignore::new(&d);
        assert!(i.skips("proc", "/proc") && i.skips("Windows", "C:\\Windows") && i.skips("System32", "D:/Windows/System32"));
        assert!(!i.skips("Windows", "/home/me/Windows") && !i.skips("proc", "C:/proc") && !i.skips("run", "C:/Users/run"));
        assert_eq!(clean_ignore(&[" a ".into(), "".into(), "#c".into(), "a".into(), "b".into()]), vec!["a", "b"]);
    }

    #[test]
    fn 入れないものを変えると_古い扱いになり_作り直すと反映される() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["keep", ".hidden", "vendor/x"]);
        let file = t.path().join("c").join("dir-index.txt");
        let idx = DirIndex::load(Some(file.clone()));
        let roots = [t.path().to_path_buf()];
        idx.rebuild(&roots, &HashSet::new(), Throttle::NONE);
        assert!(!idx.stale(MAX_AGE));
        assert!(idx.search(&q(&["hidden"]), 5).is_empty());
        assert_eq!(idx.search(&q(&["vendor"]), 5).len(), 2);
        // 同じ設定の保存は、読み直しても古くならない
        assert!(!DirIndex::load(Some(file.clone())).stale(MAX_AGE));
        idx.configure(&["vendor".to_string()]);
        assert!(idx.stale(MAX_AGE));
        idx.rebuild(&roots, &HashSet::new(), Throttle::NONE);
        assert!(!idx.stale(MAX_AGE));
        assert_eq!(idx.search(&q(&["hidden"]), 5).len(), 1);
        assert!(idx.search(&q(&["vendor"]), 5).is_empty());
        // 既定で読み直したところは、作ったときとリストが違うので古い扱い
        assert!(DirIndex::load(Some(file)).stale(MAX_AGE));
    }

    fn ranked(idx: &DirIndex, words: &[&str], limit: usize, exclude: &[&str]) -> Vec<String> {
        use super::super::jump::{normal, Anchors, Query};
        let ex: HashSet<String> = exclude.iter().map(|e| normal(e)).collect();
        let anchors = Anchors::new(&[], Vec::<&str>::new());
        idx.search_ranked(&Query::new(&q(words)), limit, &anchors, "local", &ex, &AtomicBool::new(false)).into_iter().map(|(_, p)| p).collect()
    }

    #[test]
    fn 並べて探す_名前の当たりと長さが先_除くものを除いても上位の件数を満たす() {
        let (t, idx) = built(&["a/my-docs", "docs", "docs-old", "z/docs/inner", "b/docs"]);
        let all = rel(t.path(), &ranked(&idx, &["docs"], 10, &[]));
        // 名前が同じ → 名前が長い → 名前の途中から当たる → パスだけ
        assert_eq!(all.len(), 6, "{all:?}");
        for d in ["/docs", "/b/docs", "/z/docs"] {
            assert!(all[..3].contains(&d.to_string()), "{all:?}");
        }
        assert_eq!(all[3], "/docs-old");
        assert_eq!(all[4], "/a/my-docs");
        assert_eq!(all[5], "/z/docs/inner");
        // すでに候補にあるものを除いても、上位 3 件は埋まる
        let base = t.path().to_string_lossy().into_owned();
        let skipped = ranked(&idx, &["docs"], 3, &[&format!("{base}/docs"), &format!("{base}/b/docs")]);
        assert_eq!(rel(t.path(), &skipped), vec!["/z/docs", "/docs-old", "/a/my-docs"]);
        assert!(ranked(&idx, &[], 5, &[]).is_empty());
    }

    #[test]
    fn 並べて探す途中で中止すると_空() {
        use super::super::jump::{Anchors, Query};
        let (_t, idx) = built(&["docs"]);
        let anchors = Anchors::new(&[], ["local"]);
        // 4096 件ごとに見るので、小さいインデックスでは最後まで読む。多いときだけ止まる
        let many: Vec<String> = (0..9000).map(|i| format!("/x/docs{i}")).collect();
        *idx.dirs.write().unwrap() = Arc::new(many);
        assert!(idx.search_ranked(&Query::new(&q(&["docs"])), 5, &anchors, "local", &HashSet::new(), &AtomicBool::new(true)).is_empty());
        assert_eq!(idx.search_ranked(&Query::new(&q(&["docs"])), 5, &anchors, "local", &HashSet::new(), &AtomicBool::new(false)).len(), 5);
    }

    #[test]
    fn 並べて探す_指定したドライブを除外する() {
        use super::super::jump::{Anchors, Query};
        let idx = DirIndex::load(None);
        *idx.dirs.write().unwrap() = Arc::new(vec![r"C:\work\docs".into(), r"D:\work\docs".into()]);
        {
            let mut stored = idx.files.write().unwrap();
            let files = Arc::make_mut(&mut *stored);
            files.replace(Path::new(r"C:\work"), vec!["docs.txt".into()]);
            files.replace(Path::new(r"D:\work"), vec!["docs.txt".into()]);
        }
        let anchors = Anchors::new(&[], ["local"]);
        let c_bit = 1u32 << (b'C' - b'A');
        let dirs = idx.search_ranked_excluding_drives(&Query::new(&q(&["docs"])), 10, &anchors, "local", &HashSet::new(), c_bit, &AtomicBool::new(false));
        assert_eq!(dirs.into_iter().map(|(_, p)| p).collect::<Vec<_>>(), vec![r"D:\work\docs"]);
        let files = idx.search_files_excluding_drives(&Query::new(&q(&["docs"])), 10, &anchors, "local", c_bit, &AtomicBool::new(false));
        assert_eq!(files.into_iter().map(|(_, p)| p).collect::<Vec<_>>(), vec![join(r"D:\work", "docs.txt")]);
    }

    fn found_files(idx: &DirIndex, words: &[&str], limit: usize) -> Vec<String> {
        use super::super::jump::{Anchors, Query};
        let anchors = Anchors::new(&[], ["local"]);
        idx.search_files(&Query::new(&q(words)), limit, &anchors, "local", &AtomicBool::new(false)).into_iter().map(|(_, p)| p).collect()
    }

    #[test]
    fn ファイルは件数の上限無しで入れ_保存して読み直しても同じ() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["many", "sub/inner"]);
        for i in 0..5000 {
            std::fs::write(t.path().join(format!("many/f{i:04}.txt")), "").unwrap();
        }
        std::fs::write(t.path().join("sub/inner/note.txt"), "").unwrap();
        std::fs::write(t.path().join("sub/.hidden.txt"), "").unwrap();
        let saved = tempfile::tempdir().unwrap();
        let file = saved.path().join("dir-index.txt");
        let built = DirIndex::load(Some(file.clone()));
        assert!(built.rebuild(&[t.path().to_path_buf()], &HashSet::new(), Throttle::NONE));
        for idx in [&built, &DirIndex::load(Some(file))] {
            // 根・many・sub・sub/inner と、ファイル 5001 件
            assert_eq!(idx.status().count, 4 + 5001);
            assert_eq!(found_files(idx, &["f4999"], 10).len(), 1);
            assert_eq!(found_files(idx, &[".txt"], 6000).len(), 5001);
            assert_eq!(found_files(idx, &[".txt"], 100).len(), 100);
            // 語は、フォルダのパスと名前に分かれていても、区切りをまたいでいても当たる
            let note = join(t.path().join("sub").join("inner").to_str().unwrap(), "note.txt");
            assert_eq!(found_files(idx, &["inner", "note"], 10), vec![note.clone()]);
            let across = format!("inner{}note", std::path::MAIN_SEPARATOR);
            assert_eq!(found_files(idx, &[&across], 10), vec![note]);
            assert!(found_files(idx, &["hidden"], 10).is_empty());
        }
    }

    #[test]
    fn 以前の形の保存も読み_古い扱いにする() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join("a");
        let sub = root.join("b");
        let path = |p: &Path| p.to_str().unwrap().to_string();
        let file = t.path().join("dir-index.txt");
        let text = [format!("{HEADER_2} {} {}", now_ms(), signature(&default_ignore())), path(&root), path(&sub), FILE_SECTION.to_string(), path(&sub.join("one.txt")), path(&sub.join("two.txt"))].join("\n");
        std::fs::write(&file, text + "\n").unwrap();
        let idx = DirIndex::load(Some(file));
        assert_eq!(idx.status().count, 4);
        // the name of the temporary folder is random and can contain a short word
        assert_eq!(found_files(&idx, &["two.txt"], 10), vec![path(&sub.join("two.txt"))]);
        assert!(idx.stale(MAX_AGE));
    }

    #[test]
    fn 読めなかった範囲だけ前の中身を残す_新しい除外は反映する() {
        let t = tempfile::tempdir().unwrap();
        let paths = |paths: &[&str]| paths.iter().map(|p| t.path().join(p.replace('/', std::path::MAIN_SEPARATOR_STR)).to_str().unwrap().to_string()).collect::<Vec<_>>();
        let old = paths(&["a", "a/old", "b", "b/old", "b/skip", "b/skip/deep"]);
        let new = paths(&["a", "b"]);
        let got = retain_unread(&old, new, &HashSet::from([t.path().join("b")]), &HashSet::new(), &ign(&["skip"]));
        assert_eq!(got, paths(&["a", "b", "b/old"]));
    }

    #[test]
    fn 読めて空になった根は古い子を残さない() {
        let (t, idx) = built(&["child/deep"]);
        std::fs::remove_dir_all(t.path().join("child")).unwrap();
        assert!(idx.rebuild(&[t.path().to_path_buf()], &HashSet::new(), Throttle::NONE));
        assert_eq!(idx.status().count, 1);
    }

    #[cfg(unix)]
    #[test]
    fn 権限を失った子の下だけ残し_読み直せたら削除を反映する() {
        use std::os::unix::fs::PermissionsExt;
        let (t, idx) = built(&["locked/child", "other/child"]);
        let locked = t.path().join("locked");
        std::fs::remove_dir_all(locked.join("child")).unwrap();
        std::fs::remove_dir_all(t.path().join("other/child")).unwrap();
        let mode = std::fs::metadata(&locked).unwrap().permissions();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        let blocked = std::fs::read_dir(&locked).is_err();
        let roots = [t.path().to_path_buf()];
        let rebuilt = idx.rebuild(&roots, &HashSet::new(), Throttle::NONE);
        std::fs::set_permissions(&locked, mode).unwrap();
        assert!(rebuilt);
        assert_eq!(idx.status().count, if blocked { 4 } else { 3 });
        assert!(idx.rebuild(&roots, &HashSet::new(), Throttle::NONE));
        assert_eq!(idx.status().count, 3);
    }

    #[test]
    fn 読めなかった根だけは_作り直しても前の中身を残す() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["one/a", "two/b"]);
        let idx = DirIndex::load(None);
        let roots = [t.path().join("one"), t.path().join("two")];
        idx.rebuild(&roots, &HashSet::new(), Throttle::NONE);
        assert_eq!(idx.status().count, 4);
        // two を消し（読めなくし）、one に新しいフォルダを足す
        std::fs::remove_dir_all(t.path().join("two")).unwrap();
        tree(t.path(), &["one/c"]);
        idx.rebuild(&roots, &HashSet::new(), Throttle::NONE);
        let got = rel(t.path(), &idx.dirs.read().unwrap());
        assert!(got.contains(&"/one/c".to_string()) && got.contains(&"/two/b".to_string()), "{got:?}");
    }

    #[test]
    fn files_of_a_folder_which_was_not_read_stay() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["one/deep", "two"]);
        let one = t.path().join("one");
        std::fs::write(one.join("top.txt"), "").unwrap();
        std::fs::write(one.join("deep").join("inner.txt"), "").unwrap();
        let idx = DirIndex::load(None);
        let roots = [one.clone(), t.path().join("two")];
        assert!(idx.rebuild(&roots, &HashSet::new(), Throttle::NONE));
        std::fs::remove_dir_all(&one).unwrap();
        assert!(idx.rebuild(&roots, &HashSet::new(), Throttle::NONE));
        assert_eq!(found_files(&idx, &[".txt"], 10).len(), 2);
    }

    #[test]
    fn 初めて作るときは_先に読むフォルダから_作る途中でも探せる() {
        use super::super::jump::{Anchors, Query};
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["home/me/projects", "opt/projects"]);
        let idx = Arc::new(DirIndex::load(None));
        idx.set_priority(vec![t.path().join("home")]);
        assert_eq!(idx.note().0, IndexState::None);
        idx.rebuild(&[t.path().to_path_buf()], &HashSet::new(), Throttle::NONE);
        assert_eq!(idx.note().0, IndexState::Ready);
        // 作り終えたら、途中の分は捨てる
        assert!(idx.partial.read().unwrap().is_empty());
        // 読んだ分は、結果と同じものを、まとまりで渡す
        let batches = Mutex::new(Vec::<String>::new());
        let push = |b: &[String]| batches.lock().unwrap().extend(b.iter().cloned());
        let (mut full, _) = scan_with(&[t.path().to_path_buf()], &HashSet::new(), &Ignore::new(&default_ignore()), Throttle::NONE, Some(&push), None, &[]);
        let mut sent = batches.into_inner().unwrap();
        full.sort();
        sent.sort();
        assert_eq!(sent, full);
        // 読めた分を、まとまりで公開すると、これだけで探せる（完全なものが空のとき）
        let part = DirIndex::load(None);
        part.building.store(true, Ordering::SeqCst);
        part.partial.write().unwrap().push(Arc::new(vec!["/h/projects".to_string()]));
        part.partial.write().unwrap().push(Arc::new(vec!["/h/projects".to_string(), "/o/projects".to_string()]));
        assert_eq!(part.note(), (IndexState::First, 3));
        let anchors = Anchors::new(&[], ["local"]);
        let got = part.search_ranked(&Query::new(&q(&["projects"])), 10, &anchors, "local", &HashSet::new(), &AtomicBool::new(false));
        // 重なって公開した分は、一つにする
        assert_eq!(got.len(), 2);
    }

    #[test]
    fn 作り直している間は_前のインデックスで探す() {
        let (_t, idx) = built(&["docs"]);
        idx.building.store(true, Ordering::SeqCst);
        assert_eq!(idx.note().0, IndexState::Rebuilding);
        idx.building.store(false, Ordering::SeqCst);
        assert_eq!(idx.note().0, IndexState::Ready);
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
