//! ファイルの中身の全文検索（ripgrep `rg` があれば使い、無ければ自前で読む）。
//! 見つかった行を少しずつ（`on_hits`）流し、`cancel` で止められる。

use super::dirindex::Ignore;
use super::entry::{entry_of, Entry};
use super::error::{FsError, FsResult};
use super::search::{Limits, Outcome, Partial};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::time::{Duration, Instant};

const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_MATCHES_PER_FILE: usize = 20;
const MAX_LINE_CHARS: usize = 240;
const BATCH: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GrepMatch {
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GrepHit {
    pub entry: Entry,
    pub matches: Vec<GrepMatch>,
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

fn spawn_rg(root: &Path, text: &str, opts: GrepOptions, ignore: &Ignore) -> Option<Child> {
    let mut cmd = Command::new("rg");
    cmd.args(["--json", "--fixed-strings", "--no-messages", "--no-ignore"]);
    cmd.arg(if opts.case_sensitive { "--case-sensitive" } else { "--ignore-case" });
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
    cmd.args(["--max-count", &MAX_MATCHES_PER_FILE.to_string()]);
    cmd.arg("--").arg(text).arg(".");
    cmd.current_dir(root);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.spawn().ok()
}

/// `rg` は、UTF-8 でないパスを `bytes`（base64）で返す
fn rg_path(value: &serde_json::Value) -> Option<PathBuf> {
    if let Some(text) = value.get("text") {
        return Some(PathBuf::from(text.as_str()?));
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        let bytes = crate::drag_out::decode_base64(value.get("bytes")?.as_str()?)?;
        Some(PathBuf::from(std::ffi::OsString::from_vec(bytes)))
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
    let text = data.get("lines")?.get("text")?.as_str().unwrap_or("");
    Some((
        path,
        GrepMatch {
            line,
            text: trim_line(text),
        },
    ))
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
    let (tx, rx) = channel::<String>();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            match line {
                Ok(s) if !s.is_empty() => {
                    if tx.send(s).is_err() {
                        break;
                    }
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
    });

    let started = Instant::now();
    let (mut files_hit, mut killed, mut any_line) = (0usize, false, false);
    let mut partial: Option<Partial> = None;
    let mut grouped: HashMap<PathBuf, Vec<GrepMatch>> = HashMap::new();
    let mut order: Vec<PathBuf> = Vec::new();

    let flush_batch = |order: &mut Vec<PathBuf>,
                       grouped: &mut HashMap<PathBuf, Vec<GrepMatch>>,
                       on_hits: &mut dyn FnMut(Vec<GrepHit>)| {
        let mut batch = Vec::new();
        for p in order.drain(..) {
            if let Some(matches) = grouped.remove(&p) {
                if let Ok(entry) = entry_of(&p) {
                    batch.push(GrepHit { entry, matches });
                }
            }
        }
        if !batch.is_empty() {
            on_hits(batch);
        }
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
            Ok(raw) => {
                any_line = true;
                let Some((rel, m)) = parse_rg_match_line(&raw) else {
                    continue;
                };
                let stripped = rel.strip_prefix(".").unwrap_or(&rel);
                let p = if stripped.is_relative() { root.join(stripped) } else { stripped.to_path_buf() };
                if opts.use_ignore && ignore.skips_under(root, &p) {
                    continue;
                }
                if !grouped.contains_key(&p) {
                    files_hit += 1;
                    order.push(p.clone());
                }
                let list = grouped.entry(p).or_default();
                if list.len() < MAX_MATCHES_PER_FILE {
                    list.push(m);
                }
                if order.len() >= BATCH {
                    // 最後のファイルはまだ行が続く可能性があるので 1 つ残す
                    let last = order.pop();
                    flush_batch(&mut order, &mut grouped, on_hits);
                    if let Some(l) = last {
                        order.push(l);
                    }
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
    // rg の exit code: 0 = 一致あり, 1 = 一致なし, 2 = エラー
    if !killed && !any_line && !matches!(status, Ok(s) if s.code() == Some(0) || s.code() == Some(1)) {
        return None;
    }
    flush_batch(&mut order, &mut grouped, on_hits);
    Some(Ok(Outcome { partial }))
}

fn looks_binary(buf: &[u8]) -> bool {
    buf.iter().take(8192).any(|&b| b == 0)
}

fn scan_file_lines(path: &Path, needle: &str, needle_lower: &str, case_sensitive: bool) -> Vec<GrepMatch> {
    let Ok(meta) = fs::metadata(path) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return Vec::new();
    }
    let Ok(mut f) = File::open(path) else {
        return Vec::new();
    };
    let mut head = [0u8; 8192];
    let Ok(n) = f.read(&mut head) else {
        return Vec::new();
    };
    if looks_binary(&head[..n]) {
        return Vec::new();
    }
    // 先頭から読み直す
    let Ok(f) = File::open(path) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (idx, line) in BufReader::new(f).lines().enumerate() {
        let Ok(line) = line else { break };
        let matched = if case_sensitive {
            line.contains(needle)
        } else {
            line.to_lowercase().contains(needle_lower)
        };
        if matched {
            out.push(GrepMatch {
                line: idx + 1,
                text: trim_line(&line),
            });
            if out.len() >= MAX_MATCHES_PER_FILE {
                break;
            }
        }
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
    let needle_lower = needle.to_lowercase();
    fs::read_dir(root).map_err(|e| FsError::io(&e, root))?;

    let started = Instant::now();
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
            if started.elapsed() > limits.max_time {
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
                let matches = scan_file_lines(&item.path(), needle, &needle_lower, opts.case_sensitive);
                if !matches.is_empty() {
                    if let Ok(entry) = entry_of(&item.path()) {
                        batch.push(GrepHit { entry, matches });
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

    #[test]
    fn parses_rg_json_match_line() {
        let raw = r#"{"type":"match","data":{"path":{"text":"/tmp/a.rs"},"lines":{"text":"  let foo = 1;\n"},"line_number":42,"absolute_offset":10,"submatches":[]}}"#;
        let (p, m) = parse_rg_match_line(raw).unwrap();
        assert_eq!(p, PathBuf::from("/tmp/a.rs"));
        assert_eq!(m, GrepMatch { line: 42, text: "  let foo = 1;".into() });
        assert!(parse_rg_match_line(r#"{"type":"begin","data":{}}"#).is_none());
    }

    #[test]
    fn builtin_grep_finds_text_and_skips_binary() {
        let tmp = tempdir().unwrap();
        fs::write(tmp.path().join("note.txt"), "hello\nTarget Line here\nbye").unwrap();
        fs::write(tmp.path().join("bin.dat"), b"\x00\x01Target\x00").unwrap();
        let sub = tmp.path().join("sub");
        fs::create_dir(&sub).unwrap();
        fs::write(sub.join("deep.md"), "another target match").unwrap();

        let mut hits = Vec::new();
        let out = grep_builtin(
            tmp.path(),
            "target",
            GrepOptions {
                show_hidden: false,
                case_sensitive: false,
                use_ignore: true,
            },
            &Ignore::default(),
            Limits::default(),
            &AtomicBool::new(false),
            |b| hits.extend(b),
        )
        .unwrap();
        assert_eq!(out.partial, None);
        let names: Vec<_> = hits.iter().map(|h| h.entry.name.as_str()).collect();
        assert!(names.contains(&"note.txt"));
        assert!(names.contains(&"deep.md"));
        assert!(!names.contains(&"bin.dat"));
        let note = hits.iter().find(|h| h.entry.name == "note.txt").unwrap();
        assert_eq!(note.matches[0].line, 2);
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
