//! 登録した場所の中（サブフォルダも）を、名前か中身で探す。1 フォルダずつ読み、見つかった分から画面へ渡す。
//!
//! - 幅優先。件数の上限の他は、止められるまで最後まで読む
//! - 接続できなくなったら失敗にする（最後まで探したように見せない）。読めないフォルダ・ファイルは飛ばす
//! - リンクの輪は、ジャンプのインデックスと同じ見分け方で避ける（上のフォルダと中身がまったく同じフォルダは、読んだことにしない）
//! - 除外の指定は、手元の検索と同じものを、場所の中にだけ効かせる

use crate::fs::dirindex::{DirIndex, Ignore};
use crate::fs::grep::{self, GrepHit, GrepMatch, Needle};
use crate::fs::{name, FsError, FsResult, Kind, Limits, Outcome, Partial};
use crate::netcopy::{open_source, Proto, Remote};
use crate::netindex::{base_of, ignore_inside, skips, stamp_of, Stamps};
use crate::webdav::commands::{run_job, Conns, Jobs};
use crate::webdav::DavEntry;
use bytes::Bytes;
use futures_util::future::BoxFuture;
use std::collections::VecDeque;
use std::io::{BufReader, Read};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::mpsc;

/// 探す場所の読み方
pub trait Tree: Send + Sync {
    /// `dir`（場所の中のパス）の直下
    fn list<'a>(&'a self, dir: &'a str) -> BoxFuture<'a, FsResult<Vec<DavEntry>>>;
    /// ファイルの中身を、先頭から順に `tx` へ渡す。受け取る側がやめたら、そこで終わる。`size` は一覧にある大きさ
    fn read<'a>(&'a self, path: &'a str, size: Option<u64>, tx: mpsc::Sender<Bytes>) -> BoxFuture<'a, FsResult<()>>;
}

/// どこを、どこまで探すか
pub struct Scope {
    /// 起点のフォルダ
    pub dir: String,
    pub show_hidden: bool,
    pub ignore: Ignore,
    /// 場所のパス（除外の指定のうち、パスで当てるもの向け）
    pub base: String,
    pub max_hits: usize,
}

/// 接続の側の失敗。他のフォルダやファイルを読んでも、同じように失敗する
fn lost(e: &FsError) -> bool {
    matches!(e.code, "offline" | "auth" | "tls" | "cert_changed" | "cert_expired")
}

/// `path` が `dir` の直下か（サーバーの返す名前は信じない。上へ戻る名前には入らない）
fn child(dir: &str, path: &str) -> bool {
    let name = below(dir, path);
    !matches!(name, "" | "." | "..") && !name.contains('/') && path.starts_with(dir)
}

struct Folders<'a> {
    tree: &'a dyn Tree,
    scope: &'a Scope,
    todo: VecDeque<String>,
    stamps: Stamps,
}

impl<'a> Folders<'a> {
    fn new(tree: &'a dyn Tree, scope: &'a Scope) -> Self {
        Self { tree, scope, todo: VecDeque::from([scope.dir.clone()]), stamps: Stamps::default() }
    }

    /// 次に読めたフォルダの中身（隠し項目と除外したものは除く）。もう無ければ None
    async fn next(&mut self) -> FsResult<Option<Vec<DavEntry>>> {
        while let Some(dir) = self.todo.pop_front() {
            let listing = match self.tree.list(&dir).await {
                Ok(listing) => listing,
                Err(e) if dir == self.scope.dir || lost(&e) => return Err(e),
                Err(_) => continue,
            };
            let stamp = stamp_of(&listing);
            let shown: Vec<DavEntry> = listing
                .into_iter()
                .filter(|e| (self.scope.show_hidden || !e.hidden) && !skips(&self.scope.ignore, &self.scope.base, &e.path))
                .collect();
            if self.stamps.enter(&dir, stamp, shown.is_empty()) {
                self.todo.extend(shown.iter().filter(|e| e.kind == Kind::Dir && child(&dir, &e.path)).map(|e| e.path.clone()));
                return Ok(Some(shown));
            }
        }
        Ok(None)
    }
}

/// `path` の、`dir` から先
fn below<'a>(dir: &str, path: &'a str) -> &'a str {
    path.strip_prefix(dir).map_or(path, |rest| rest.trim_start_matches('/'))
}

/// 名前に `text` を含む項目を探す。`text` に `/` があれば、起点からのパスで照らす
pub async fn search(tree: &dyn Tree, scope: &Scope, text: &str, dirs_only: bool, mut on_hits: impl FnMut(Vec<DavEntry>)) -> FsResult<Outcome> {
    let needle = text.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Outcome { partial: None });
    }
    let by_path = needle.contains('/');
    let mut folders = Folders::new(tree, scope);
    let mut hits = 0;
    while let Some(entries) = folders.next().await? {
        let found: Vec<DavEntry> = entries
            .into_iter()
            .filter(|e| !dirs_only || e.kind == Kind::Dir)
            .filter(|e| name::matches(if by_path { below(&scope.dir, &e.path) } else { &e.name }, &needle))
            .take(scope.max_hits - hits)
            .collect();
        if found.is_empty() {
            continue;
        }
        hits += found.len();
        on_hits(found);
        if hits >= scope.max_hits {
            return Ok(Outcome { partial: Some(Partial::Hits) });
        }
    }
    Ok(Outcome { partial: None })
}

/// 流れてくるかたまりを、ファイルのように読ませる
struct Incoming {
    rx: mpsc::Receiver<Bytes>,
    rest: Bytes,
}

impl Read for Incoming {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        // 頼まれた分がそろうまで待つ（バイナリかは、最初の読み取りの中身で見分けるので、小さいかたまりのままにしない）
        let mut filled = 0;
        while filled < out.len() {
            if self.rest.is_empty() {
                let Some(next) = self.rx.blocking_recv() else { break };
                self.rest = next;
                continue;
            }
            let n = self.rest.len().min(out.len() - filled);
            out[filled..filled + n].copy_from_slice(&self.rest.split_to(n));
            filled += n;
        }
        Ok(filled)
    }
}

/// ファイルを受け取りながら、一致する行を読む。途中で受け取れなくなったら、そこまでに見つけた行と、理由を返す
async fn lines(tree: &dyn Tree, path: &str, size: Option<u64>, needle: Arc<Needle>, skip: usize, take: usize) -> (Vec<GrepMatch>, FsResult<()>) {
    // 読むのをやめる（バイナリ・行がそろった）と `tx` への送信が失敗して、受け取りも終わる
    let (tx, rx) = mpsc::channel(1);
    let scanning = tokio::task::spawn_blocking(move || {
        let read = BufReader::with_capacity(grep::PIECE, Incoming { rx, rest: Bytes::new() });
        grep::scan(read, &needle, skip, take, &|| false)
    });
    let read = tree.read(path, size, tx).await;
    (scanning.await.unwrap_or_default(), read)
}

/// 中身に `text` を含むファイルを探す。ファイルは 1 つずつ受け取って読む（バイナリは、最初の部分で打ち切る）
pub async fn search_content(
    tree: &dyn Tree,
    scope: &Scope,
    text: &str,
    case_sensitive: bool,
    mut on_hits: impl FnMut(Vec<GrepHit<DavEntry>>),
) -> FsResult<Outcome> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(Outcome { partial: None });
    }
    let needle = Arc::new(Needle::new(text, case_sensitive));
    let mut folders = Folders::new(tree, scope);
    let mut hits = 0;
    while let Some(entries) = folders.next().await? {
        // 空のファイルは、読みに行かない
        for entry in entries.into_iter().filter(|e| e.kind == Kind::File && e.size != Some(0)) {
            let (mut matches, read) = lines(tree, &entry.path, entry.size, needle.clone(), 0, grep::FIRST_LINES + 1).await;
            if !matches.is_empty() {
                let more = grep::cut(&mut matches);
                hits += 1;
                on_hits(vec![GrepHit { entry, matches, more }]);
            }
            if let Err(e) = read {
                if lost(&e) {
                    return Err(e);
                }
            }
            if hits >= scope.max_hits {
                return Ok(Outcome { partial: Some(Partial::Hits) });
            }
        }
    }
    Ok(Outcome { partial: None })
}

/// `search_content` が続きありとしたファイルの、`skip` 行を飛ばして `take` 行
pub async fn content_lines(tree: &dyn Tree, path: &str, text: &str, case_sensitive: bool, skip: usize, take: usize) -> FsResult<Vec<GrepMatch>> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let (matches, read) = lines(tree, path, None, Arc::new(Needle::new(text, case_sensitive)), skip, take).await;
    read.map(|()| matches)
}

/// 登録した場所の読み方（画面の一覧と同じ読み方をする）
struct Saved {
    conns: Conns,
    at: Remote,
}

impl Tree for Saved {
    fn list<'a>(&'a self, dir: &'a str) -> BoxFuture<'a, FsResult<Vec<DavEntry>>> {
        Box::pin(async move {
            let (conns, place, base) = (&self.conns, self.at.place.as_str(), self.at.base.as_str());
            match self.at.proto {
                Proto::Dav => conns.dav(place, base).await?.list(dir).await,
                Proto::Sftp => {
                    crate::sftp::pool::with(conns, place, base, |c| {
                        let dir = dir.to_string();
                        async move { crate::sftp::ops::list(&c.sftp, &c.root, &dir, false).await }
                    })
                    .await
                }
                Proto::Ftp => {
                    crate::ftp::pool::with(conns, place, base, |c| {
                        let dir = dir.to_string();
                        async move { crate::ftp::ops::list(&c, &dir).await }
                    })
                    .await
                }
                Proto::Smbnet => {
                    crate::smbnet::pool::with(conns, place, base, |c| {
                        let dir = dir.to_string();
                        async move { crate::smbnet::ops::list(&c, &dir, false).await }
                    })
                    .await
                }
            }
        })
    }

    fn read<'a>(&'a self, path: &'a str, size: Option<u64>, tx: mpsc::Sender<Bytes>) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            // SMB は 1 回に MiB 単位で受け取るので、バイナリかは、先頭だけを先に読んで見分ける
            if self.at.proto == Proto::Smbnet && size.is_some_and(|n| n > grep::HEAD as u64) {
                let head = crate::smbnet::pool::with(&self.conns, &self.at.place, &self.at.base, |c| {
                    let path = path.to_string();
                    async move { crate::smbnet::ops::read_range(&c, &path, crate::smbnet::ops::Range { start: 0, end: grep::HEAD as u64 - 1 }).await }
                })
                .await?;
                if grep::looks_binary(&head) {
                    return Ok(());
                }
            }
            // SFTP は、最初のかたまりでバイナリと分かったら、先を頼まない
            if self.at.proto == Proto::Sftp {
                let c = crate::sftp::pool::session(&self.conns, &self.at.place, &self.at.base).await?;
                return crate::sftp::ops::stream_if(&c.sftp, &c.root, path, tx, |head| !grep::looks_binary(head)).await;
            }
            let file = Remote { path: path.to_string(), ..self.at.clone() };
            open_source(&self.conns, &file).await?.stream_to(tx).await
        })
    }
}

/// `at.path` のフォルダから探すときの範囲
fn scope(at: &Remote, show_hidden: bool, ignored: &[String]) -> Scope {
    let base = base_of(&at.base).to_string();
    Scope { dir: at.path.clone(), show_hidden, ignore: ignore_inside(ignored, &base), base, max_hits: Limits::default().max_hits }
}

/// `at` のフォルダの下から、名前で探す。`dav_cancel` で止める
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn net_search(
    conns: State<'_, Conns>,
    jobs: State<'_, Jobs>,
    index: State<'_, Arc<DirIndex>>,
    at: Remote,
    text: String,
    dirs_only: bool,
    show_hidden: bool,
    job: String,
    on_hits: Channel<Vec<DavEntry>>,
) -> FsResult<Outcome> {
    let scope = scope(&at, show_hidden, &index.ignore_patterns());
    let tree = Saved { conns: conns.inner().clone(), at };
    let found = search(&tree, &scope, &text, dirs_only, |batch| {
        let _ = on_hits.send(batch);
    });
    run_job(&jobs, Some(&job), found).await
}

/// `at` のフォルダの下から、中身で探す。`dav_cancel` で止める
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn net_grep(
    conns: State<'_, Conns>,
    jobs: State<'_, Jobs>,
    index: State<'_, Arc<DirIndex>>,
    at: Remote,
    text: String,
    case_sensitive: bool,
    show_hidden: bool,
    use_ignore: bool,
    job: String,
    on_hits: Channel<Vec<GrepHit<DavEntry>>>,
) -> FsResult<Outcome> {
    let ignored = if use_ignore { index.ignore_patterns() } else { Vec::new() };
    let scope = scope(&at, show_hidden, &ignored);
    let tree = Saved { conns: conns.inner().clone(), at };
    let found = search_content(&tree, &scope, &text, case_sensitive, |batch| {
        let _ = on_hits.send(batch);
    });
    run_job(&jobs, Some(&job), found).await
}

/// `at` のファイルの一致する行の続き
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn net_grep_lines(
    conns: State<'_, Conns>,
    jobs: State<'_, Jobs>,
    at: Remote,
    text: String,
    case_sensitive: bool,
    skip: usize,
    take: usize,
    job: String,
) -> FsResult<Vec<GrepMatch>> {
    let tree = Saved { conns: conns.inner().clone(), at };
    run_job(&jobs, Some(&job), content_lines(&tree, &tree.at.path, &text, case_sensitive, skip, take)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    /// 名前・大きさ。名前が `/` で終わればフォルダ
    type Names = Vec<(String, u64)>;

    fn names(list: &[(&str, u64)]) -> Names {
        list.iter().map(|&(n, size)| (n.to_string(), size)).collect()
    }

    type Listing = Box<dyn Fn(&str) -> FsResult<Names> + Send + Sync>;
    /// ファイルの中身（送る順のかたまり）と、途中で出す失敗
    type Content = (Vec<Vec<u8>>, Option<FsError>);

    struct Fake {
        list: Listing,
        read: Box<dyn Fn(&str) -> Content + Send + Sync>,
        /// 中身を読みに行ったファイル
        opened: Mutex<Vec<String>>,
        /// 受け取る側が受け取った、かたまりの数
        sent: AtomicUsize,
    }

    impl Fake {
        fn new(list: impl Fn(&str) -> FsResult<Names> + Send + Sync + 'static) -> Self {
            Self { list: Box::new(list), read: Box::new(|_| (Vec::new(), None)), opened: Mutex::default(), sent: AtomicUsize::new(0) }
        }

        fn holding(mut self, read: impl Fn(&str) -> Content + Send + Sync + 'static) -> Self {
            self.read = Box::new(read);
            self
        }
    }

    impl Tree for Fake {
        fn list<'a>(&'a self, dir: &'a str) -> BoxFuture<'a, FsResult<Vec<DavEntry>>> {
            let found = (self.list)(dir).map(|names| {
                names
                    .into_iter()
                    .map(|(written, size)| {
                        let (name, kind) = written.strip_suffix('/').map_or((written.as_str(), Kind::File), |n| (n, Kind::Dir));
                        let path = if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") };
                        DavEntry { name: name.to_string(), path, kind, size: Some(size), modified: Some(0), hidden: name.starts_with('.'), mime: None, etag: None }
                    })
                    .collect()
            });
            Box::pin(async move { found })
        }

        fn read<'a>(&'a self, path: &'a str, _size: Option<u64>, tx: mpsc::Sender<Bytes>) -> BoxFuture<'a, FsResult<()>> {
            self.opened.lock().unwrap().push(path.to_string());
            let (chunks, failed) = (self.read)(path);
            Box::pin(async move {
                for chunk in chunks {
                    if tx.send(Bytes::from(chunk)).await.is_err() {
                        return Ok(());
                    }
                    self.sent.fetch_add(1, Ordering::Relaxed);
                }
                failed.map_or(Ok(()), Err)
            })
        }
    }

    fn all(dir: &str) -> Scope {
        Scope { dir: dir.to_string(), show_hidden: false, ignore: Ignore::new(&[]), base: String::new(), max_hits: 1000 }
    }

    async fn found(tree: &Fake, scope: &Scope, text: &str) -> FsResult<(Vec<String>, Option<Partial>)> {
        let mut paths = Vec::new();
        let out = search(tree, scope, text, false, |batch| paths.extend(batch.into_iter().map(|e| e.path))).await?;
        Ok((paths, out.partial))
    }

    async fn lines_found(tree: &Fake, scope: &Scope, text: &str) -> FsResult<Vec<(String, Vec<usize>, bool)>> {
        let mut hits = Vec::new();
        search_content(tree, scope, text, false, |batch| {
            hits.extend(batch.into_iter().map(|h| (h.entry.path, h.matches.iter().map(|m| m.line).collect(), h.more)));
        })
        .await?;
        Ok(hits)
    }

    /// `d1/d2/…` と下りていくと、`levels` 段目に `needle.txt` がある
    fn deep(levels: usize) -> Fake {
        Fake::new(move |dir| {
            let at = if dir.is_empty() { 0 } else { dir.split('/').count() };
            Ok(if at < levels { vec![(format!("d{}/", at + 1), 0)] } else { names(&[("needle.txt", 1)]) })
        })
    }

    #[tokio::test]
    async fn names_are_found_below_any_number_of_folders() {
        // 以前の上限は、8 階層・80 フォルダ
        let (paths, partial) = found(&deep(200), &all(""), "needle").await.unwrap();
        assert_eq!(partial, None);
        assert_eq!(paths.len(), 1);
        assert_eq!(paths[0].split('/').count(), 201);
        // 起点より上は見ない。`/` を含む語は、起点からのパスで照らす
        let (paths, _) = found(&deep(4), &all("d1/d2"), "d3/d4/need").await.unwrap();
        assert_eq!(paths, ["d1/d2/d3/d4/needle.txt"]);
        assert!(found(&deep(4), &all("d1/d2"), "d2/d3").await.unwrap().0.is_empty());
    }

    #[tokio::test]
    async fn the_number_of_hits_stops_it() {
        let tree = Fake::new(|dir| Ok(if dir.is_empty() { names(&[("a/", 0), ("b/", 0)]) } else { names(&[("hit1", 1), ("hit2", 1), ("hit3", 1)]) }));
        let (paths, partial) = found(&tree, &Scope { max_hits: 4, ..all("") }, "hit").await.unwrap();
        assert_eq!((paths.len(), partial), (4, Some(Partial::Hits)));
    }

    #[tokio::test]
    async fn a_lost_connection_fails_and_a_folder_which_is_refused_is_passed_over() {
        let tree = |code: &'static str| {
            Fake::new(move |dir| match dir {
                "" => Ok(names(&[("shut/", 0), ("open/", 0)])),
                "shut" => Err(FsError::new(code, "x")),
                _ => Ok(names(&[("needle", 1)])),
            })
        };
        assert_eq!(found(&tree("denied"), &all(""), "needle").await.unwrap().0, ["open/needle"]);
        assert_eq!(found(&tree("offline"), &all(""), "needle").await.unwrap_err().code, "offline");
        // 起点が読めなければ、理由によらず失敗
        assert_eq!(found(&tree("denied"), &all("shut"), "needle").await.unwrap_err().code, "denied");
    }

    #[tokio::test]
    async fn a_link_back_up_is_not_entered() {
        // どの `back` も、根と同じ中身
        let tree = Fake::new(|dir| {
            Ok(if dir.is_empty() || dir.ends_with("back") { names(&[("a/", 0), ("needle", 1)]) } else { names(&[("back/", 0)]) })
        });
        assert_eq!(found(&tree, &all(""), "needle").await.unwrap().0, ["needle"]);
    }

    #[tokio::test]
    async fn hidden_and_excluded_items_are_neither_shown_nor_entered() {
        let list = |dir: &str| {
            Ok(match dir {
                "" => names(&[(".git/", 0), ("node_modules/", 0), ("src/", 0)]),
                _ => names(&[("needle", 1), (".needle", 1)]),
            })
        };
        let scope = Scope { ignore: Ignore::new(&["node_modules".to_string()]), ..all("") };
        assert_eq!(found(&Fake::new(list), &scope, "needle").await.unwrap().0, ["src/needle"]);
        let mut shown = found(&Fake::new(list), &Scope { show_hidden: true, ..scope }, "needle").await.unwrap().0;
        shown.sort();
        assert_eq!(shown, [".git/.needle", ".git/needle", "src/.needle", "src/needle"]);
    }

    #[tokio::test]
    async fn content_is_matched_across_the_pieces_it_comes_in() {
        let tree = Fake::new(|dir| {
            Ok(match dir {
                "" => names(&[("a/", 0), ("empty", 0)]),
                _ => names(&[("split.txt", 12), ("none.txt", 4), ("many.log", 500)]),
            })
        })
        .holding(|path| match path {
            "a/split.txt" => (vec![b"hay\nnee".to_vec(), b"dle\n".to_vec()], None),
            "a/many.log" => (vec![b"needle\n".repeat(30)], None),
            _ => (vec![b"hay\n".to_vec()], None),
        });
        let hits = lines_found(&tree, &all(""), "needle").await.unwrap();
        assert_eq!(hits, [("a/split.txt".to_string(), vec![2], false), ("a/many.log".to_string(), (1..=20).collect(), true)]);
        // 空のファイルは読みに行かない
        assert!(!tree.opened.lock().unwrap().contains(&"empty".to_string()));
        let more = content_lines(&tree, "a/many.log", "needle", false, 20, 3).await.unwrap();
        assert_eq!(more.iter().map(|m| m.line).collect::<Vec<_>>(), [21, 22, 23]);
    }

    #[tokio::test]
    async fn a_binary_file_is_left_after_its_first_part() {
        let tree = Fake::new(|_| Ok(names(&[("big.bin", 1 << 30)]))).holding(|_| {
            let mut first = b"needle\0".to_vec();
            first.resize(grep::PIECE, b'x');
            (std::iter::once(first).chain((0..100).map(|_| b"needle\n".repeat(10_000))).collect(), None)
        });
        assert!(lines_found(&tree, &all(""), "needle").await.unwrap().is_empty());
        assert!(tree.sent.load(Ordering::Relaxed) < 4, "{}", tree.sent.load(Ordering::Relaxed));
    }

    #[tokio::test]
    async fn a_file_which_cannot_be_read_on_keeps_what_was_found_in_it() {
        let tree = |code: &'static str| {
            Fake::new(|_| Ok(names(&[("cut.txt", 9), ("whole.txt", 9)]))).holding(move |path| match path {
                "cut.txt" => (vec![b"needle\n".to_vec()], Some(FsError::new(code, "x"))),
                _ => (vec![b"needle\n".to_vec()], None),
            })
        };
        let hits = lines_found(&tree("io"), &all(""), "needle").await.unwrap();
        assert_eq!(hits.iter().map(|h| h.0.as_str()).collect::<Vec<_>>(), ["cut.txt", "whole.txt"]);
        assert_eq!(lines_found(&tree("offline"), &all(""), "needle").await.unwrap_err().code, "offline");
    }
}
