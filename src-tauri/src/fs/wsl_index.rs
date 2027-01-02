//! The files inside WSL distributions, for the jump search (Windows). Walking `\\wsl$` is slow, and merely reading it
//! starts a stopped distribution, so the listing is made inside, by `find`, and only in distributions which already
//! run. Nothing is installed or set up in them.
//!
//! Changes are not reported from inside, so a distribution is listed again when it is asked about and its listing is
//! older than `FRESH`.

#[cfg(any(windows, test))]
use super::dirindex::Ignore;
use super::dirindex::{clean_ignore, DirIndex};
use std::collections::HashMap;
#[cfg(any(windows, test))]
use std::collections::{BTreeMap, HashSet};
#[cfg(any(windows, test))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(any(windows, test))]
use std::time::Duration;
use std::time::Instant;

/// As for network places. Far longer than the seconds after which an idle distribution stops, so listing does not keep
/// one running
#[cfg(any(windows, test))]
const FRESH: Duration = Duration::from_secs(5 * 60);

/// How the distributions are reached
#[cfg(any(windows, test))]
trait Distros {
    fn installed(&self) -> Option<Vec<String>>;
    fn running(&self) -> Option<Vec<String>>;
    /// The output of `script`, run by `sh` inside the distribution
    fn run(&self, distro: &str, script: &str) -> Option<Vec<u8>>;
}

#[cfg_attr(not(windows), allow(dead_code))]
pub struct WslIndex {
    /// What was listed, of all distributions, with the paths of the drive list (`\\wsl$\<name>\…`)
    pub(super) index: DirIndex,
    /// When each distribution was listed in this run
    listed: Mutex<HashMap<String, Instant>>,
    refreshing: AtomicBool,
    /// A distribution of which nothing is known is being listed
    first: AtomicBool,
}

impl WslIndex {
    /// Starts with what an earlier run saved to `file`
    pub fn load(file: Option<PathBuf>) -> Self {
        Self { index: DirIndex::load(file), listed: Mutex::default(), refreshing: AtomicBool::new(false), first: AtomicBool::new(false) }
    }

    /// The exclusions of the local index apply here too
    pub fn configure(&self, ignore: &[String]) {
        if clean_ignore(ignore) != self.index.ignore_patterns() {
            self.index.configure(ignore);
            self.forget_listed();
        }
    }

    /// The next `refresh` lists every running distribution, however new its listing is
    pub fn forget_listed(&self) {
        self.listed.lock().unwrap().clear();
    }

    pub(super) fn first_listing(&self) -> bool {
        self.first.load(Ordering::Relaxed)
    }

    /// Lists, in the background, the running distributions whose listing is old. Returns at once; no stopped
    /// distribution is started
    pub fn refresh(self: &Arc<Self>) {
        #[cfg(windows)]
        if !self.refreshing.swap(true, Ordering::SeqCst) {
            let wsl = self.clone();
            std::thread::spawn(move || {
                wsl.update(&Wsl);
                wsl.refreshing.store(false, Ordering::SeqCst);
            });
        }
    }

    #[cfg(any(windows, test))]
    fn update(&self, wsl: &impl Distros) {
        let Some(running) = wsl.running() else { return };
        if let Some(installed) = wsl.installed() {
            self.index.retain_roots(&installed.iter().map(|d| root_of(d)).collect::<Vec<_>>());
            self.listed.lock().unwrap().retain(|d, _| installed.contains(d));
        }
        let ignore = Ignore::new(&self.index.ignore_patterns());
        let script = script("/", &ignore);
        for distro in running {
            if self.listed.lock().unwrap().get(&distro).is_some_and(|at| at.elapsed() < FRESH) {
                continue;
            }
            let root = root_of(&distro);
            self.first.store(!self.index.has_root(Path::new(&root)), Ordering::Relaxed);
            // one which failed or was cut off leaves what is known
            if let Some((folders, files)) = wsl.run(&distro, &script).and_then(|out| parse(&out, &root, &ignore)) {
                self.index.replace_root(&root, folders, files);
            }
            self.listed.lock().unwrap().insert(distro, Instant::now());
        }
        self.first.store(false, Ordering::Relaxed);
    }
}

#[cfg(windows)]
struct Wsl;

#[cfg(windows)]
impl Distros for Wsl {
    fn installed(&self) -> Option<Vec<String>> {
        super::places::wsl_list(&[])
    }

    fn running(&self) -> Option<Vec<String>> {
        super::places::wsl_list(&["--running"])
    }

    fn run(&self, distro: &str, script: &str) -> Option<Vec<u8>> {
        use std::io::Write;
        use std::process::Stdio;
        // The script goes through standard input, which `wsl.exe` does not reinterpret as it does arguments.
        // Errors are of folders the user may not read
        let mut command = super::places::wsl_command();
        command.args(["-d", distro, "--exec", "/bin/sh", "-s"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = tauri_kit::session_end::spawn(&mut command).ok()?;
        child.stdin.take()?.write_all(script.as_bytes()).ok()?;
        Some(child.wait_with_output().ok()?.stdout)
    }
}

#[cfg(any(windows, test))]
fn root_of(distro: &str) -> String {
    format!(r"\\wsl$\{distro}")
}

/// Lists every folder and then everything else below `top`, each list NUL separated and ended by an empty entry. It
/// stays on one file system (`-xdev`: not the Windows drives mounted inside, nor `/proc`), and does not enter what is
/// excluded by name. Only options which BusyBox knows too
#[cfg(any(windows, test))]
fn script(top: &str, ignore: &Ignore) -> String {
    let quoted = |s: &str| s.replace('\'', r"'\''");
    let names: Vec<String> = ignore.names().iter().map(|p| format!("-name '{}'", quoted(&p.replace('[', r"\[")))).collect();
    let skip = if names.is_empty() { String::new() } else { format!(r"\( {} \) -prune -o ", names.join(" -o ")) };
    let top = quoted(top);
    format!("find '{top}' -xdev {skip}-type d -print0\nprintf '\\0'\nfind '{top}' -xdev {skip}! -type d -print0\nprintf '\\0'\n")
}

/// The folders, and the names in each folder, in the form of Windows
#[cfg(any(windows, test))]
type Listing = (Vec<String>, BTreeMap<String, Vec<String>>);

/// Reads the output of `script` from `/`. `None`: it was cut off, or nothing was listed
#[cfg(any(windows, test))]
fn parse(out: &[u8], root: &str, ignore: &Ignore) -> Option<Listing> {
    let mut entries = out.strip_suffix(b"\0\0")?.split(|b| *b == 0);
    // the folders taken, as Linux paths: what is below an excluded one is left out with it
    let mut taken: HashSet<&str> = HashSet::new();
    let split = |path: &str| path.rfind('/').map(|at| (at.max(1), at + 1));
    let mut folders = Vec::new();
    loop {
        let entry = entries.next()?;
        if entry.is_empty() {
            break;
        }
        // a name which is not UTF-8 cannot be opened from Windows
        let Ok(path) = std::str::from_utf8(entry) else { continue };
        if path != "/" {
            let Some((parent, name)) = split(path) else { continue };
            if !taken.contains(&path[..parent]) || ignore.skips(&path[name..], path) {
                continue;
            }
        }
        taken.insert(path);
        folders.push(windows_path(root, path));
    }
    if !taken.contains("/") {
        return None;
    }
    let mut files: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for path in entries.filter_map(|e| std::str::from_utf8(e).ok()) {
        let Some((parent, name)) = split(path) else { continue };
        if taken.contains(&path[..parent]) && !ignore.skips(&path[name..], path) {
            files.entry(windows_path(root, &path[..parent])).or_default().push(windows_name(&path[name..]));
        }
    }
    Some((folders, files))
}

#[cfg(any(windows, test))]
fn windows_path(root: &str, linux: &str) -> String {
    let mut out = root.to_string();
    for part in linux.split('/').filter(|p| !p.is_empty()) {
        out.push('\\');
        out.push_str(&windows_name(part));
    }
    out
}

/// A name as `\\wsl$` shows it: characters which Windows does not allow are moved to the private use area
#[cfg(any(windows, test))]
fn windows_name(name: &str) -> String {
    name.chars()
        .map(|c| match c {
            '\u{1}'..='\u{1f}' | '"' | '*' | ':' | '<' | '>' | '?' | '\\' | '|' => char::from_u32(0xF000 + u32::from(c)).unwrap_or(c),
            c => c,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs::jump::{self, Request};
    use std::cell::RefCell;

    fn listing(folders: &[&str], files: &[&str]) -> Vec<u8> {
        let mut out = Vec::new();
        for part in [folders, files] {
            for path in part {
                out.extend_from_slice(path.as_bytes());
                out.push(0);
            }
            out.push(0);
        }
        out
    }

    fn ignore() -> Ignore {
        Ignore::new(&crate::fs::dirindex::default_ignore())
    }

    #[test]
    fn a_listing_is_read_as_windows_paths_without_what_is_excluded() {
        let out = listing(&["/", "/home", "/home/u", "/proc", "/proc/1", "/home/u/Node_Modules", "/home/u/a:b"], &["/top", "/home/u/q?.txt", "/proc/version", "/home/u/a:b/x", "/home/u/Node_Modules/m.js"]);
        let (folders, files) = parse(&out, r"\\wsl$\u", &ignore()).unwrap();
        // the exclusions follow the case rules of this system, which `find` does not
        let modules = if cfg!(windows) { vec![] } else { vec![r"\\wsl$\u\home\u\Node_Modules".to_string()] };
        let mut expected = vec![r"\\wsl$\u".to_string(), r"\\wsl$\u\home".into(), r"\\wsl$\u\home\u".into()];
        expected.extend(modules);
        expected.push("\\\\wsl$\\u\\home\\u\\a\u{f03a}b".into());
        assert_eq!(folders, expected);
        assert_eq!(files[r"\\wsl$\u"], ["top"]);
        assert_eq!(files[r"\\wsl$\u\home\u"], ["q\u{f03f}.txt"]);
        assert_eq!(files["\\\\wsl$\\u\\home\\u\\a\u{f03a}b"], ["x"]);
        assert_eq!(files.len(), if cfg!(windows) { 3 } else { 4 });
    }

    #[test]
    fn a_listing_which_is_cut_off_or_empty_is_refused() {
        let whole = listing(&["/", "/home"], &["/home/a"]);
        assert!(parse(&whole, "r", &ignore()).is_some());
        for end in 0..whole.len() {
            assert!(parse(&whole[..end], "r", &ignore()).is_none(), "cut at {end}");
        }
        // `find` missing: only the marks
        assert!(parse(b"\0\0", "r", &ignore()).is_none());
        assert!(parse(&listing(&["/"], &[]), "r", &ignore()).is_some());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_script_lists_folders_then_files_and_does_not_enter_excluded_names() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let t = tempfile::tempdir().unwrap();
        let top = t.path().join("it's here");
        for dir in ["a", ".hidden/x", "node_modules/y", "[z]"] {
            std::fs::create_dir_all(top.join(dir)).unwrap();
        }
        for file in ["a/f.txt", ".hidden/x/h", "node_modules/y/m", "[z]/in", "z"] {
            std::fs::write(top.join(file), "").unwrap();
        }
        let top = top.to_str().unwrap();
        let mut ignored = crate::fs::dirindex::default_ignore();
        ignored.push("[z]".into());
        let mut sh = Command::new("sh").arg("-s").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        sh.stdin.take().unwrap().write_all(script(top, &Ignore::new(&ignored)).as_bytes()).unwrap();
        let out = String::from_utf8(sh.wait_with_output().unwrap().stdout).unwrap();
        let (folders, files) = out.strip_suffix("\0\0").unwrap().split_once("\0\0").unwrap();
        let sorted = |list: &str| {
            let mut list: Vec<String> = list.split('\0').map(|p| p.strip_prefix(top).unwrap().to_string()).collect();
            list.sort();
            list
        };
        assert_eq!(sorted(folders), ["", "/a"]);
        assert_eq!(sorted(files), ["/a/f.txt", "/z"]);
    }

    #[derive(Default)]
    struct Fake {
        installed: Vec<&'static str>,
        running: Vec<&'static str>,
        output: Vec<u8>,
        ran: RefCell<Vec<String>>,
    }

    impl Distros for Fake {
        fn installed(&self) -> Option<Vec<String>> {
            Some(self.installed.iter().map(|s| s.to_string()).collect())
        }
        fn running(&self) -> Option<Vec<String>> {
            Some(self.running.iter().map(|s| s.to_string()).collect())
        }
        fn run(&self, distro: &str, _: &str) -> Option<Vec<u8>> {
            self.ran.borrow_mut().push(distro.to_string());
            Some(self.output.clone())
        }
    }

    fn found(wsl: &WslIndex, words: &[&str]) -> Vec<String> {
        let local = DirIndex::load(None);
        let req = Request { words: words.iter().map(|w| w.to_string()).collect(), items: Vec::new(), anchors: Vec::new(), local: "local".into(), index: true, dirs_only: false, exclude: Vec::new(), limit: 100 };
        jump::search_with(&local, Some(wsl), &req, &AtomicBool::new(false)).hits.into_iter().map(|h| h.path.replace('/', "\\")).collect()
    }

    #[test]
    fn only_running_distributions_are_listed_and_what_is_known_of_the_others_stays() {
        let wsl = WslIndex::load(None);
        let mut fake = Fake { installed: vec!["Ubuntu", "Ubuntu-24.04"], running: vec!["Ubuntu"], output: listing(&["/", "/home"], &["/home/note.txt"]), ..Default::default() };
        wsl.update(&fake);
        assert_eq!(*fake.ran.borrow(), ["Ubuntu"]);
        // typed as the screen shows it too
        assert_eq!(found(&wsl, &[r"wsl.localhost\ubuntu", "note"]), [r"\\wsl$\Ubuntu\home\note.txt"]);
        // not again while fresh; another one which starts is listed
        fake.running = vec!["Ubuntu", "Ubuntu-24.04"];
        wsl.update(&fake);
        assert_eq!(*fake.ran.borrow(), ["Ubuntu", "Ubuntu-24.04"]);
        assert_eq!(found(&wsl, &["note.txt"]).len(), 2);
        // stopped: still searched. A listing which fails changes nothing
        fake.running = vec!["Ubuntu"];
        fake.output = Vec::new();
        wsl.forget_listed();
        wsl.update(&fake);
        assert_eq!(found(&wsl, &["note.txt"]).len(), 2);
        // removed: forgotten, also with a name which begins like another
        fake.installed = vec!["Ubuntu-24.04"];
        fake.running = Vec::new();
        wsl.update(&fake);
        assert_eq!(found(&wsl, &["note.txt"]), [r"\\wsl$\Ubuntu-24.04\home\note.txt"]);
    }

    #[test]
    fn a_new_listing_takes_the_place_of_the_one_before() {
        let wsl = WslIndex::load(None);
        let mut fake = Fake { installed: vec!["d"], running: vec!["d"], output: listing(&["/", "/old"], &["/old/gone.txt", "/kept.txt"]), ..Default::default() };
        wsl.update(&fake);
        fake.output = listing(&["/"], &["/kept.txt"]);
        wsl.configure(&["*.bak".to_string()]);
        wsl.update(&fake);
        assert_eq!(found(&wsl, &["txt"]), [r"\\wsl$\d\kept.txt"]);
        assert!(found(&wsl, &["old"]).is_empty());
    }
}
