//! このデバイスのフォルダのインデックス（「フォルダへジャンプ」の、いちばん優先度の低い候補）。Tauri には依らない（`lib.rs` が、起動と、コマンドから使う）。
//!
//! - フォルダの絶対パスだけを、メモリに持つ（ファイルは入れない）。保存は、アプリのキャッシュの `dir-index.txt`（1 行に 1 パス。先頭行は版と作った時刻）。起動したら、保存があれば、すぐ使える。
//! - 作り直しは、起動したらすぐ、裏のスレッドで 1 回。保存が `MAX_AGE` より古い・無いときだけ。作っている間も、前のインデックスで探せる。
//! - **邪魔をしない**: 数フォルダ読むごとに少し眠る（`Throttle`）。根の中は 1 つのスレッドで、順に深さ優先で下りる。
//! - 入れないもの（`Ignore`。利用者が設定で編集できる。既定は `default_ignore`）: 名前（`*`・`?` が使える。`.*` は `.` で始まるもの）か、パス（`/` か `\` を含む。その下も入れない）。
//!   これとは別に、いつも入れないもの: OS が作る仮想・ネットワークのマウント先（`/proc/self/mounts` の種類で見分ける）・シンボリックリンク・ジャンクション。Windows は、固定ドライブと取り外せるドライブだけ。
//! - 入れないものを変えたら、保存のインデックスは古い扱い（保存に、作ったときのリストの印を持つ）。設定から、すぐ作り直せる。
//! - 名前に改行を含むものは入れない。読めないフォルダは飛ばす。
//! - 探すのは、大文字小文字を区別しない部分一致（全部の語を含むもの）。並べ方は `jump.rs`（名前の当たり方・頻度・基準点からの近さ）。`search` は、名前・浅さ・短さだけの簡易な並べ方。
//! - 初めて作るとき（保存が無い）は、ホームなど先に読むフォルダ（`set_priority`）を読み終えた分から、続けて読んだ分も少しずつ、探せるようにする（`partial`）。全部読めたら、完全なものに入れ替える。
//!   作り直すときは、前のインデックスで探し続け、読めた根だけを新しいものに入れ替える（読めなかった根は、前の中身を残す）。

use super::places::unescape_mount;
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 保存したインデックスが、これより古ければ作り直す
pub const MAX_AGE: Duration = Duration::from_secs(12 * 60 * 60);
const HEADER: &str = "#fixplor-dirindex 2";

/// インデックスの様子（画面が「作成中」の案内を出すため）
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub building: bool,
    pub count: usize,
    /// 最後に作った時刻（UNIX 時間のミリ秒。まだ無ければ 0）
    pub updated: u64,
    /// 最後に作ったときにかかった時間（ミリ秒。わからなければ 0）
    pub took_ms: u64,
}

/// 探すときのインデックスの様子
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum IndexState {
    /// 使える（作っている最中ではない）
    Ready,
    /// 前のインデックスで探している。裏で作り直し中
    Rebuilding,
    /// 初めて作っている最中。読めた分だけで探している（見つからなくても、まだ無いだけかもしれない）
    First,
    /// まだ無い・作っていない（Android など）
    None,
}

/// 読むときの使い方: 同時に読むスレッドの数と、優先度を下げるか
#[derive(Debug, Clone, Copy)]
pub struct Throttle {
    pub workers: usize,
    pub low_priority: bool,
}

impl Throttle {
    /// 裏で作るとき: 複数のスレッドで、優先度を下げて読む
    pub const GENTLE: Throttle = Throttle { workers: 4, low_priority: true };
    #[cfg(test)]
    pub const NONE: Throttle = Throttle { workers: 1, low_priority: false };
}

/// このスレッドの優先度を下げる（Windows だけ。他の OS では何もしない）
fn lower_priority() {
    #[cfg(windows)]
    {
        use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};
        // SAFETY: 現在のスレッドの擬似ハンドルに、優先度を設定するだけ
        let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL) };
    }
}

pub struct DirIndex {
    file: Option<PathBuf>,
    dirs: RwLock<Arc<Vec<String>>>,
    updated: AtomicU64,
    took_ms: AtomicU64,
    building: AtomicBool,
    /// 入れないもの（利用者の編集か、既定）
    ignore: RwLock<Vec<String>>,
    /// 持っているインデックスを作ったときの、入れないものの印
    built_sig: AtomicU64,
    /// 保存の書き込みが重ならないように
    saving: Mutex<()>,
    /// 入れないマウント先（`observe` が使う）
    skip: Mutex<HashSet<PathBuf>>,
    /// 最後に保存した時刻（ms）。`observe` の保存を間引く
    saved_at: AtomicU64,
    /// 初めて作っている間の、読めた分（まとまりごと。探すときは、まとまりの一覧だけを写す）
    partial: RwLock<Vec<Arc<Vec<String>>>>,
    /// 初めて作るとき、先に読むフォルダ
    priority: Mutex<Vec<PathBuf>>,
}

/// `observe` が保存を書き直す間隔
const OBSERVE_SAVE_MS: u64 = 30_000;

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

    /// 名前が `name`、パスが `path` のフォルダを、入れないか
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
        let (dirs, updated, sig, took) = file.as_deref().and_then(read_saved).or_else(|| other.as_deref().and_then(read_saved)).unwrap_or_default();
        Self {
            file,
            dirs: RwLock::new(Arc::new(dirs)),
            updated: AtomicU64::new(updated),
            took_ms: AtomicU64::new(took),
            building: AtomicBool::new(false),
            ignore: RwLock::new(default_ignore()),
            built_sig: AtomicU64::new(sig),
            saving: Mutex::new(()),
            skip: Mutex::new(HashSet::new()),
            saved_at: AtomicU64::new(now_ms()),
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
        let done = self.dirs.read().unwrap().len();
        if !self.building.load(Ordering::Relaxed) {
            return (if done == 0 { IndexState::None } else { IndexState::Ready }, done);
        }
        if done == 0 {
            (IndexState::First, self.partial.read().unwrap().iter().map(|c| c.len()).sum())
        } else {
            (IndexState::Rebuilding, done)
        }
    }

    /// 全部の語を含むフォルダを、`jump` の段・点数で上位 `limit` 件（`exclude` のものは除く）。(段, 点数, OS のパス)。`cancel` が立ったら、空を返す。
    /// 初めて作っている最中は、読めた分から探す
    pub fn search_ranked(&self, q: &super::jump::Query, limit: usize, anchors: &super::jump::Anchors, place: &str, exclude: &HashSet<String>, cancel: &AtomicBool) -> Vec<(u8, f64, String)> {
        use super::jump::{normal, score_found, top};
        if q.words.is_empty() || limit == 0 {
            return Vec::new();
        }
        let complete = self.dirs.read().unwrap().clone();
        let chunks: Vec<Arc<Vec<String>>> = if complete.is_empty() { self.partial.read().unwrap().clone() } else { Vec::new() };
        // 除くものが上位に混ざっても足りるように、多めに取る
        let keep = limit + exclude.len();
        let mut found: Vec<(u8, f64, String)> = Vec::new();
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
                if !q.words.iter().all(|w| contains_ci(path, w)) || (dedupe && !seen.insert(path.as_str())) {
                    continue;
                }
                let (tier, score) = score_found(path, q, anchors, place);
                found.push((tier, score, path.clone()));
                // 溜めすぎないように、ときどき絞る（最終の上位は、途中の上位に必ず入る）
                if found.len() >= keep * 8 + 4096 {
                    found = top(found, keep);
                }
            }
        }
        let mut out = top(found, keep);
        out.retain(|(.., p)| !exclude.contains(&normal(p)));
        out.truncate(limit);
        out
    }

    /// 入れないマウント先を決める
    pub fn set_skip(&self, mounts: HashSet<PathBuf>) {
        *self.skip.lock().unwrap() = mounts;
    }

    /// 現在の除外設定から照合器を返す（`fd` / `rg` / 組み込み検索でも同じ基準を使う）
    pub fn ignore(&self) -> Ignore {
        Ignore::new(&self.ignore.read().unwrap())
    }

    /// 見たフォルダ `dir` の直下のフォルダ（`listed`。シンボリックリンクを除く）で、インデックスを合わせる。
    /// 新しくできたフォルダを足し、無くなったフォルダ（とその下）を消す。`dir` 自身がインデックスに無いとき（入れないもの・根の外）や、作っている最中は何もしない。
    /// フォルダを開くときに呼ぶ（開いたところが、いつも最新になる）
    pub fn observe(&self, dir: &Path, listed: &[PathBuf]) {
        let Some(dir_s) = dir.to_str() else { return };
        if self.building.load(Ordering::Relaxed) {
            return;
        }
        let sep = std::path::MAIN_SEPARATOR;
        let prefix = if dir_s.ends_with(sep) { dir_s.to_string() } else { format!("{dir_s}{sep}") };
        let current = self.dirs.read().unwrap().clone();
        if current.binary_search_by(|p| p.as_str().cmp(dir_s)).is_err() {
            return;
        }
        // 直下のフォルダ（`dir/` で始まるものは、並びの中で連続する）
        let start = current.partition_point(|p| p.as_str() < prefix.as_str());
        let have: Vec<&str> = current[start..]
            .iter()
            .take_while(|p| p.starts_with(&prefix))
            .filter(|p| !p[prefix.len()..].contains(sep))
            .map(String::as_str)
            .collect();
        let ignore = Ignore::new(&self.ignore.read().unwrap());
        let mut want: Vec<String> = {
            let skip = self.skip.lock().unwrap();
            listed
                .iter()
                .filter_map(|p| {
                    let name = p.file_name()?.to_str()?;
                    let s = p.to_str()?;
                    (!name.contains('\n') && !ignore.skips(name, s) && !skip.contains(p)).then(|| s.to_string())
                })
                .collect()
        };
        want.sort_unstable();
        want.dedup();
        if want.iter().map(String::as_str).eq(have.iter().copied()) {
            return;
        }
        let gone: Vec<String> = have.iter().filter(|h| want.binary_search_by(|w| w.as_str().cmp(h)).is_err()).map(|h| (*h).to_string()).collect();
        let added: Vec<String> = want.iter().filter(|w| have.binary_search(&w.as_str()).is_err()).cloned().collect();
        let gone_prefixes: Vec<String> = gone.iter().map(|g| format!("{g}{sep}")).collect();
        let mut next: Vec<String> = current
            .iter()
            .filter(|p| !(gone.binary_search(p).is_ok() || gone_prefixes.iter().any(|g| p.starts_with(g.as_str()))))
            .cloned()
            .collect();
        next.extend(added);
        next.sort_unstable();
        *self.dirs.write().unwrap() = Arc::new(next);
        // 保存は間引く（大きいファイルなので、毎回は書かない）
        if now_ms().saturating_sub(self.saved_at.load(Ordering::Relaxed)) > OBSERVE_SAVE_MS {
            self.save();
        }
    }

    /// 入れないものを決める（作り直しは、別に呼ぶ）
    pub fn configure(&self, list: &[String]) {
        *self.ignore.write().unwrap() = clean_ignore(list);
    }

    pub fn status(&self) -> Status {
        Status { building: self.building.load(Ordering::Relaxed), count: self.dirs.read().unwrap().len(), updated: self.updated.load(Ordering::Relaxed), took_ms: self.took_ms.load(Ordering::Relaxed) }
    }

    /// 作り直すべきか（まだ作っていない・保存が古い）
    pub fn stale(&self, max_age: Duration) -> bool {
        let at = self.updated.load(Ordering::Relaxed);
        at == 0 || now_ms().saturating_sub(at) > max_age.as_millis() as u64 || signature(&self.ignore.read().unwrap()) != self.built_sig.load(Ordering::Relaxed)
    }

    /// 全部の語を含むフォルダ（大文字小文字は区別しない）を、`limit` 件まで。名前に当たるもの・浅いもの・短いものが先。照合の確かめ用（画面の探すときは `search_ranked`）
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
    pub fn rebuild(&self, roots: &[PathBuf], skip_mounts: &HashSet<PathBuf>, throttle: Throttle) -> bool {
        if self.building.swap(true, Ordering::SeqCst) {
            return false;
        }
        loop {
            let list = self.ignore.read().unwrap().clone();
            let sig = signature(&list);
            let started = Instant::now();
            let ignore = Ignore::new(&list);
            let old = self.dirs.read().unwrap().clone();
            // 初めて作るときは、読めた分から探せるようにする（先にホームなどを読む）
            let first = old.is_empty();
            let publish = |batch: &[String]| self.partial.write().unwrap().push(Arc::new(batch.to_vec()));
            if first {
                self.partial.write().unwrap().clear();
                let priority: Vec<PathBuf> = self.priority.lock().unwrap().iter().filter(|p| p.is_dir()).cloned().collect();
                if !priority.is_empty() {
                    scan_with(&priority, skip_mounts, &ignore, throttle, Some(&publish));
                }
            }
            let scanned = scan_with(roots, skip_mounts, &ignore, throttle, if first { Some(&publish) } else { None });
            // 読めた根だけを新しいものに入れ替える。読めなかった根は、前の中身を残す。どの根も読めなかったとき（ディスクが読めないときなど）は、作り直さない
            let (dirs, all_failed) = merge_failed_roots(&old, scanned, roots);
            if all_failed {
                self.partial.write().unwrap().clear();
                break;
            }
            *self.dirs.write().unwrap() = Arc::new(dirs);
            self.partial.write().unwrap().clear();
            self.took_ms.store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
            self.updated.store(now_ms(), Ordering::Relaxed);
            self.built_sig.store(sig, Ordering::Relaxed);
            self.save();
            // 作っている間に、入れないものが変わっていたら、もう一度
            if signature(&self.ignore.read().unwrap()) == sig {
                break;
            }
        }
        self.building.store(false, Ordering::SeqCst);
        true
    }

    /// 保存する（書けなくても、インデックスは使える）
    fn save(&self) {
        let Some(path) = &self.file else { return };
        let _guard = self.saving.lock().unwrap();
        self.saved_at.store(now_ms(), Ordering::Relaxed);
        let dirs = self.dirs.read().unwrap().clone();
        let at = self.updated.load(Ordering::Relaxed);
        let write = || -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("txt.tmp");
            let mut w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
            writeln!(w, "{HEADER} {at} {} {}", self.built_sig.load(Ordering::Relaxed), self.took_ms.load(Ordering::Relaxed))?;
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

/// `list`（並んでいる）のうち、`root` の下（root 自身を除く）
fn under<'a>(list: &'a [String], root: &str) -> &'a [String] {
    let prefix = if root.ends_with(std::path::MAIN_SEPARATOR) || root.ends_with('/') { root.to_string() } else { format!("{root}{}", std::path::MAIN_SEPARATOR) };
    let start = list.partition_point(|p| p.as_str() < prefix.as_str());
    let len = list[start..].iter().take_while(|p| p.starts_with(&prefix)).count();
    let slice = &list[start..start + len];
    // 根自身（`C:\\` や `/`）は、下に数えない
    let skip = slice.iter().take_while(|p| p.len() == prefix.len()).count();
    &slice[skip..]
}

/// 作り直した結果 `new` のうち、中身が一つも読めなかった根は、前のインデックス `old` の中身を残す。
/// 返すのは（合わせた一覧・どの根も読めず、前の中身で埋めただけか）
fn merge_failed_roots(old: &[String], mut new: Vec<String>, roots: &[PathBuf]) -> (Vec<String>, bool) {
    let mut keep: Vec<String> = Vec::new();
    let mut ok = 0usize;
    for root in roots {
        let Some(r) = root.to_str() else { continue };
        if !under(&new, r).is_empty() {
            ok += 1;
        } else {
            // 中身が読めなかった（前も空だった根は、何も残らない）
            keep.extend(under(old, r).iter().cloned());
        }
    }
    if !keep.is_empty() {
        new.extend(keep);
        new.sort_unstable();
        new.dedup();
    }
    // どの根も読めず、前には根より多く入っていた（根だけの結果にはしない）
    let all_failed = ok == 0 && old.len() > roots.len();
    (new, all_failed)
}

fn read_saved(path: &Path) -> Option<(Vec<String>, u64, u64, u64)> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines();
    let head = lines.next()?.strip_prefix(HEADER)?;
    let mut f = head.split_whitespace();
    let at = f.next()?.parse::<u64>().ok()?;
    let sig = f.next()?.parse::<u64>().ok()?;
    // かかった時間は、無い保存も読める
    let took = f.next().and_then(|t| t.parse::<u64>().ok()).unwrap_or(0);
    Some((lines.filter(|l| !l.is_empty()).map(str::to_string).collect(), at, sig, took))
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

/// 読んでいる途中の結果を、探せるようにするまとまりの大きさ
const BATCH: usize = 1024;

/// 根の下のフォルダを、全部集める（根も含める）。複数のスレッドで読む（共有のスタックから取る）。結果はパスの順に並べる
pub fn scan(roots: &[PathBuf], skip_mounts: &HashSet<PathBuf>, ignore: &Ignore, throttle: Throttle) -> Vec<String> {
    scan_with(roots, skip_mounts, ignore, throttle, None)
}

/// 見つけた分をまとまりごとに `on_batch` へ渡しながら、根の下を読む（`scan` と同じ。渡した分は、返す一覧にも入る）
#[allow(clippy::type_complexity)]
pub fn scan_with(roots: &[PathBuf], skip_mounts: &HashSet<PathBuf>, ignore: &Ignore, throttle: Throttle, on_batch: Option<&(dyn Fn(&[String]) + Sync)>) -> Vec<String> {
    let mut first = Vec::new();
    let mut stack: Vec<PathBuf> = Vec::new();
    for root in roots {
        if let Some(s) = root.to_str().filter(|s| !s.contains('\n')) {
            first.push(s.to_string());
        }
        stack.push(root.clone());
    }
    // これから読むフォルダ（スタック）と、読んでいる最中の数。どちらも空になったら終わり
    let shared = Mutex::new(stack);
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
                        let mut found = Vec::new();
                        if let Ok(read) = std::fs::read_dir(&dir) {
                            for entry in read.flatten() {
                                let Ok(ft) = entry.file_type() else { continue };
                                // シンボリックリンク・ジャンクションは、is_dir が偽になる（辿らない）
                                if !ft.is_dir() {
                                    continue;
                                }
                                let name = entry.file_name();
                                let Some(name) = name.to_str() else { continue };
                                if name.contains('\n') {
                                    continue;
                                }
                                let path = entry.path();
                                if ignore.skips(name, &path.to_string_lossy()) || skip_mounts.contains(&path) {
                                    continue;
                                }
                                if let Some(s) = path.to_str() {
                                    out.push(s.to_string());
                                }
                                found.push(path);
                            }
                        }
                        // 見つけたフォルダを積んでから、このフォルダを読み終えたことにする
                        shared.lock().unwrap().extend(found);
                        busy.fetch_sub(1, Ordering::SeqCst);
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
    out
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

/// 起動したらすぐ、保存が古ければ、裏で作り直す（`Throttle::GENTLE`）
pub fn spawn_background(index: Arc<DirIndex>) {
    let roots = default_roots();
    if roots.is_empty() {
        return;
    }
    let _ = std::thread::Builder::new().name("dir-index".into()).spawn(move || {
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
        assert_eq!(idx.status(), Status { building: false, count: 0, updated: 0, took_ms: 0 });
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
    fn 見たフォルダの中身で_増えたものを足し_無くなったものとその下を消す() {
        let (t, idx) = built(&["a/b/c", "a/x", "z"]);
        let a = t.path().join("a");
        let count = |idx: &DirIndex| idx.status().count;
        // 根・a・a/b・a/b/c・a/x・z
        assert_eq!(count(&idx), 6);
        // 取り除く: b（と、その下の c）が無くなり、new ができた
        idx.observe(&a, &[a.join("x"), a.join("new")]);
        assert_eq!(count(&idx), 5);
        let sep = std::path::MAIN_SEPARATOR;
        assert_eq!(idx.search(&q(&[&format!("{sep}a{sep}new")]), 5).len(), 1);
        assert!(idx.search(&q(&[&format!("{sep}a{sep}b")]), 5).is_empty());
        // 同じ中身では何も変わらない（重複もしない）
        idx.observe(&a, &[a.join("x"), a.join("new")]);
        assert_eq!(count(&idx), 5);
        // 隠しフォルダは足さない。インデックスに無いフォルダを見ても何もしない
        idx.observe(&a, &[a.join("x"), a.join("new"), a.join(".hid")]);
        assert_eq!(count(&idx), 5);
        idx.observe(&t.path().join("outside"), &[t.path().join("outside").join("k")]);
        assert_eq!(count(&idx), 5);
    }

    #[test]
    fn 保存は_もう一つの場所からも読める・何も見つからない作り直しでは_捨てない() {
        let t = tempfile::tempdir().unwrap();
        tree(t.path(), &["one/two"]);
        let old = t.path().join("cache").join("dir-index.txt");
        let new = t.path().join("data").join("dir-index.txt");
        let first = DirIndex::load(Some(old.clone()));
        first.rebuild(&[t.path().join("one")], &HashSet::new(), Throttle::NONE);
        let moved = DirIndex::load_from(Some(new.clone()), Some(old));
        assert_eq!(moved.status().count, 2);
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
        // パス: そのフォルダと、その下
        assert!(i.skips("cache", "/srv/cache"));
        assert!(i.skips("deep", "/srv/cache/deep"));
        assert!(!i.skips("cache", "/srv/cache2"));
        assert!(!i.skips("cache", "/home/srv/cache"));
        assert!(i.skips("old", "/data/a/old"));
        assert!(!i.skips("old", "/data/a/b/old"));
        assert!(!i.skips("docs", "/x/docs"));
        // バックスラッシュのパスも使える
        assert!(ign(&["\\srv\\cache"]).skips("cache", "/srv/cache"));
        assert!(!ign(&[]).skips(".git", "/x/.git"));
    }

    #[test]
    fn 既定の入れないものと_整え方() {
        let d = default_ignore();
        assert!(d.contains(&".*".to_string()) && d.contains(&"node_modules".to_string()));
        // Windows と Linux で共通
        assert!(d.contains(&"/proc".to_string()) && d.contains(&"?:\\Windows".to_string()));
        let i = Ignore::new(&d);
        assert!(i.skips("proc", "/proc") && i.skips("Windows", "C:\\Windows") && i.skips("System32", "D:/Windows/System32"));
        // 相手の OS のパスには当たらない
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
        let anchors = Anchors::new(&[], ["local"]);
        idx.search_ranked(&Query::new(&q(words)), limit, &anchors, "local", &ex, &AtomicBool::new(false)).into_iter().map(|(.., p)| p).collect()
    }

    #[test]
    fn 並べて探す_名前の当たり方が先_除くものを除いても上位の件数を満たす() {
        let (t, idx) = built(&["a/my-docs", "docs", "docs-old", "z/docs/inner", "b/docs"]);
        let all = rel(t.path(), &ranked(&idx, &["docs"], 10, &[]));
        // 完全一致（浅いものから）→ 先頭一致 → 名前に部分一致 → パスだけ
        assert_eq!(all.len(), 6, "{all:?}");
        assert_eq!(all[0], "/docs");
        assert!(all[1..3].contains(&"/b/docs".to_string()) && all[1..3].contains(&"/z/docs".to_string()), "{all:?}");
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
    fn 読めた根だけ入れ替える_読めなかった根は前の中身を残す() {
        let roots = [PathBuf::from("/a"), PathBuf::from("/b")];
        let old: Vec<String> = ["/a", "/a/old", "/b", "/b/old", "/b/old/deep"].iter().map(|s| s.to_string()).collect();
        // /a は読めて（新しい中身）、/b は根だけ（読めなかった）
        let new: Vec<String> = ["/a", "/a/new", "/b"].iter().map(|s| s.to_string()).collect();
        let (got, all_failed) = merge_failed_roots(&old, new, &roots);
        assert_eq!(got, vec!["/a", "/a/new", "/b", "/b/old", "/b/old/deep"]);
        assert!(!all_failed);
        // どれも読めなかった
        let (_, all_failed) = merge_failed_roots(&old, vec!["/a".into(), "/b".into()], &roots);
        assert!(all_failed);
        // 前も空だった根は、空のまま
        let (got, all_failed) = merge_failed_roots(&["/a".to_string(), "/a/x".to_string(), "/b".to_string()], vec!["/a".into(), "/a/y".into(), "/b".into()], &roots);
        assert_eq!(got, vec!["/a", "/a/y", "/b"]);
        assert!(!all_failed);
        // 根自身を区切りとするとき（/）も、下に数えない
        assert_eq!(under(&["/".to_string(), "/a".to_string()], "/"), &["/a".to_string()]);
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
        let mut full = scan_with(&[t.path().to_path_buf()], &HashSet::new(), &Ignore::new(&default_ignore()), Throttle::NONE, Some(&push));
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
