//! 「フォルダへジャンプ」の照合と順位付け（画面は、ここが返した順に並べるだけ。点数の式は、ここにしか無い）。
//!
//! 照合: 大文字小文字を区別しない部分一致。空白で区切った語の全部が、名前かパスに連続して含まれるものが候補（飛び飛びの文字や略称では探さない）。
//!
//! 段（小さいほど先）: 名前の当たり方（完全一致 → 先頭一致 → 名前に部分一致 → パスだけ）を先に見て、同じ当たり方の中では、開いたことがあるものが先。
//!   開いたことが無くても、名前によく当たるものが、開いたことのある弱い当たり（名前の部分一致・パスだけ）に埋もれない。
//!   1 完全一致・開いた / 2 完全一致 / 3 先頭一致・開いた / 4 先頭一致 / 5 部分一致・開いた / 6 部分一致 / 7 パスだけ・開いた / 8 パスだけ。語が空のときは、開いた 1 / 開いてない 2
//!   完全一致 = 名前のどれかが、語を空白でつないだものと同じ。先頭一致 = 名前のどれかが、最初の語で始まる。部分一致 = 名前のどれかに、全部の語が含まれる。
//!
//! 点数（同じ段の中の並び）= log2(1 + 頻度の点数) + 加点。頻度の点数は、開いた回数に最後に開いてからの重みを掛けたもの（画面の visitScore）。点数 1 が頻度 2 倍に当たる。
//!   加点 = 基準点ごとの「強さ × 0.5 ^ (距離 / 半減距離)」の最大。基準点は、いま見ているフォルダ・その git リポジトリの根・ブックマーク・ホーム・ドライブ（置き場所）の直下。
//!   距離 = フォルダから基準点まで、たどる階層の数（上がる段数 + 下がる段数）。基準点は、同じ置き場所のものだけ使う。
//!   重みは、使いながら調整する前提のヒューリスティック（下の定数）。

use super::dirindex::{contains_ci, DirIndex, Ignore, IndexState};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::time::{Duration, Instant};

/// 距離がこれだけ増えるごとに、加点が半分になる
pub const HALF_DISTANCE: f64 = 3.0;

/// 基準点の強さ
fn strength(kind: &str) -> f64 {
    match kind {
        "here" | "git" => 8.0,
        "bookmark" => 5.0,
        "home" => 3.0,
        "root" => 1.0,
        _ => 0.0,
    }
}

/// 基準点（画面が渡す。`dir` は置き場所の中の、`/` 区切りのフォルダ。根は空）
#[derive(Debug, Clone, Deserialize)]
pub struct Anchor {
    pub place: String,
    pub dir: String,
    /// `here` / `git` / `bookmark` / `home` / `root`
    pub kind: String,
}

/// 並べる候補（履歴・ブックマーク・ドライブ。画面が語で絞り込んだあとのもの）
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

/// 結果の 1 件。`key` は渡された候補のもの、`path` は索引・走査で見つけた OS の絶対パス（どちらかだけ入る）
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Hit {
    pub key: String,
    pub path: String,
    pub tier: u8,
    pub score: f64,
}

/// 並びの比べ方: 段が小さいものが先、同じなら点数が高いものが先
pub fn order(a: (u8, f64), b: (u8, f64)) -> Ordering {
    a.0.cmp(&b.0).then(b.1.total_cmp(&a.1))
}

/// 検索の語（小文字にそろえたもの）
pub struct Query {
    pub words: Vec<String>,
    whole: String,
}

impl Query {
    pub fn new(words: &[String]) -> Self {
        let words: Vec<String> = words.iter().map(|w| w.trim().to_lowercase()).filter(|w| !w.is_empty()).collect();
        let whole = words.join(" ");
        Self { words, whole }
    }
}

fn eq_ci(hay: &str, lower: &str) -> bool {
    if hay.is_ascii() && lower.is_ascii() {
        hay.eq_ignore_ascii_case(lower)
    } else {
        hay.to_lowercase() == lower
    }
}

fn starts_ci(hay: &str, lower: &str) -> bool {
    if hay.is_ascii() && lower.is_ascii() {
        hay.len() >= lower.len() && hay.as_bytes()[..lower.len()].eq_ignore_ascii_case(lower.as_bytes())
    } else {
        hay.to_lowercase().starts_with(lower)
    }
}

/// 名前の当たり方: 0 完全一致 / 1 先頭一致 / 2 名前に部分一致 / 3 パスだけ（語は、空でないこと）
fn name_kind(names: &[&str], q: &Query) -> u8 {
    if names.iter().any(|n| eq_ci(n, &q.whole)) {
        0
    } else if names.iter().any(|n| starts_ci(n, &q.words[0])) {
        1
    } else if names.iter().any(|n| q.words.iter().all(|w| contains_ci(n, w))) {
        2
    } else {
        3
    }
}

/// 段（語が空のときは、開いたこと 1・無い 2）
pub fn tier(visited: bool, kind: Option<u8>) -> u8 {
    let v = u8::from(!visited);
    match kind {
        None => 1 + v,
        Some(k) => 1 + k * 2 + v,
    }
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

/// 渡された候補（絞り込み済み）に、段と点数を付けて並べる
pub fn rank_items(items: &[Item], q: &Query, anchors: &Anchors) -> Vec<Hit> {
    let mut hits: Vec<Hit> = items
        .iter()
        .map(|it| {
            let kind = (!q.words.is_empty()).then(|| name_kind(&it.names.iter().map(String::as_str).collect::<Vec<_>>(), q));
            Hit { key: it.key.clone(), path: String::new(), tier: tier(it.freq.is_some(), kind), score: freq_points(it.freq) + anchors.bonus(&it.place, &it.dir) }
        })
        .collect();
    // 同じなら、渡された順（安定な並べ替え）
    hits.sort_by(|a, b| order((a.tier, a.score), (b.tier, b.score)));
    hits
}

/// 見つけたフォルダ（開いたことが無いもの。名前は末尾の段）の段と点数
pub fn score_found(path: &str, q: &Query, anchors: &Anchors, place: &str) -> (u8, f64) {
    let leaf = segments(path).last().unwrap_or("");
    (tier(false, Some(name_kind(&[leaf], q))), anchors.bonus(place, path))
}

/// 上位 `limit` 件だけを取り出して、並べる（全部は並べない）
pub fn top<T>(mut found: Vec<(u8, f64, T)>, limit: usize) -> Vec<(u8, f64, T)> {
    let cmp = |a: &(u8, f64, T), b: &(u8, f64, T)| order((a.0, a.1), (b.0, b.1));
    if found.len() > limit && limit > 0 {
        found.select_nth_unstable_by(limit - 1, cmp);
        found.truncate(limit);
    }
    found.sort_by(cmp);
    found.truncate(limit);
    found
}

/// 検索の依頼（画面から）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub words: Vec<String>,
    /// 履歴・ブックマーク・ドライブ（語で絞り込み済み）
    pub items: Vec<Item>,
    pub anchors: Vec<Anchor>,
    /// このデバイスの置き場所の id
    pub local: String,
    /// インデックスからも探すか
    pub index: bool,
    /// すでに候補にあるこのデバイスのフォルダ（画面のパス。いま見ているフォルダも）。インデックス・走査の結果からは除く
    pub exclude: Vec<String>,
    pub limit: usize,
}

/// インデックスの様子
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct IndexNote {
    pub state: IndexState,
    pub count: usize,
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub hits: Vec<Hit>,
    pub index: IndexNote,
}

/// 候補とインデックスをまとめて探して、並べる（上位 `limit` 件）。`cancel` が立ったら、途中でやめる
pub fn search(index: &DirIndex, req: &Request, cancel: &AtomicBool) -> Response {
    let q = Query::new(&req.words);
    let anchors = Anchors::new(&req.anchors, req.items.iter().map(|i| i.place.as_str()).chain(std::iter::once(req.local.as_str())));
    let mut hits = rank_items(&req.items, &q, &anchors);
    let note = index.note();
    if req.index && !q.words.is_empty() {
        let exclude: HashSet<String> = req.exclude.iter().map(|d| normal(d)).collect();
        let found = index.search_ranked(&q, req.limit, &anchors, &req.local, &exclude, cancel);
        hits.extend(found.into_iter().map(|(tier, score, path)| Hit { key: String::new(), path, tier, score }));
        hits.sort_by(|a, b| order((a.tier, a.score), (b.tier, b.score)));
    }
    hits.truncate(req.limit);
    Response { hits, index: IndexNote { state: note.0, count: note.1 } }
}

/// 索引の外まで探すときの上限（時間・読むフォルダの数・集める件数）
#[derive(Debug, Clone, Copy)]
pub struct Budget {
    pub time: Duration,
    pub dirs: usize,
    pub found: usize,
}

impl Budget {
    pub const DEFAULT: Budget = Budget { time: Duration::from_secs(10), dirs: 300_000, found: 5000 };
}

/// 走査の依頼
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanRequest {
    pub words: Vec<String>,
    pub anchors: Vec<Anchor>,
    pub local: String,
    /// 走査の根（OS の絶対パス）
    pub root: String,
    pub exclude: Vec<String>,
    pub limit: usize,
}

#[derive(Debug, Serialize)]
pub struct ScanResponse {
    pub hits: Vec<Hit>,
    /// 途中でやめた理由: `time` / `dirs` / `cancelled`。最後まで読んだら null
    pub stopped: Option<&'static str>,
    /// 読んだフォルダの数
    pub visited: usize,
}

/// `root` の下を、`budget` の範囲で（中止できる）たどって、全部の語を含むフォルダを探す。インデックスと同じ照合・並べ方。
/// シンボリックリンク・入れないもの・入れないマウント先は辿らない。1 つのスレッドで、深さ優先
pub fn scan_under(root: &Path, req: &ScanRequest, ignore: &Ignore, skip_mounts: &HashSet<PathBuf>, budget: Budget, cancel: &AtomicBool) -> ScanResponse {
    let q = Query::new(&req.words);
    let anchors = Anchors::new(&req.anchors, std::iter::once(req.local.as_str()));
    let exclude: HashSet<String> = req.exclude.iter().map(|d| normal(d)).collect();
    let started = Instant::now();
    let mut found: Vec<(u8, f64, String)> = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    let mut visited = 0usize;
    let mut stopped = None;
    if q.words.is_empty() {
        return ScanResponse { hits: Vec::new(), stopped: None, visited };
    }
    while let Some(dir) = stack.pop() {
        if cancel.load(AtomicOrdering::Relaxed) {
            stopped = Some("cancelled");
            break;
        }
        if started.elapsed() > budget.time {
            stopped = Some("time");
            break;
        }
        if visited >= budget.dirs || found.len() >= budget.found {
            stopped = Some("dirs");
            break;
        }
        visited += 1;
        let Ok(read) = std::fs::read_dir(&dir) else { continue };
        for entry in read.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if !ft.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.contains('\n') {
                continue;
            }
            let path = entry.path();
            let Some(s) = path.to_str() else { continue };
            if ignore.skips(name, s) || skip_mounts.contains(&path) {
                continue;
            }
            if q.words.iter().all(|w| contains_ci(s, w)) && !exclude.contains(&normal(s)) {
                let (t, b) = score_found(s, &q, &anchors, &req.local);
                found.push((t, b, s.to_string()));
            }
            stack.push(path);
        }
    }
    let hits = top(found, req.limit).into_iter().map(|(tier, score, path)| Hit { key: String::new(), path, tier, score }).collect();
    ScanResponse { hits, stopped, visited }
}

#[cfg(test)]
mod tests {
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
    fn tier_of(it: &Item, w: &[&str]) -> u8 {
        let a = Anchors::new(&[], ["local"]);
        rank_items(std::slice::from_ref(it), &words(w), &a)[0].tier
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
        // 区切りは / も \ も。先頭・末尾の区切りは無視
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
    fn 段は_名前の当たり方が先で_同じ当たり方なら開いたことがある方が先() {
        assert_eq!(tier_of(&item("x/music", Some(5.0)), &["music"]), 1);
        assert_eq!(tier_of(&item("x/music", None), &["music"]), 2);
        assert_eq!(tier_of(&item("x/music", Some(5.0)), &["mu"]), 3);
        assert_eq!(tier_of(&item("x/music", None), &["mu"]), 4);
        assert_eq!(tier_of(&item("x/my-music", Some(5.0)), &["mu"]), 5);
        assert_eq!(tier_of(&item("x/my-music", None), &["mu"]), 6);
        assert_eq!(tier_of(&item("mu/other", Some(5.0)), &["mu"]), 7);
        assert_eq!(tier_of(&item("mu/other", None), &["mu"]), 8);
    }

    #[test]
    fn 語が空なら_開いたことがあるもの1_無いもの2() {
        assert_eq!(tier_of(&item("a", Some(1.0)), &[]), 1);
        assert_eq!(tier_of(&item("a", None), &[]), 2);
    }

    #[test]
    fn 完全一致と先頭一致は_最初の語と全部の語で見る_名前はどれかが当たればよい_大文字小文字は区別しない() {
        assert_eq!(tier_of(&item("x/Photo Albums", None), &["photo", "albums"]), 2);
        assert_eq!(tier_of(&item("x/Photo Albums", None), &["photo", "alb"]), 4);
        assert_eq!(tier_of(&item("x/Albums of Photo", None), &["photo", "alb"]), 6);
        assert_eq!(tier_of(&item("x/Albums", None), &["photo", "alb"]), 8);
        // ブックマークの表示名でも判定する
        assert_eq!(tier_of(&item_in("local", "x/misc", None, &["Work", "misc"]), &["wo"]), 4);
        assert_eq!(tier_of(&item("x/ドキュメント", None), &["ドキュ"]), 4);
    }

    #[test]
    fn 名前によく当たる未訪問は_開いたことのある弱い当たりに埋もれない() {
        // `m`: documents は名前に部分一致（開いた）、music は未訪問で先頭一致 → music が先
        let list = [item("x/documents", Some(1.0)), item("x/music", None)];
        assert_eq!(order_of(&list, &["m"], &[]), vec!["x/music", "x/documents"]);
        // 完全一致の未訪問は、開いたことのある先頭一致より先
        let list = [item("x/downloads-old", Some(50.0)), item("x/down", None)];
        assert_eq!(order_of(&list, &["down"], &[]), vec!["x/down", "x/downloads-old"]);
    }

    #[test]
    fn 同じ当たり方なら_開いたことのあるものが先_回数は点数で効く() {
        let list = [item("x/mu-new", None), item("x/mu-old", Some(1.0)), item("x/mu-often", Some(100.0))];
        assert_eq!(order_of(&list, &["mu"], &[]), vec!["x/mu-often", "x/mu-old", "x/mu-new"]);
    }

    #[test]
    fn 同じ段の中は_点数の高い順_同点は渡された順() {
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
        let found: Vec<(u8, f64, usize)> = (0..200).map(|i| ((i % 5) as u8 + 1, f64::from((i * 37 % 101) as u32), i)).collect();
        let mut all = found.clone();
        all.sort_by(|a, b| order((a.0, a.1), (b.0, b.1)));
        let got = top(found, 10);
        assert_eq!(got.iter().map(|x| (x.0, x.1)).collect::<Vec<_>>(), all.iter().take(10).map(|x| (x.0, x.1)).collect::<Vec<_>>());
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
        Request { words: words.iter().map(|s| s.to_string()).collect(), items, anchors: Vec::new(), local: "local".into(), index, exclude: Vec::new(), limit }
    }

    #[test]
    fn 候補とインデックスをまとめて並べる_名前よく当たる未訪問は_履歴の弱い当たりより先() {
        let (t, idx) = built_index(&["work/music", "work/documents-x"]);
        let base = t.path().to_string_lossy().into_owned();
        let items = vec![item("old/my-music", Some(30.0))];
        let res = search(&idx, &request(&["mus"], items, true, 10), &AtomicBool::new(false));
        assert_eq!(res.index.state, IndexState::Ready);
        // すでに候補にあるものは候補で、索引の同じフォルダとは重ならない
        assert_eq!(res.hits.len(), 2);
        assert_eq!(res.hits[0].path, format!("{base}/work/music"));
        assert_eq!(res.hits[1].key, "old/my-music");
        assert!(res.hits[0].key.is_empty() && res.hits[1].path.is_empty());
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
        // 名前に当たる 1 件と、パスだけに当たるたくさん。上位 3 件に、名前に当たるものが入る
        let mut dirs: Vec<String> = (0..50).map(|i| format!("proj/d{i}")).collect();
        dirs.push("zzz/proj-main".to_string());
        let refs: Vec<&str> = dirs.iter().map(String::as_str).collect();
        let (t, idx) = built_index(&refs);
        let res = search(&idx, &request(&["proj"], Vec::new(), true, 3), &AtomicBool::new(false));
        assert_eq!(res.hits.len(), 3);
        assert!(res.hits.iter().any(|h| h.path.ends_with("zzz/proj-main")), "{:?} in {}", res.hits, t.path().display());
    }

    #[test]
    fn 走査_根の下を_同じ照合と並べ方で探す() {
        let t = tempfile::tempdir().unwrap();
        for p in ["a/projects", "a/projects-old", "b/other", ".hidden/projects", "node_modules/projects", "a/projects/sub"] {
            std::fs::create_dir_all(t.path().join(p)).unwrap();
        }
        let ignore = Ignore::new(&super::super::dirindex::default_ignore());
        let base = t.path().to_string_lossy().into_owned();
        let req = ScanRequest { words: vec!["projects".into()], anchors: Vec::new(), local: "local".into(), root: base.clone(), exclude: Vec::new(), limit: 10 };
        let r = scan_under(t.path(), &req, &ignore, &HashSet::new(), Budget::DEFAULT, &AtomicBool::new(false));
        assert_eq!(r.stopped, None);
        let got: Vec<String> = r.hits.iter().map(|h| h.path.strip_prefix(&base).unwrap().to_string()).collect();
        // 名前の完全一致 → 先頭一致 → パスだけ。隠し・node_modules は入れない
        assert_eq!(got, vec!["/a/projects", "/a/projects-old", "/a/projects/sub"]);
        // 候補にあるものは除く
        let mut ex = req;
        ex.exclude = vec![format!("{base}/a/projects")];
        let r = scan_under(t.path(), &ex, &ignore, &HashSet::new(), Budget::DEFAULT, &AtomicBool::new(false));
        assert_eq!(r.hits.len(), 2);
    }

    #[test]
    fn 走査_上限と中止() {
        let t = tempfile::tempdir().unwrap();
        for i in 0..20 {
            std::fs::create_dir_all(t.path().join(format!("d{i}/projects"))).unwrap();
        }
        let ignore = Ignore::new(&[]);
        let base = t.path().to_string_lossy().into_owned();
        let req = ScanRequest { words: vec!["projects".into()], anchors: Vec::new(), local: "local".into(), root: base, exclude: Vec::new(), limit: 100 };
        let small = Budget { time: Duration::from_secs(10), dirs: 5, found: 5000 };
        let r = scan_under(t.path(), &req, &ignore, &HashSet::new(), small, &AtomicBool::new(false));
        assert_eq!(r.stopped, Some("dirs"));
        assert!(r.visited <= 5);
        let r = scan_under(t.path(), &req, &ignore, &HashSet::new(), Budget::DEFAULT, &AtomicBool::new(true));
        assert_eq!(r.stopped, Some("cancelled"));
        assert!(r.hits.is_empty());
    }

    #[test]
    fn 正規形は_区切りと先頭末尾の区切りをそろえる() {
        assert_eq!(normal("/a/b/"), "a/b");
        assert_eq!(normal("a\\b"), "a/b");
        assert_eq!(normal("A/b") == normal("a/b"), cfg!(windows));
    }
}
