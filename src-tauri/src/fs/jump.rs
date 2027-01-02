//! 「ジャンプ」の照合と順位付け（画面は、ここが返した順に並べるだけ。点数の式は、ここにしか無い）。
//!
//! 照合: 大文字小文字を区別しない部分一致。空白で区切った語の全部が、名前かパスに連続して含まれるものが候補（飛び飛びの文字や略称では、まだ探さない）。
//!
//! 点数（大きいほど先。段は無い）= 照合点 + round(4 × (log2(1 + 頻度の点数) + 加点)) − 名前の長さ × 0.001。
//!   照合点: 語ごとに fzf と同じ計算式（`fzf.rs`）で付けた点の合計。名前に全部の語が当たればその点に 16 を足し、名前に当たらなければパス全体での点。高い方を使う。
//!     同じ点なら、名前が短い方が先（fzf の長さの比べ方と同じ）。名前 = 項目の名前とブックマークの表示名のうち、短いもの。
//!   頻度の点数は、開いた回数に最後に開いてからの重みを掛けたもの（画面の visitScore）。1 点が頻度 2 倍に当たる。
//!   加点 = 基準点ごとの「強さ × 0.5 ^ (距離 / 半減距離)」の最大。基準点は、いま見ているフォルダ・その git リポジトリの根・ブックマーク・ホーム・ドライブ（置き場所）の直下。
//!   距離 = フォルダから基準点まで、たどる階層の数（上がる段数 + 下がる段数）。基準点は、同じ置き場所のものだけ使う。
//!   語が空のときは、照合点が無い。開いたことがあるものを、開いてないものより先にする。
//!   重みは、使いながら調整する前提のヒューリスティック（下の定数）。

use super::dirindex::{contains_ci, join, DirIndex, Ignore, IndexState};
use super::fzf;
use super::name;
use super::ntfs_service::{path_drive_bit, Answer, Reply, ServiceHit};
use super::wsl_index::WslIndex;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

/// 距離がこれだけ増えるごとに、加点が半分になる
pub const HALF_DISTANCE: f64 = 3.0;

/// 名前に当たったときに足す点（fzf の 1 文字分。名前に当たるものを、パスだけに当たるものより先にする）
pub const NAME_BONUS: f64 = 16.0;

/// 頻度・近さの点を、照合点（1 文字 16 点）にそろえる倍率
pub const EXTRA_SCALE: f64 = 4.0;

/// 語が空のとき、開いたことがあるものを先にする点
const OPENED_FIRST: f64 = 1000.0;

fn strength(kind: &str) -> f64 {
    match kind {
        "here" | "git" => 8.0,
        "bookmark" => 5.0,
        "home" => 3.0,
        "root" => 1.0,
        _ => 0.0,
    }
}

/// 基準点（`dir` は置き場所の中の、`/` 区切りのフォルダ。根は空）
#[derive(Debug, Clone, Deserialize)]
pub struct Anchor {
    pub place: String,
    pub dir: String,
    /// `here` / `git` / `bookmark` / `home` / `root`
    pub kind: String,
}

/// 並べる候補（履歴・ブックマーク・ドライブ。語で絞り込んだあとのもの）
#[derive(Debug, Clone, Deserialize)]
pub struct Item {
    pub key: String,
    pub place: String,
    pub dir: String,
    /// 名前（フォルダの名前・ブックマークの表示名など）
    pub names: Vec<String>,
    /// 開いたことがあれば、頻度の点数。無ければ null
    pub freq: Option<f64>,
}

/// 結果の 1 件。`key` は渡された候補のもの、`path` はインデックスで見つけた OS の絶対パス（どちらかだけ入る）
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Hit {
    pub key: String,
    pub path: String,
    pub file: bool,
    pub score: f64,
}

pub fn order(a: f64, b: f64) -> Ordering {
    b.total_cmp(&a)
}

/// 検索の語（小文字にそろえたもの）
pub struct Query {
    pub words: Vec<String>,
    pats: Vec<Vec<char>>,
}

impl Query {
    pub fn new(words: &[String]) -> Self {
        let words: Vec<String> = words.iter().map(|w| w.trim().to_lowercase()).filter(|w| !w.is_empty()).collect();
        let pats = words.iter().map(|w| fzf::pattern(w)).collect();
        Self { words, pats }
    }

    /// 全部の語が当たる文字列での、照合点の合計
    fn score(&self, text: &fzf::Text) -> Option<i32> {
        let mut sum = 0;
        for p in &self.pats {
            sum += fzf::score(text, p)?;
        }
        Some(sum)
    }
}

/// 画面から来るパスの区切りは `/`。Windows の OS パスでも同じ語で探せるようにする。
pub fn matches_path(path: &str, q: &Query) -> bool {
    let all = |path: &str| {
        if cfg!(windows) && q.words.iter().any(|w| w.contains('/')) {
            let path = path.replace('\\', "/");
            q.words.iter().all(|w| contains_ci(&path, w))
        } else {
            q.words.iter().all(|w| contains_ci(path, w))
        }
    };
    all(path) || name::readings(path).iter().any(|read| all(read))
}

/// 1 つのフォルダの中のファイルの照合。フォルダのパスにある語は先に済ませ、ファイルごとには名前だけを見る。
/// 区切りをまたぐ語（`/` か `\` を含む）・UTF-8 でない名前は、つないだパスで `matches_path` を使う
pub struct Folder<'a> {
    path: &'a str,
    /// フォルダのパスに無く、名前に要る語。名前だけでは決まらないときは None
    rest: Option<Vec<&'a str>>,
}

impl<'a> Folder<'a> {
    pub fn new(path: &'a str, q: &'a Query) -> Self {
        let whole = name::is_escaped(path) || q.words.iter().any(|w| w.contains(['/', '\\']));
        let rest = (!whole).then(|| q.words.iter().filter(|w| !contains_ci(path, w)).map(String::as_str).collect());
        Self { path, rest }
    }

    /// 直下の `file` が全部の語に当たれば、そのパス
    pub fn matched(&self, file: &str, q: &Query) -> Option<String> {
        match &self.rest {
            Some(rest) if !name::is_escaped(file) => rest.iter().all(|w| contains_ci(file, w)).then(|| join(self.path, file)),
            _ => Some(join(self.path, file)).filter(|path| matches_path(path, q)),
        }
    }
}

/// 照合点（語は、空でないこと）: 名前に全部の語が当たればその点に `NAME_BONUS`、パス全体に当たればその点。高い方（どちらにも当たらなければ 0）
fn match_points(q: &Query, names: &[&str], path: &str) -> f64 {
    let score = |text: &str| q.score(&fzf::Text::new(text)).map(f64::from);
    let best_of = |text: &str| name::readings(text).iter().filter_map(|read| score(read)).fold(score(text), |best, s| Some(best.map_or(s, |b: f64| b.max(s))));
    let mut best = best_of(path);
    for n in names {
        if let Some(s) = best_of(n) {
            let s = s + NAME_BONUS;
            best = Some(best.map_or(s, |b| b.max(s)));
        }
    }
    best.unwrap_or(0.0)
}

/// 照合点に、頻度と近さ（倍率をかけて整数にそろえる）を足し、名前の長さで同点を分ける（長さは 1000 文字まで）
fn finish(matched: f64, extra: f64, name_len: usize) -> f64 {
    matched + (EXTRA_SCALE * extra).round() - name_len.min(999) as f64 * 0.001
}

/// パスを段（フォルダの名前）に分ける。`/` も `\` も区切り。先頭・末尾の区切りと、空の段は無視
pub fn segments(path: &str) -> impl Iterator<Item = &str> {
    path.split(['/', '\\']).filter(|s| !s.is_empty())
}

fn same_segment(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// 比べるための、パスの正規形（段を `/` でつなぐ。Windows は小文字）。別の置き場所・大文字小文字を区別するファイルシステムの別の項目は、混ぜない
pub fn normal(path: &str) -> String {
    let joined = segments(path).collect::<Vec<_>>().join("/");
    if cfg!(windows) {
        joined.to_lowercase()
    } else {
        joined
    }
}

/// 基準点（置き場所ごと）
pub struct Anchors {
    by_place: HashMap<String, Vec<(Vec<String>, f64)>>,
}

impl Anchors {
    /// `places` の置き場所の根は、基準点として自動で足す
    pub fn new(anchors: &[Anchor], places: impl IntoIterator<Item = impl AsRef<str>>) -> Self {
        let mut by_place: HashMap<String, Vec<(Vec<String>, f64)>> = HashMap::new();
        for a in anchors {
            let s = strength(&a.kind);
            if s > 0.0 {
                by_place.entry(a.place.clone()).or_default().push((segments(&a.dir).map(str::to_string).collect(), s));
            }
        }
        for p in places {
            by_place.entry(p.as_ref().to_string()).or_default().push((Vec::new(), strength("root")));
        }
        Self { by_place }
    }

    /// その置き場所の、フォルダ `path` への加点（基準点が無ければ 0）
    pub fn bonus(&self, place: &str, path: &str) -> f64 {
        let Some(list) = self.by_place.get(place) else { return 0.0 };
        let depth = segments(path).count();
        let mut best = 0.0f64;
        for (segs, s) in list {
            let common = segments(path).zip(segs.iter()).take_while(|(a, b)| same_segment(a, b)).count();
            let d = (depth - common + segs.len() - common) as f64;
            best = best.max(s * 0.5f64.powf(d / HALF_DISTANCE));
        }
        best
    }
}

/// 頻度の点数 → 点（頻度が 2 倍で 1 点。開いたことが無ければ 0）
pub fn freq_points(freq: Option<f64>) -> f64 {
    freq.map_or(0.0, |f| (1.0 + f.max(0.0)).log2())
}

/// 渡された候補（絞り込み済み）に点数を付けて並べる
pub fn rank_items(items: &[Item], q: &Query, anchors: &Anchors) -> Vec<Hit> {
    let mut hits: Vec<Hit> = items
        .iter()
        .map(|it| {
            let extra = freq_points(it.freq) + anchors.bonus(&it.place, &it.dir);
            let score = if q.words.is_empty() {
                finish(if it.freq.is_some() { OPENED_FIRST } else { 0.0 }, extra, 0)
            } else {
                let names: Vec<&str> = it.names.iter().map(String::as_str).collect();
                let len = names.iter().map(|n| n.chars().count()).min().unwrap_or_else(|| segments(&it.dir).last().map_or(0, |s| s.chars().count()));
                finish(match_points(q, &names, &it.dir), extra, len)
            };
            Hit { key: it.key.clone(), path: String::new(), file: false, score }
        })
        .collect();
    // 同じなら、渡された順（安定な並べ替え）
    hits.sort_by(|a, b| order(a.score, b.score));
    hits
}

/// 見つけたフォルダ・ファイル（開いたことが無いもの。名前は末尾の段）の点数
pub fn score_found(path: &str, q: &Query, anchors: &Anchors, place: &str) -> f64 {
    let leaf = segments(path).last().unwrap_or("");
    finish(match_points(q, &[leaf], path), anchors.bonus(place, path), leaf.chars().count())
}

/// ネットワークの場所 1 つ分のインデックス（`netindex`）。`label` は場所の名前
pub struct NetworkPlace<'a> {
    pub id: &'a str,
    pub label: &'a str,
    pub dirs: &'a BTreeSet<String>,
    pub files: &'a BTreeSet<String>,
    /// この場所の中にある他の場所（そこまでのパスと、その場所の番号）。同じ項目は、中の場所のものとして出す
    pub nested: Vec<(String, usize)>,
}

/// ネットワークの場所で見つけた 1 件。`path` は場所の中のパス
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NetworkHit {
    pub place: String,
    pub path: String,
    pub file: bool,
    pub score: f64,
}

/// ネットワークの場所から探して、上位 `limit` 件と、さらにあるかを返す。語は「場所の名前: パス」で照合する。
/// `exclude`（場所とフォルダ）は、すでに候補にあるフォルダ。`cancel` が立ったら、途中でやめる
#[allow(clippy::too_many_arguments)]
pub fn search_network(words: &[String], anchors: &[Anchor], places: &[NetworkPlace], dirs_only: bool, exclude: &[(String, String)], limit: usize, cancel: &AtomicBool) -> (Vec<NetworkHit>, bool) {
    let q = Query::new(words);
    if q.words.is_empty() {
        return (Vec::new(), false);
    }
    let anchors = Anchors::new(anchors, places.iter().map(|p| p.id));
    let exclude: HashSet<(&str, &str)> = exclude.iter().map(|(place, dir)| (place.as_str(), dir.as_str())).collect();
    let mut found: Vec<(f64, (usize, &String, bool))> = Vec::new();
    let mut text = String::new();
    for (at, place) in places.iter().enumerate() {
        let files = (!dirs_only).then_some(place.files).into_iter().flatten().map(|path| (path, true));
        let dirs = place.dirs.iter().filter(|dir| !exclude.contains(&(place.id, dir.as_str()))).map(|path| (path, false));
        for (count, (path, file)) in dirs.chain(files).enumerate() {
            if count % 1024 == 0 && cancel.load(AtomicOrdering::Relaxed) {
                return (Vec::new(), false);
            }
            text.clear();
            text.push_str(place.label);
            text.push_str(": ");
            text.push_str(path);
            if !matches_path(&text, &q) {
                continue;
            }
            // 中の場所で語が合わなければ、こちらで出す
            let shown_inside = place.nested.iter().any(|(prefix, at)| {
                path.strip_prefix(prefix.as_str()).is_some_and(|rest| {
                    let inner = &places[*at];
                    let set = if file { inner.files } else { inner.dirs };
                    set.contains(rest) && matches_path(&format!("{}: {rest}", inner.label), &q)
                })
            });
            if shown_inside {
                continue;
            }
            let leaf = segments(path).last().unwrap_or("");
            let score = finish(match_points(&q, &[leaf], path), anchors.bonus(place.id, path), leaf.chars().count());
            found.push((score, (at, path, file)));
        }
    }
    let more = found.len() > limit;
    let hits = top(found, limit).into_iter().map(|(score, (at, path, file))| NetworkHit { place: places[at].id.to_string(), path: path.clone(), file, score }).collect();
    (hits, more)
}

/// 上位 `limit` 件だけを取り出して、並べる（全部は並べない）
pub fn top<T>(mut found: Vec<(f64, T)>, limit: usize) -> Vec<(f64, T)> {
    let cmp = |a: &(f64, T), b: &(f64, T)| order(a.0, b.0);
    if found.len() > limit && limit > 0 {
        found.select_nth_unstable_by(limit - 1, cmp);
        found.truncate(limit);
    }
    found.sort_by(cmp);
    found.truncate(limit);
    found
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub words: Vec<String>,
    pub items: Vec<Item>,
    pub anchors: Vec<Anchor>,
    /// このデバイスの置き場所の id
    pub local: String,
    /// インデックスからも探すか
    pub index: bool,
    #[serde(default)]
    pub dirs_only: bool,
    /// すでに候補にあるこのデバイスのフォルダ（画面のパス。いま見ているフォルダも）。インデックス・走査の結果からは除く
    pub exclude: Vec<String>,
    pub limit: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct IndexNote {
    pub state: IndexState,
    pub count: usize,
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub hits: Vec<Hit>,
    /// `limit` を超える候補がある
    pub more: bool,
    pub index: IndexNote,
}

/// NTFS 索引サービス（Windows。任意）に尋ねる。使えなければ `None`。
/// 動いているのに答えきれなかったドライブは、アプリの中のインデックスに入れさせる
fn ask_service(index: &DirIndex, req: &Request, q: &Query, cancel: &AtomicBool) -> Option<Answer> {
    let hints: Vec<String> = req.anchors.iter().filter(|a| a.place == req.local && a.kind != "home" && strength(&a.kind) > 0.0).map(|a| segments(&a.dir).collect::<Vec<_>>().join("\\")).collect();
    let query = super::ntfs_service::Query { words: &q.words, dirs_only: req.dirs_only, ignores: &index.ignore_patterns(), hints: &hints };
    match super::ntfs_service::search(&query, cancel) {
        Reply::Found(answer) => {
            index.service_answered(answer.drives.ready & !answer.complete);
            Some(answer)
        }
        Reply::Failed => {
            index.service_failed();
            None
        }
        Reply::Absent => {
            index.service_absent();
            None
        }
        Reply::Cancelled => None,
    }
}

/// サービスの応答のうち、出してよいもの。条件はサービスも見ているが、送りきれなかった語や除外もあるので、もう一度見る
fn service_hits(answer: Answer, dirs_only: bool, q: &Query, ignore: &Ignore, exclude: &HashSet<String>) -> Vec<ServiceHit> {
    let ready = answer.drives.ready;
    let allowed = |hit: &ServiceHit| {
        let root = path_drive_bit(&hit.path).filter(|bit| ready & bit != 0).and_then(|_| hit.path.get(..3));
        root.is_some_and(|root| !ignore.skips_under(Path::new(root), Path::new(&hit.path))) && !(dirs_only && hit.file) && matches_path(&hit.path, q) && (hit.file || !exclude.contains(&normal(&hit.path)))
    };
    answer.hits.into_iter().filter(allowed).collect()
}

/// The state of the index with the service's answer. While a drive can be searched by neither, it is being made: of
/// all drives (`First`), or of some while the others are searched (`Partial`)
fn state_with_service(state: IndexState, roots: &[PathBuf], answer: &Answer, indexed: impl Fn(&Path) -> bool) -> IndexState {
    let complete = |root: &PathBuf| root.to_str().and_then(path_drive_bit).is_some_and(|bit| answer.complete & bit != 0);
    let mut rest = roots.iter().filter(|r| !complete(r)).peekable();
    if rest.peek().is_none() {
        IndexState::Ready
    } else if rest.all(|r| indexed(r)) {
        state
    } else if roots.iter().any(|r| complete(r) || indexed(r)) {
        IndexState::Partial
    } else {
        IndexState::First
    }
}

/// 候補とインデックスをまとめて探して、並べる（上位 `limit` 件）。`cancel` が立ったら、途中でやめる
pub fn search(index: &DirIndex, req: &Request, cancel: &AtomicBool) -> Response {
    search_with(index, None, req, cancel)
}

/// `search`, also in what is indexed of the WSL distributions
pub fn search_with(index: &DirIndex, wsl: Option<&WslIndex>, req: &Request, cancel: &AtomicBool) -> Response {
    let q = Query::new(&req.words);
    let anchors = Anchors::new(&req.anchors, req.items.iter().map(|i| i.place.as_str()).chain(std::iter::once(req.local.as_str())));
    let mut hits = rank_items(&req.items, &q, &anchors);
    let mut note = index.note();
    if wsl.is_some_and(WslIndex::first_listing) && matches!(note.0, IndexState::Ready | IndexState::Rebuilding) {
        note.0 = IndexState::Partial;
    }
    // 続きがあるかが分かるように、インデックスは 1 つ多く探す
    let probe = req.limit.saturating_add(1);
    if req.index && !q.words.is_empty() {
        let mut exclude: HashSet<String> = req.exclude.iter().map(|d| normal(d)).collect();
        let service = ask_service(index, req, &q, cancel);
        // Left to the service, or of a drive which is not there now
        let skipped = service.as_ref().map_or(0, |s| s.complete) | super::dirindex::absent_drives();
        if let Some(service) = service {
            note.0 = state_with_service(note.0, &super::dirindex::default_roots(), &service, |root| index.has_root(root));
            let found = service_hits(service, req.dirs_only, &q, &index.ignore(), &exclude);
            // 一部しか返らなかったドライブは、下のインデックスからも探す。同じものは 1 つにする
            for hit in found {
                exclude.insert(normal(&hit.path));
                let score = score_found(&hit.path, &q, &anchors, &req.local);
                hits.push(Hit { key: String::new(), path: hit.path, file: hit.file, score });
            }
        }
        let mut add = |from: &DirIndex, q: &Query, skipped: u32| {
            let found = from.search_ranked_excluding_drives(q, probe, &anchors, &req.local, &exclude, skipped, cancel);
            hits.extend(found.into_iter().map(|(score, path)| Hit { key: String::new(), path, file: false, score }));
            if !req.dirs_only {
                let files = from.search_files_excluding_drives(q, probe, &anchors, &req.local, skipped, cancel);
                hits.extend(files.into_iter().filter(|(_, path)| !exclude.contains(&normal(path))).map(|(score, path)| Hit { key: String::new(), path, file: true, score }));
            }
        };
        add(index, &q, skipped);
        if let Some(wsl) = wsl {
            // the screen shows `\\wsl.localhost`, the index has the form of the drive list
            let words: Vec<String> = req.words.iter().map(|w| w.to_lowercase().replace("wsl.localhost", "wsl$")).collect();
            add(&wsl.index, &Query::new(&words), 0);
        }
        hits.sort_by(|a, b| order(a.score, b.score));
    }
    let more = hits.len() > req.limit;
    hits.truncate(req.limit);
    Response { hits, more, index: IndexNote { state: note.0, count: note.1 } }
}

#[cfg(test)]
mod tests {
    use super::super::ntfs_service::Drives;
    use super::*;

    fn item(dir: &str, freq: Option<f64>) -> Item {
        item_in("local", dir, freq, &[dir.rsplit('/').next().unwrap_or("")])
    }
    fn item_in(place: &str, dir: &str, freq: Option<f64>, names: &[&str]) -> Item {
        Item { key: dir.to_string(), place: place.to_string(), dir: dir.to_string(), names: names.iter().map(|s| s.to_string()).collect(), freq }
    }
    fn at(dir: &str, kind: &str) -> Anchor {
        Anchor { place: "local".into(), dir: dir.into(), kind: kind.into() }
    }
    fn words(w: &[&str]) -> Query {
        Query::new(&w.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }
    fn order_of(items: &[Item], w: &[&str], anchors: &[Anchor]) -> Vec<String> {
        let a = Anchors::new(anchors, items.iter().map(|i| i.place.as_str()));
        rank_items(items, &words(w), &a).into_iter().map(|h| h.key).collect()
    }
    fn dist(a: &str, b: &str) -> f64 {
        // 加点から距離を戻す: 強さ 1 の基準点 a から b まで
        let anchors = Anchors { by_place: HashMap::from([("p".to_string(), vec![(segments(a).map(str::to_string).collect(), 1.0)])]) };
        (anchors.bonus("p", b).log2() * -HALF_DISTANCE).round()
    }

    #[test]
    fn 距離は_上がる段数と下がる段数() {
        assert_eq!(dist("a/b", "a/b"), 0.0);
        assert_eq!(dist("a/b", "a/b/c/d"), 2.0);
        assert_eq!(dist("a/b/c/d", "a/b"), 2.0);
        assert_eq!(dist("a/b/c", "a/b/x"), 2.0);
        assert_eq!(dist("a/b", "x/y"), 4.0);
        assert_eq!(dist("", "a/b"), 2.0);
        assert_eq!(dist("/a/b/", "a\\b\\c"), 1.0);
    }

    #[test]
    fn 加点は_半減距離ごとに半分() {
        let a = Anchors::new(&[at("x", "here")], Vec::<&str>::new());
        assert_eq!(a.bonus("local", "x"), 8.0);
        assert!((a.bonus("local", "x/1/2/3") - 4.0).abs() < 1e-9);
        assert!((a.bonus("local", "x/1/2/3/4/5/6") - 2.0).abs() < 1e-9);
        // 別の置き場所の基準点は使わない
        assert_eq!(a.bonus("nas", "x"), 0.0);
    }

    #[test]
    fn 頻度の点数は_2倍で1点_開いたことが無ければ0() {
        assert_eq!(freq_points(None), 0.0);
        assert_eq!(freq_points(Some(0.0)), 0.0);
        assert!((freq_points(Some(3.0)) - 2.0).abs() < 1e-9);
        assert!((freq_points(Some(7.0)) - 3.0).abs() < 1e-9);
    }

    #[test]
    fn 語が空なら_開いたことがあるものが先() {
        let list = [item("a/none", None), item("a/once", Some(1.0)), item("a/often", Some(50.0))];
        assert_eq!(order_of(&list, &[], &[at("a/none", "here")]), vec!["a/often", "a/once", "a/none"]);
    }

    #[test]
    fn 同じ名前の当たりなら_短い名前が先() {
        let list = [item("x/mu-old-backup", None), item("x/music", None), item("x/mu", None)];
        assert_eq!(order_of(&list, &["mu"], &[]), vec!["x/mu", "x/music", "x/mu-old-backup"]);
    }

    #[test]
    fn 語頭の当たりは_中ほどの当たりより先() {
        let list = [item("x/humus", None), item("x/music", None)];
        assert_eq!(order_of(&list, &["mu"], &[]), vec!["x/music", "x/humus"]);
    }

    #[test]
    fn 名前に当たるものは_パスだけに当たるものより先_ブックマークの表示名も名前() {
        let list = [item("mu/other", None), item("x/mu", None)];
        assert_eq!(order_of(&list, &["mu"], &[]), vec!["x/mu", "mu/other"]);
        let list = [item("wo/misc", None), item_in("local", "x/misc2", None, &["Work", "misc2"])];
        assert_eq!(order_of(&list, &["wo"], &[]), vec!["x/misc2", "wo/misc"]);
    }

    #[test]
    fn 語は全部当たるものを合計_大文字小文字と日本語も区別しない() {
        let list = [item("x/Photo Albums", None), item("x/Photo/Albums/y", None)];
        assert_eq!(order_of(&list, &["photo", "alb"], &[]), vec!["x/Photo Albums", "x/Photo/Albums/y"]);
        let list = [item("ドキュ/other", None), item("x/ドキュメント", None)];
        assert_eq!(order_of(&list, &["ドキュ"], &[]), vec!["x/ドキュメント", "ドキュ/other"]);
    }

    #[test]
    fn 同じ当たり方なら_開いたことのあるものが先_回数は点数で効く() {
        let list = [item("x/mu-new", None), item("x/mu-old", Some(1.0)), item("x/mu-often", Some(100.0))];
        assert_eq!(order_of(&list, &["mu"], &[]), vec!["x/mu-often", "x/mu-old", "x/mu-new"]);
    }

    #[test]
    fn 点数の高い順_同点は渡された順() {
        let list = [item("a/x", Some(1.0)), item("a/y", Some(100.0)), item("a/z", Some(1.0))];
        assert_eq!(order_of(&list, &[], &[]), vec!["a/y", "a/x", "a/z"]);
    }

    #[test]
    fn 開いたことが無いフォルダ同士は_基準点からの距離で決まる() {
        let anchors = [at("work/app/src", "here")];
        let list = [item("opt/tools/app", None), item("work/app/app", None), item("work/other/app", None)];
        assert_eq!(order_of(&list, &["app"], &anchors), vec!["work/app/app", "work/other/app", "opt/tools/app"]);
    }

    #[test]
    fn 基準点は_いちばん効くものが使われる() {
        // a: 強さ 8 の基準点から距離 6（2）、b: 強さ 3 の基準点から距離 1（約 2.4）→ b が先
        let anchors = [at("far/here", "here"), at("home", "home")];
        let list = [item("far/here/1/2/3/4/5/6/a", None), item("home/b", None)];
        assert_eq!(order_of(&list, &[], &anchors).iter().map(|d| d.rsplit('/').next().unwrap().to_string()).collect::<Vec<_>>(), vec!["b", "a"]);
    }

    #[test]
    fn 頻度が数倍なら_近さが勝つ_十数倍以上違えば_頻度が勝つ() {
        let anchors = [at("home/me/work/app/src", "here"), at("home/me", "home")];
        let near = |f: f64| item("home/me/work/app/test", Some(f));
        let frequent = |f: f64| item("home/me/music/rock", Some(f));
        assert_eq!(order_of(&[frequent(30.0), near(8.0)], &[], &anchors)[0], "home/me/work/app/test");
        assert_eq!(order_of(&[frequent(100.0), near(8.0)], &[], &anchors)[0], "home/me/music/rock");
        assert_eq!(order_of(&[near(8.0), frequent(400.0)], &[], &anchors)[0], "home/me/music/rock");
    }

    #[test]
    fn 基準点が無い置き場所は_根からの距離で_浅いほど先() {
        let anchors = [at("x/y", "here")];
        let list = [item_in("nas", "x/y/deep", None, &["deep"]), item_in("nas", "top", None, &["top"]), item_in("nas", "a/b/c/d", None, &["d"])];
        assert_eq!(order_of(&list, &[], &anchors), vec!["top", "x/y/deep", "a/b/c/d"]);
    }

    #[test]
    fn 上位だけを取り出しても_全部を並べたときの上位と同じ() {
        let found: Vec<(f64, usize)> = (0..200).map(|i| (f64::from((i * 37 % 101) as u32), i)).collect();
        let mut all = found.clone();
        all.sort_by(|a, b| order(a.0, b.0));
        let got = top(found, 10);
        assert_eq!(got.iter().map(|x| x.0).collect::<Vec<_>>(), all.iter().take(10).map(|x| x.0).collect::<Vec<_>>());
    }

    fn built_index(paths: &[&str]) -> (tempfile::TempDir, DirIndex) {
        let t = tempfile::tempdir().unwrap();
        for p in paths {
            std::fs::create_dir_all(t.path().join(p)).unwrap();
        }
        let idx = DirIndex::load(None);
        assert!(idx.rebuild(&[t.path().to_path_buf()], &HashSet::new(), super::super::dirindex::Throttle::NONE));
        (t, idx)
    }

    fn request(words: &[&str], items: Vec<Item>, index: bool, limit: usize) -> Request {
        Request { words: words.iter().map(|s| s.to_string()).collect(), items, anchors: Vec::new(), local: "local".into(), index, dirs_only: false, exclude: Vec::new(), limit }
    }

    #[test]
    fn 候補とインデックスをまとめて並べる_名前に当たらないものは出ない() {
        let (t, idx) = built_index(&["work/music", "work/documents-x"]);
        let items = vec![item("old/my-music", Some(30.0))];
        let res = search(&idx, &request(&["mus"], items, true, 10), &AtomicBool::new(false));
        assert_eq!(res.index.state, IndexState::Ready);
        // 候補と索引の両方から出て、索引の側に同じものは重ならない
        assert_eq!(res.hits.len(), 2);
        let kept = res.hits.iter().find(|h| h.key == "old/my-music").unwrap();
        let found = res.hits.iter().find(|h| !h.path.is_empty()).unwrap();
        assert!(kept.path.is_empty() && found.key.is_empty());
        assert_eq!(Path::new(&found.path), t.path().join("work/music").as_path());
    }

    #[test]
    fn 索引を使わないとき・語が空のときは_候補だけ() {
        let (_t, idx) = built_index(&["work/music"]);
        let items = vec![item("a/music", None), item("b/video", Some(2.0))];
        let res = search(&idx, &request(&["music"], items.clone(), false, 10), &AtomicBool::new(false));
        assert_eq!(res.hits.len(), 2);
        assert!(res.hits.iter().all(|h| h.path.is_empty()));
        let res = search(&idx, &request(&[], items, true, 1), &AtomicBool::new(false));
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].key, "b/video");
    }

    #[test]
    fn 上位を落とさない_多くの一致の中から_名前によく当たるものを選ぶ() {
        let mut dirs: Vec<String> = (0..50).map(|i| format!("proj/d{i}")).collect();
        dirs.push("zzz/proj-main".to_string());
        let refs: Vec<&str> = dirs.iter().map(String::as_str).collect();
        let (t, idx) = built_index(&refs);
        let res = search(&idx, &request(&["proj"], Vec::new(), true, 3), &AtomicBool::new(false));
        assert_eq!(res.hits.len(), 3);
        assert!(res.hits.iter().any(|h| Path::new(&h.path).ends_with("zzz/proj-main")), "{:?} in {}", res.hits, t.path().display());
    }

    #[test]
    fn ファイルとフォルダを同じ順位付けで探し_フォルダ限定ではファイルを返さない() {
        use super::super::dirindex::Throttle;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("data");
        std::fs::create_dir_all(root.join("Notes-old")).unwrap();
        std::fs::write(root.join("Notes.txt"), "text").unwrap();
        std::fs::write(root.join(".Notes.txt"), "hidden").unwrap();
        let path = tmp.path().join("index.txt");
        assert!(DirIndex::load(Some(path.clone())).rebuild(&[root], &HashSet::new(), Throttle::NONE));
        let idx = DirIndex::load(Some(path));
        let mut req = request(&["data/notes"], Vec::new(), true, 10);
        let got = search(&idx, &req, &AtomicBool::new(false));
        assert_eq!(got.hits.len(), 2);
        assert!(got.hits.iter().any(|h| h.file && Path::new(&h.path).ends_with("Notes.txt")));
        req.dirs_only = true;
        let got = search(&idx, &req, &AtomicBool::new(false));
        assert_eq!(got.hits.len(), 1);
        assert!(!got.hits[0].file && Path::new(&got.hits[0].path).ends_with("Notes-old"));
    }

    #[test]
    fn サービスの応答は_条件に合うものだけ使う() {
        let hit = |path: &str, file| ServiceHit { path: path.into(), file };
        let answer = Answer { drives: Drives { ready: 1 << 2, ..Default::default() }, complete: 1 << 2, hits: vec![hit(r"C:\docs\report", false), hit(r"C:\docs\report.txt", true), hit(r"C:\docs\other.txt", true), hit(r"C:\seen\report", false), hit(r"D:\report", false)] };
        let exclude = HashSet::from([normal(r"C:\seen\report")]);
        let paths = |dirs_only| service_hits(answer.clone(), dirs_only, &words(&["report"]), &Ignore::default(), &exclude).into_iter().map(|h| h.path).collect::<Vec<_>>();
        assert_eq!(paths(false), [r"C:\docs\report", r"C:\docs\report.txt"]);
        assert_eq!(paths(true), [r"C:\docs\report"]);
    }

    #[test]
    fn a_drive_which_cannot_be_searched_yet_is_reported() {
        let roots = [r"C:\", r"D:\"].map(PathBuf::from);
        let answer = |complete| Answer { complete, ..Default::default() };
        let state = |complete, indexed: bool| state_with_service(IndexState::Rebuilding, &roots, &answer(complete), |_| indexed);
        assert_eq!(state(0b1100, false), IndexState::Ready);
        assert_eq!(state(0b0100, false), IndexState::Partial);
        assert_eq!(state(0b0100, true), IndexState::Rebuilding);
        assert_eq!(state(0, false), IndexState::First);
        let only_d = |root: &Path| root == Path::new(r"D:\");
        assert_eq!(state_with_service(IndexState::Rebuilding, &roots, &answer(0), only_d), IndexState::Partial);
    }

    #[test]
    fn 正規形は_区切りと先頭末尾の区切りをそろえる() {
        assert_eq!(normal("/a/b/"), "a/b");
        assert_eq!(normal("a\\b"), "a/b");
        assert_eq!(normal("A/b") == normal("a/b"), cfg!(windows));
    }
}
