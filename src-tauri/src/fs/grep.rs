//! ファイルの中身の全文検索（ripgrep `rg` があれば使い、無ければ自前で読む）。
//! 見つかった行を少しずつ（`on_hits`）流し、`cancel` で止められる。
//! ファイルの大きさ・一致する行の数に上限は無い。結果には最初の `FIRST_LINES` 行と続きの有無を入れ、残りの行は `grep_lines` で取り出す。

use super::dirindex::Ignore;
use super::entry::{entry_of, Entry};
use super::error::{FsError, FsResult};
use super::search::{Limits, Outcome, Partial};
use serde::Serialize;
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant};

/// 1 ファイルにつき、結果と一緒に渡す行の数
const FIRST_LINES: usize = 20;
/// 1 度に読む長さ。これより長い行は、分けて（前の終わりを重ねて）読む
const PIECE: usize = 64 * 1024;
/// 画面に出す 1 行の長さ（超えた分は `…`）
const MAX_LINE_CHARS: usize = 240;
const BATCH: usize = 20;
/// `rg --json` の、一致した行の始まり
const RG_MATCH: &str = r#"{"type":"match""#;
/// `rg --json` の、1 つのファイルの終わり
const RG_END: &str = r#"{"type":"end""#;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GrepMatch {
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GrepHit {
    pub entry: Entry,
    pub matches: Vec<GrepMatch>,
    /// `matches` の後にも、一致する行がある
    pub more: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct GrepOptions {
    pub show_hidden: bool,
    pub case_sensitive: bool,
    pub use_ignore: bool,
}

fn trim_line(s: &str) -> String {
    let trimmed = s.trim_end_matches(['\r', '\n']);
    let mut out = String::new();
    for (i, ch) in trimmed.chars().enumerate() {
        if i >= MAX_LINE_CHARS {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// 画面に出す形の行（UTF-8 でない部分は置き換える）
fn shown(line: &[u8]) -> String {
    trim_line(&String::from_utf8_lossy(line))
}

/// `root` 配下のファイルの中身から `text` を探す。`rg` が入っていれば使い、無ければ自前で探す。
/// 除外対象はフォルダのインデックスと同じ `Ignore` に従う。
pub fn grep(
    root: &Path,
    text: &str,
    opts: GrepOptions,
    ignore: &Ignore,
    limits: Limits,
    cancel: &AtomicBool,
    mut on_hits: impl FnMut(Vec<GrepHit>),
) -> FsResult<Outcome> {
    if text.trim().is_empty() {
        return Ok(Outcome { partial: None });
    }
    fs::read_dir(root).map_err(|e| FsError::io(&e, root))?;
    if let Some(done) = grep_rg(root, text, opts, ignore, limits, cancel, &mut on_hits) {
        return done;
    }
    grep_builtin(root, text, opts, ignore, limits, cancel, on_hits)
}

/// `path` の一致する行を、`skip` 行を飛ばして `take` 行まで（`grep` が続きありとした分）。`rg` があれば、`grep` と同じく `rg` で探す
pub fn grep_lines(path: &Path, text: &str, case_sensitive: bool, skip: usize, take: usize, cancel: &AtomicBool) -> FsResult<Vec<GrepMatch>> {
    fs::metadata(path).map_err(|e| FsError::io(&e, path))?;
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let stop = || cancel.load(Ordering::Relaxed);
    let found = rg_lines(path, text, case_sensitive, skip, take, &stop).unwrap_or_else(|| scan_file(path, &Needle::new(text.trim(), case_sensitive), skip, take, &stop));
    if stop() {
        return Err(FsError::new("aborted", "中止しました"));
    }
    Ok(found)
}

/// `max` は、1 ファイルから読む一致の行の数
fn rg_command(case_sensitive: bool, max: usize) -> Command {
    let mut cmd = Command::new("rg");
    cmd.args(["--json", "--fixed-strings", "--no-messages", "--no-ignore"]);
    cmd.arg(if case_sensitive { "--case-sensitive" } else { "--ignore-case" });
    cmd.arg("--max-count").arg(max.to_string());
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

fn spawn_rg(root: &Path, text: &str, opts: GrepOptions, ignore: &Ignore) -> Option<Child> {
    // 続きがあるかが分かるように、1 行多く読む
    let mut cmd = rg_command(opts.case_sensitive, FIRST_LINES + 1);
    if opts.show_hidden {
        cmd.arg("--hidden");
    }
    if opts.use_ignore {
        let glob_flag = if cfg!(windows) { "--iglob" } else { "--glob" };
        for pat in ignore.names() {
            cmd.args([glob_flag, &format!("!{pat}")]);
        }
        for rel in ignore.rel_excludes(root) {
            cmd.args([glob_flag, &format!("!{rel}"), glob_flag, &format!("!{rel}/**")]);
        }
    }
    cmd.arg("--").arg(text).arg(".");
    cmd.current_dir(root);
    tauri_kit::session_end::spawn(&mut cmd).ok()
}

/// `rg` は、UTF-8 でないものを `bytes`（base64）で返す
fn rg_bytes(value: &serde_json::Value) -> Option<Vec<u8>> {
    match value.get("text") {
        Some(text) => Some(text.as_str()?.as_bytes().to_vec()),
        None => crate::drag_out::decode_base64(value.get("bytes")?.as_str()?),
    }
}

fn rg_path(value: &serde_json::Value) -> Option<PathBuf> {
    if let Some(text) = value.get("text") {
        return Some(PathBuf::from(text.as_str()?));
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        Some(PathBuf::from(std::ffi::OsString::from_vec(rg_bytes(value)?)))
    }
    #[cfg(not(unix))]
    None
}

pub(crate) fn parse_rg_match_line(raw: &str) -> Option<(PathBuf, GrepMatch)> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    if v.get("type")?.as_str()? != "match" {
        return None;
    }
    let data = v.get("data")?;
    let path = rg_path(data.get("path")?)?;
    let line = data.get("line_number")?.as_u64()? as usize;
    let text = shown(&rg_bytes(data.get("lines")?)?);
    Some((path, GrepMatch { line, text }))
}

/// `rg` の 1 つのファイルの分
type RgFile = (PathBuf, Vec<GrepMatch>);

/// `rg` の出力を、ファイルごとにまとめて渡す（`rg` は 1 つのファイルの分を続けて出し、最後に `end` を出す）。出力が 1 行でもあれば true
fn read_rg(out: impl Read, tx: SyncSender<RgFile>) -> bool {
    let mut any = false;
    let mut file: Option<RgFile> = None;
    for raw in BufReader::new(out).lines() {
        let Ok(raw) = raw else { break };
        any |= !raw.is_empty();
        if raw.starts_with(RG_MATCH) {
            if let Some((path, m)) = parse_rg_match_line(&raw) {
                file.get_or_insert_with(|| (path, Vec::new())).1.push(m);
            }
        } else if raw.starts_with(RG_END) && file.take().is_some_and(|done| tx.send(done).is_err()) {
            return any;
        }
    }
    // 途中で止めた `rg` は `end` を出さないので、読めた分を渡す
    if let Some(done) = file {
        let _ = tx.send(done);
    }
    any
}

/// `matches` を最初の `FIRST_LINES` 行にする。それより多かったら true
fn cut(matches: &mut Vec<GrepMatch>) -> bool {
    let more = matches.len() > FIRST_LINES;
    matches.truncate(FIRST_LINES);
    more
}

fn grep_rg(
    root: &Path,
    text: &str,
    opts: GrepOptions,
    ignore: &Ignore,
    limits: Limits,
    cancel: &AtomicBool,
    on_hits: &mut impl FnMut(Vec<GrepHit>),
) -> Option<FsResult<Outcome>> {
    let mut child = spawn_rg(root, text, opts, ignore)?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let (tx, rx) = sync_channel::<RgFile>(BATCH);
    let reader = std::thread::spawn(move || read_rg(stdout, tx));

    let started = Instant::now();
    let (mut files_hit, mut killed) = (0usize, false);
    let mut partial: Option<Partial> = None;
    let mut batch: Vec<GrepHit> = Vec::new();
    let hit_of = |(rel, mut matches): RgFile| {
        let stripped = rel.strip_prefix(".").unwrap_or(&rel);
        let p = if stripped.is_relative() { root.join(stripped) } else { stripped.to_path_buf() };
        if opts.use_ignore && ignore.skips_under(root, &p) {
            return None;
        }
        let more = cut(&mut matches);
        entry_of(&p).ok().map(|entry| GrepHit { entry, matches, more })
    };

    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Some(Err(FsError::new("aborted", "中止しました")));
        }
        if started.elapsed() > limits.max_time {
            partial = Some(Partial::Time);
            killed = true;
            break;
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(file) => {
                let Some(hit) = hit_of(file) else { continue };
                batch.push(hit);
                files_hit += 1;
                if batch.len() >= BATCH {
                    on_hits(std::mem::take(&mut batch));
                }
                if files_hit >= limits.max_hits {
                    partial = Some(Partial::Hits);
                    killed = true;
                    break;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    if killed {
        let _ = child.kill();
    }
    let status = child.wait();
    // 時間で止めたときは、読んでいる途中だったファイルの分も出す
    if partial == Some(Partial::Time) {
        batch.extend(rx.iter().filter_map(hit_of));
    }
    drop(rx);
    let any_line = reader.join().unwrap_or(false);
    // rg の exit code: 0 = 一致あり, 1 = 一致なし, 2 = エラー
    if !killed && !any_line && !matches!(status, Ok(s) if s.code() == Some(0) || s.code() == Some(1)) {
        return None;
    }
    if !batch.is_empty() {
        on_hits(batch);
    }
    Some(Ok(Outcome { partial }))
}

/// `grep_lines` の `rg` の分。`rg` が使えなければ None
fn rg_lines(path: &Path, text: &str, case_sensitive: bool, skip: usize, take: usize, stop: &dyn Fn() -> bool) -> Option<Vec<GrepMatch>> {
    let mut cmd = rg_command(case_sensitive, skip.saturating_add(take));
    cmd.arg("--").arg(text).arg(path);
    let mut child = tauri_kit::session_end::spawn(&mut cmd).ok()?;
    let (mut any, mut seen) = (false, 0usize);
    let mut out = Vec::new();
    for raw in BufReader::new(child.stdout.take()?).lines() {
        let Ok(raw) = raw else { break };
        any |= !raw.is_empty();
        if stop() {
            let _ = child.kill();
            break;
        }
        if !raw.starts_with(RG_MATCH) {
            continue;
        }
        if seen >= skip {
            out.extend(parse_rg_match_line(&raw).map(|(_, m)| m));
        }
        seen += 1;
    }
    let status = child.wait();
    (any || matches!(status, Ok(s) if s.code() == Some(0) || s.code() == Some(1))).then_some(out)
}

fn looks_binary(buf: &[u8]) -> bool {
    buf.iter().take(8192).any(|&b| b == 0)
}

/// 探す語
struct Needle {
    text: String,
    case_sensitive: bool,
}

impl Needle {
    fn new(text: &str, case_sensitive: bool) -> Self {
        Self { text: if case_sensitive { text.to_string() } else { text.to_lowercase() }, case_sensitive }
    }

    fn found_in(&self, bytes: &[u8]) -> bool {
        let line = String::from_utf8_lossy(bytes);
        if self.case_sensitive {
            line.contains(&self.text)
        } else {
            line.to_lowercase().contains(&self.text)
        }
    }

    /// 分けて読むときに、次へ重ねる長さ（境目をまたぐ一致を拾う）
    fn overlap(&self) -> usize {
        self.text.chars().count() * 4 + 4
    }
}

/// 一致する行を `found` に渡す（行の番号と、画面に出す形）。`found` が false を返すか、`stop` が true になったら、そこでやめる。
/// 行が長くても、持つのは `PIECE` と重ねる分だけ
fn scan_lines(mut r: impl BufRead, needle: &Needle, stop: &dyn Fn() -> bool, mut found: impl FnMut(usize, String) -> bool) {
    let mut buf = Vec::new();
    let mut line = 0;
    loop {
        buf.clear();
        if stop() || !matches!((&mut r).take(PIECE as u64).read_until(b'\n', &mut buf), Ok(1..)) {
            return;
        }
        line += 1;
        if buf.ends_with(b"\n") || buf.len() < PIECE {
            if needle.found_in(&buf) && !found(line, shown(&buf)) {
                return;
            }
            continue;
        }
        let head = shown(&buf);
        let mut hit = needle.found_in(&buf);
        while !buf.ends_with(b"\n") {
            if stop() {
                return;
            }
            buf.drain(..buf.len().saturating_sub(needle.overlap()));
            if !matches!((&mut r).take(PIECE as u64).read_until(b'\n', &mut buf), Ok(1..)) {
                break;
            }
            hit = hit || needle.found_in(&buf);
        }
        if hit && !found(line, head) {
            return;
        }
    }
}

/// ファイルの一致する行を、`skip` 行を飛ばして `take` 行まで。`stop` が true になったら、そこまでで返す。バイナリ・読めないものは、一致なし
fn scan_file(path: &Path, needle: &Needle, skip: usize, take: usize, stop: &dyn Fn() -> bool) -> Vec<GrepMatch> {
    let mut out = Vec::new();
    if take == 0 || !fs::metadata(path).is_ok_and(|meta| meta.is_file()) {
        return out;
    }
    let Ok(file) = File::open(path) else { return out };
    let mut r = BufReader::with_capacity(PIECE, file);
    if r.fill_buf().is_ok_and(|head| !looks_binary(head)) {
        let mut seen = 0;
        scan_lines(r, needle, stop, |line, text| {
            if seen >= skip {
                out.push(GrepMatch { line, text });
            }
            seen += 1;
            out.len() < take
        });
    }
    out
}

pub fn grep_builtin(
    root: &Path,
    text: &str,
    opts: GrepOptions,
    ignore: &Ignore,
    limits: Limits,
    cancel: &AtomicBool,
    mut on_hits: impl FnMut(Vec<GrepHit>),
) -> FsResult<Outcome> {
    let needle = text.trim();
    if needle.is_empty() {
        return Ok(Outcome { partial: None });
    }
    let needle = Needle::new(needle, opts.case_sensitive);
    fs::read_dir(root).map_err(|e| FsError::io(&e, root))?;

    let started = Instant::now();
    let late = || started.elapsed() > limits.max_time;
    let stop = || cancel.load(Ordering::Relaxed) || late();
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::from([(root.to_path_buf(), 0)]);
    let (mut hits, mut scanned) = (0usize, 0usize);
    let mut batch: Vec<GrepHit> = Vec::new();
    let mut partial: Option<Partial> = None;
    let mut skipped_depth = false;

    'walk: while let Some((dir, depth)) = queue.pop_front() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for item in rd {
            if cancel.load(Ordering::Relaxed) {
                return Err(FsError::new("aborted", "中止しました"));
            }
            if late() {
                partial = Some(Partial::Time);
                break 'walk;
            }
            let Ok(item) = item else { continue };
            scanned += 1;
            if scanned > limits.max_scanned {
                partial = Some(Partial::Scan);
                break 'walk;
            }
            let name = item.file_name().to_string_lossy().into_owned();
            if !opts.show_hidden && name.starts_with('.') {
                continue;
            }
            if opts.use_ignore && ignore.skips(&name, &item.path().to_string_lossy()) {
                continue;
            }
            let Ok(ft) = item.file_type() else { continue };
            if ft.is_dir() {
                if depth >= limits.max_depth {
                    skipped_depth = true;
                } else {
                    queue.push_back((item.path(), depth + 1));
                }
            } else if ft.is_file() {
                let mut matches = scan_file(&item.path(), &needle, 0, FIRST_LINES + 1, &stop);
                if !matches.is_empty() {
                    if let Ok(entry) = entry_of(&item.path()) {
                        let more = cut(&mut matches);
                        batch.push(GrepHit { entry, matches, more });
                        hits += 1;
                        if batch.len() >= BATCH {
                            on_hits(std::mem::take(&mut batch));
                        }
                        if hits >= limits.max_hits {
                            partial = Some(Partial::Hits);
                            break 'walk;
                        }
                    }
                }
                // ファイルの途中で時間切れになったら、ここで止める
                if late() {
                    partial = Some(Partial::Time);
                    break 'walk;
                }
            }
        }
    }
    if !batch.is_empty() {
        on_hits(batch);
    }
    if partial.is_none() && skipped_depth {
        partial = Some(Partial::Depth);
    }
    Ok(Outcome { partial })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const PLAIN: GrepOptions = GrepOptions { show_hidden: false, case_sensitive: false, use_ignore: true };

    fn builtin(root: &Path, text: &str) -> Vec<GrepHit> {
        let mut hits = Vec::new();
        let out = grep_builtin(root, text, PLAIN, &Ignore::default(), Limits::default(), &AtomicBool::new(false), |b| hits.extend(b)).unwrap();
        assert_eq!(out.partial, None);
        hits
    }

    /// `rg` が入っていなければ None
    fn with_rg(root: &Path, text: &str) -> Option<Vec<GrepHit>> {
        let mut hits = Vec::new();
        grep_rg(root, text, PLAIN, &Ignore::default(), Limits::default(), &AtomicBool::new(false), &mut |b| hits.extend(b))?.unwrap();
        Some(hits)
    }

    fn lines_of(matches: &[GrepMatch]) -> Vec<usize> {
        matches.iter().map(|m| m.line).collect()
    }

    fn page(path: &Path, text: &str, skip: usize, take: usize) -> Vec<usize> {
        lines_of(&grep_lines(path, text, false, skip, take, &AtomicBool::new(false)).unwrap())
    }

    #[test]
    fn parses_rg_json_match_line() {
        let raw = r#"{"type":"match","data":{"path":{"text":"/tmp/a.rs"},"lines":{"text":"  let foo = 1;\n"},"line_number":42,"absolute_offset":10,"submatches":[]}}"#;
        let (p, m) = parse_rg_match_line(raw).unwrap();
        assert_eq!(p, PathBuf::from("/tmp/a.rs"));
        assert_eq!(m, GrepMatch { line: 42, text: "  let foo = 1;".into() });
        assert!(parse_rg_match_line(r#"{"type":"begin","data":{}}"#).is_none());
        // UTF-8 でない行（"a\xff\n"）も落とさない
        let raw = r#"{"type":"match","data":{"path":{"text":"a"},"lines":{"bytes":"Yf8K"},"line_number":1,"absolute_offset":0,"submatches":[]}}"#;
        assert_eq!(parse_rg_match_line(raw).unwrap().1.text, "a\u{FFFD}");
    }

    #[test]
    fn builtin_grep_finds_text_and_skips_binary() {
        let tmp = tempdir().unwrap();
        fs::write(tmp.path().join("note.txt"), "hello\nTarget Line here\nbye").unwrap();
        fs::write(tmp.path().join("bin.dat"), b"\x00\x01Target\x00").unwrap();
        let sub = tmp.path().join("sub");
        fs::create_dir(&sub).unwrap();
        fs::write(sub.join("deep.md"), "another target match").unwrap();

        let hits = builtin(tmp.path(), "target");
        let names: Vec<_> = hits.iter().map(|h| h.entry.name.as_str()).collect();
        assert!(names.contains(&"note.txt"));
        assert!(names.contains(&"deep.md"));
        assert!(!names.contains(&"bin.dat"));
        let note = hits.iter().find(|h| h.entry.name == "note.txt").unwrap();
        assert_eq!(note.matches[0].line, 2);
        assert!(!note.more);
    }

    #[test]
    fn many_lines_give_the_first_ones_and_the_rest_on_request() {
        let tmp = tempdir().unwrap();
        let file = tmp.path().join("many.log");
        fs::write(&file, (1..=50).map(|i| format!("needle {i}\nother\n")).collect::<String>()).unwrap();
        fs::write(tmp.path().join("twenty.log"), "needle\n".repeat(20)).unwrap();
        let check = |hits: Vec<GrepHit>| {
            let of = |name: &str| hits.iter().find(|h| h.entry.name == name).unwrap();
            assert_eq!(lines_of(&of("many.log").matches), (0..20).map(|i| i * 2 + 1).collect::<Vec<_>>());
            assert!(of("many.log").more);
            assert_eq!(of("twenty.log").matches.len(), 20);
            assert!(!of("twenty.log").more);
        };
        check(builtin(tmp.path(), "needle"));
        if let Some(hits) = with_rg(tmp.path(), "needle") {
            check(hits);
        }
        assert_eq!(page(&file, "needle", 20, 3), vec![41, 43, 45]);
        assert_eq!(page(&file, "needle", 48, 201), vec![97, 99]);
        assert!(page(&file, "needle", 50, 201).is_empty());
        // rg が無いデバイスの読み方でも同じ
        let needle = Needle::new("needle", false);
        assert_eq!(lines_of(&scan_file(&file, &needle, 20, 3, &|| false)), vec![41, 43, 45]);
    }

    #[test]
    fn large_files_and_long_lines_are_searched_to_the_end() {
        let tmp = tempdir().unwrap();
        // 8 MiB を超えるファイルの終わり
        let large = tmp.path().join("large.txt");
        fs::write(&large, format!("{}needle at the end\n", "0123456789abcde\n".repeat(600_000))).unwrap();
        // 分けて読む境目をまたぐ一致と、そのあとの行の番号
        let long = tmp.path().join("long.txt");
        fs::write(&long, format!("{}NeeDle{}\nnext needle\n", "x".repeat(PIECE - 3), "y".repeat(3 * PIECE))).unwrap();
        let hits = builtin(tmp.path(), "needle");
        let of = |name: &str| hits.iter().find(|h| h.entry.name == name).unwrap();
        assert_eq!(lines_of(&of("large.txt").matches), vec![600_001]);
        assert_eq!(lines_of(&of("long.txt").matches), vec![1, 2]);
        assert_eq!(of("long.txt").matches[0].text.chars().count(), MAX_LINE_CHARS + 1);
    }

    #[test]
    fn lines_that_are_not_utf8_do_not_end_the_search() {
        let tmp = tempdir().unwrap();
        // Shift_JIS の行のあと
        fs::write(tmp.path().join("sjis.txt"), b"\x83e needle\nneedle after\n").unwrap();
        let hits = builtin(tmp.path(), "needle");
        assert_eq!(lines_of(&hits[0].matches), vec![1, 2]);
        if let Some(hits) = with_rg(tmp.path(), "needle") {
            assert_eq!(lines_of(&hits[0].matches), vec![1, 2]);
        }
    }

    #[test]
    fn grep_follows_dirindex_ignore_in_both_rg_and_builtin() {
        let tmp = tempdir().unwrap();
        let nm = tmp.path().join("node_modules/pkg");
        fs::create_dir_all(&nm).unwrap();
        fs::write(nm.join("index.js"), "needle here").unwrap();
        let dot = tmp.path().join(".cache");
        fs::create_dir_all(&dot).unwrap();
        fs::write(dot.join("c.txt"), "needle here").unwrap();
        let src = tmp.path().join("src");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("main.rs"), "needle here").unwrap();
        // .gitignore に載っていても、インデックスの除外対象でなければ拾う
        fs::write(tmp.path().join(".gitignore"), "ignored_by_git.txt\n").unwrap();
        fs::write(tmp.path().join("ignored_by_git.txt"), "needle here").unwrap();

        let ignore = Ignore::new(&[".*".into(), "node_modules".into()]);
        let opts = GrepOptions { show_hidden: true, case_sensitive: false, use_ignore: true };

        let mut builtin_hits = Vec::new();
        grep_builtin(tmp.path(), "needle", opts, &ignore, Limits::default(), &AtomicBool::new(false), |b| builtin_hits.extend(b)).unwrap();
        let mut builtin_names: Vec<_> = builtin_hits.into_iter().map(|h| h.entry.name).collect();
        builtin_names.sort();
        assert_eq!(builtin_names, vec!["ignored_by_git.txt", "main.rs"]);

        let mut rg_hits = Vec::new();
        if let Some(res) = grep_rg(tmp.path(), "needle", opts, &ignore, Limits::default(), &AtomicBool::new(false), &mut |b| rg_hits.extend(b)) {
            res.unwrap();
            let mut rg_names: Vec<_> = rg_hits.into_iter().map(|h| h.entry.name).collect();
            rg_names.sort();
            assert_eq!(rg_names, vec!["ignored_by_git.txt", "main.rs"]);
        }
    }
}
