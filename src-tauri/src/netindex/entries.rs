//! The names of one place, and the walk which collects them.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::ops::Bound;

use serde::{Deserialize, Serialize};

use crate::fs::dirindex::Ignore;

/// The folder a path is in (the top is empty)
pub fn parent(path: &str) -> &str {
    path.rfind('/').map_or("", |at| &path[..at])
}

/// A name which is listed: not hidden by a dot, and one segment of a path
fn name(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\', '\0', '\r', '\n'])
}

/// Whether the exclusions name `path`. `base` is where the place is (the path of its address, or the folder of a
/// mount)
pub fn skips(ignore: &Ignore, base: &str, path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    ignore.skips(name, &format!("{}/{path}", base.trim_end_matches(['/', '\\'])))
}

/// Whether `path` is directly under `dir` (what a server answers is not trusted)
pub fn child_of(dir: &str, path: &str) -> bool {
    match dir {
        "" => name(path),
        _ => path.strip_prefix(dir).and_then(|rest| rest.strip_prefix('/')).is_some_and(name),
    }
}

/// What the listing of each folder looked like (names, sizes, times): a folder which looks like one above it is
/// that folder again, reached through a link
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Stamps(HashMap<String, u64>);

impl Stamps {
    /// false: `dir` is such a folder, and is not to be entered. An empty one is not taken for one
    pub fn enter(&mut self, dir: &str, stamp: u64, empty: bool) -> bool {
        let mut up = dir;
        while !up.is_empty() {
            up = parent(up);
            if self.0.get(up) == Some(&stamp) && !empty {
                return false;
            }
        }
        self.0.insert(dir.to_string(), stamp);
        true
    }
}

/// Folders and files, as paths inside the place (no `/` at the start or the end)
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entries {
    pub dirs: BTreeSet<String>,
    pub files: BTreeSet<String>,
}

fn below<'a>(set: &'a BTreeSet<String>, dir: &str) -> impl Iterator<Item = &'a String> {
    let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
    set.range::<str, _>((Bound::Included(prefix.as_str()), Bound::Unbounded)).take_while(move |path| path.starts_with(&prefix))
}

impl Entries {
    pub fn is_empty(&self) -> bool {
        self.dirs.is_empty() && self.files.is_empty()
    }

    /// The lines of the server's lists: one path each, a folder ends with `/`
    pub fn parse(text: &str) -> Self {
        let mut entries = Self::default();
        for line in text.lines() {
            let (path, dir) = match line.strip_suffix('/') {
                Some(path) => (path, true),
                None => (line, false),
            };
            if !path.split('/').all(name) {
                continue;
            }
            let set = if dir { &mut entries.dirs } else { &mut entries.files };
            set.insert(path.to_string());
        }
        entries
    }

    pub fn write(&self, out: &mut String) {
        for dir in &self.dirs {
            out.push_str(dir);
            out.push_str("/\n");
        }
        for file in &self.files {
            out.push_str(file);
            out.push('\n');
        }
    }

    /// What is in the folder `dir`, by paths relative to it
    pub fn under(mut self, dir: &str) -> Self {
        if dir.is_empty() {
            return self;
        }
        let cut = |set: &mut BTreeSet<String>| {
            *set = below(set, dir).map(|path| path[dir.len() + 1..].to_string()).collect();
        };
        cut(&mut self.dirs);
        cut(&mut self.files);
        self
    }

    /// Without what the exclusions name, and what is below it. `base` is where the place is, for the exclusions
    /// which are paths
    pub fn retain_wanted(&mut self, ignore: &Ignore, base: &str) {
        let mut skipped: Vec<String> = Vec::new();
        // a folder comes before what is in it
        self.dirs.retain(|dir| {
            let up = parent(dir);
            let gone = skipped.iter().any(|s| s == up) || skips(ignore, base, dir);
            if gone {
                skipped.push(dir.clone());
            }
            !gone
        });
        self.files.retain(|file| {
            let up = parent(file);
            !skipped.iter().any(|s| s == up) && !skips(ignore, base, file)
        });
    }

    pub fn remove_below(&mut self, dir: &str) {
        for set in [&mut self.dirs, &mut self.files] {
            let gone: Vec<String> = below(set, dir).cloned().collect();
            for path in gone {
                set.remove(&path);
            }
        }
    }

    /// The folder `dir` (one of the list's, or the top) holds these now: what was there and is not, goes with what is
    /// below it. Whether anything changed
    pub fn set_children(&mut self, dir: &str, dirs: &[String], files: &[String]) -> bool {
        let listed = |paths: &[String]| paths.iter().filter(|path| child_of(dir, path)).cloned().collect::<BTreeSet<_>>();
        let held = |set: &BTreeSet<String>| below(set, dir).filter(|path| parent(path) == dir).cloned().collect::<BTreeSet<_>>();
        let (new_dirs, new_files) = (listed(dirs), listed(files));
        let (old_dirs, old_files) = (held(&self.dirs), held(&self.files));
        if old_dirs == new_dirs && old_files == new_files {
            return false;
        }
        for gone in old_dirs.difference(&new_dirs) {
            self.dirs.remove(gone);
            self.remove_below(gone);
        }
        for gone in old_files.difference(&new_files) {
            self.files.remove(gone);
        }
        self.dirs.extend(new_dirs);
        self.files.extend(new_files);
        true
    }
}

/// One walk of a place, folder by folder from the top. It can be saved and gone on with later
#[derive(Debug, Serialize, Deserialize)]
pub struct Walk {
    /// When it began (ms since the epoch): the age of what it finds is counted from here
    pub started: u64,
    todo: VecDeque<String>,
    /// Folders whose listing tells what is in them (also those which may not be read)
    listed: HashSet<String>,
    /// Folders which a listing named
    seen: HashSet<String>,
    #[serde(default)]
    stamps: Stamps,
    /// How many folders were asked for
    pub asked: usize,
    pub found: Entries,
    /// Some folder could not be listed for now
    pub failed: bool,
    /// The device's limit of folders or time left something out
    pub cut: bool,
}

impl Walk {
    pub fn new(started: u64) -> Self {
        Self {
            started,
            todo: VecDeque::from([String::new()]),
            listed: HashSet::new(),
            seen: HashSet::new(),
            stamps: Stamps::default(),
            asked: 0,
            found: Entries::default(),
            failed: false,
            cut: false,
        }
    }

    pub fn done(&self) -> bool {
        self.todo.is_empty()
    }

    pub fn next_dir(&mut self) -> Option<String> {
        let dir = self.todo.pop_front()?;
        self.asked += 1;
        Some(dir)
    }

    /// The listing of `dir` did not come: it is asked for first when the walk goes on
    pub fn back(&mut self, dir: String) {
        self.asked = self.asked.saturating_sub(1);
        self.todo.push_front(dir);
    }

    /// `dir` was listed. Only listed folders are offered: what may not be read is not guessed at. `stamp` tells
    /// what the listing looked like. Whether what is in it was taken (not when it is a folder above it again)
    pub fn add(&mut self, dir: &str, dirs: &[String], files: &[String], stamp: u64) -> bool {
        if !dir.is_empty() {
            self.found.dirs.insert(dir.to_string());
        }
        self.listed.insert(dir.to_string());
        if !self.stamps.enter(dir, stamp, dirs.is_empty() && files.is_empty()) {
            return false;
        }
        self.found.files.extend(files.iter().filter(|path| child_of(dir, path)).cloned());
        for child in dirs.iter().filter(|path| child_of(dir, path)) {
            if self.seen.insert(child.clone()) {
                self.todo.push_back(child.clone());
            }
        }
        true
    }

    /// `dir` may not be read, or is gone: nothing is in it
    pub fn refused(&mut self, dir: &str) {
        self.listed.insert(dir.to_string());
    }

    /// What the walk found, with what it did not look at kept from `old`
    pub fn finish(&self, old: &Entries) -> Entries {
        let mut out = self.found.clone();
        // a folder comes before what is in it
        for dir in &old.dirs {
            let up = parent(dir);
            let kept = if self.listed.contains(up) {
                // its folder says it is there, and it was not looked at itself
                self.seen.contains(dir) && !self.listed.contains(dir)
            } else {
                up.is_empty() || out.dirs.contains(up)
            };
            if kept {
                out.dirs.insert(dir.clone());
            }
        }
        for file in &old.files {
            let up = parent(file);
            if !self.listed.contains(up) && (up.is_empty() || out.dirs.contains(up)) {
                out.files.insert(file.clone());
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(paths: &[&str]) -> Vec<String> {
        paths.iter().map(|p| p.to_string()).collect()
    }

    fn entries(dirs: &[&str], files: &[&str]) -> Entries {
        Entries { dirs: list(dirs).into_iter().collect(), files: list(files).into_iter().collect() }
    }

    #[test]
    fn the_lines_of_a_list() {
        let read = Entries::parse("a/\na/b.txt\n.x\na/../c\n\nd\ne\\f\n");
        assert_eq!(read, entries(&["a"], &["a/b.txt", "d"]));
        let mut text = String::new();
        read.write(&mut text);
        assert_eq!(text, "a/\na/b.txt\nd\n");
        assert_eq!(entries(&["a", "a/b", "ab"], &["a/f", "ab/f", "g"]).under("a"), entries(&["b"], &["f"]));
    }

    #[test]
    fn the_folder_which_was_opened_replaces_its_children() {
        let mut kept = entries(&["a", "a/old", "a/stays", "ab"], &["a/gone", "a/old/x", "a/stays/y", "ab/z"]);
        assert!(kept.set_children("a", &list(&["a/new", "a/stays", "elsewhere"]), &list(&["a/file", ".hidden"])));
        assert_eq!(kept, entries(&["a", "a/new", "a/stays", "ab"], &["a/file", "a/stays/y", "ab/z"]));
        assert!(!kept.set_children("a", &list(&["a/new", "a/stays"]), &list(&["a/file"])));
        assert!(kept.set_children("", &list(&["a"]), &[]));
        assert!(!kept.files.contains("ab/z") && kept.files.contains("a/file"));
    }

    #[test]
    fn what_a_walk_did_not_look_at_stays() {
        let old = entries(&["gone", "seen", "seen/inner", "denied"], &["gone/f", "seen/f", "seen/inner/f", "denied/f", "top"]);
        let mut walk = Walk::new(1);
        assert_eq!(walk.next_dir().unwrap(), "");
        walk.add("", &list(&["seen", "denied"]), &[], 1);
        assert_eq!(walk.next_dir().unwrap(), "seen");
        assert_eq!(walk.next_dir().unwrap(), "denied");
        walk.refused("denied");
        // `seen` was not listed: what was known of it stays. The others are told by their folders
        assert_eq!(walk.finish(&old), entries(&["seen", "seen/inner"], &["seen/f", "seen/inner/f"]));
    }

    #[test]
    fn a_walk_goes_as_deep_as_the_folders_go() {
        let mut walk = Walk::new(1);
        let mut dir = String::new();
        walk.next_dir();
        for level in 0..100u64 {
            let child = if dir.is_empty() { format!("{level}") } else { format!("{dir}/{level}") };
            assert!(walk.add(&dir, std::slice::from_ref(&child), &[], level));
            dir = child;
            assert_eq!(walk.next_dir().as_deref(), Some(dir.as_str()));
        }
    }

    #[test]
    fn a_walk_does_not_go_round_a_link_to_a_folder_above() {
        let mut walk = Walk::new(1);
        walk.next_dir();
        assert!(walk.add("", &list(&["a"]), &list(&["top"]), 1));
        assert_eq!(walk.next_dir().as_deref(), Some("a"));
        assert!(walk.add("a", &list(&["a/back"]), &[], 2));
        assert_eq!(walk.next_dir().as_deref(), Some("a/back"));
        // the same listing as the top: it is the top again
        assert!(!walk.add("a/back", &list(&["a/back/a"]), &list(&["a/back/top"]), 1));
        assert!(walk.done());
        assert_eq!(walk.finish(&Entries::default()), entries(&["a", "a/back"], &["top"]));
    }

    #[test]
    fn the_exclusions_take_folders_with_what_is_in_them() {
        let ignore = Ignore::new(&list(&["node_modules", "/srv/proc"]));
        let mut kept = entries(&["a", "a/node_modules", "a/node_modules/x", "proc"], &["a/f", "a/node_modules/x/f", "proc/1"]);
        kept.retain_wanted(&ignore, "/srv/");
        assert_eq!(kept, entries(&["a"], &["a/f"]));
        assert!(!skips(&ignore, "/home/u", "proc"));
    }
}
