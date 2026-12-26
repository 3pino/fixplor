//! ファイルのパスだけを、親フォルダごとに持つ。フォルダの数や探索範囲はこれらの上限に左右されない。

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

pub(super) const PER_DIR: usize = 4096;
#[cfg(any(test, windows, target_os = "linux"))]
pub(super) const BYTES_PER_DIR: usize = 512 * 1024;
const MAX_FILES: usize = 250_000;
const MAX_BYTES: usize = 32 * 1024 * 1024;
pub(super) const MAX_PATH_BYTES: usize = 4096;

#[derive(Clone, Default)]
pub(super) struct Files {
    // 更新時は親ごとの一覧を共有し、変更があった親だけ作り直す。
    by_parent: BTreeMap<String, Arc<Vec<String>>>,
    count: usize,
    bytes: usize,
}

impl Files {
    pub(super) fn len(&self) -> usize {
        self.count
    }

    pub(super) fn paths(&self) -> impl Iterator<Item = &String> {
        self.by_parent.values().flat_map(|items| items.iter())
    }

    fn room(&self, path: &str) -> bool {
        path.len() <= MAX_PATH_BYTES && self.count < MAX_FILES && self.bytes + path.len() <= MAX_BYTES
    }

    pub(super) fn read(&mut self, dirs: &[String], path: &str) {
        let Some(parent) = Path::new(path).parent().and_then(Path::to_str) else { return };
        if !self.room(path) || dirs.binary_search_by(|p| p.as_str().cmp(parent)).is_err() {
            return;
        }
        let items = self.by_parent.entry(parent.to_string()).or_default();
        if items.len() < PER_DIR && items.last().is_none_or(|last| last.as_str() < path) {
            Arc::make_mut(items).push(path.to_string());
            self.count += 1;
            self.bytes += path.len();
        }
    }

    #[cfg(any(test, windows, target_os = "linux"))]
    pub(super) fn replace(&mut self, parent: &Path, mut paths: Vec<String>) -> bool {
        let parent = super::names::wire(parent);
        let parent = parent.as_str();
        paths.sort_unstable();
        if self.by_parent.get(parent).is_some_and(|old| **old == paths) {
            return false;
        }
        let removed = self.remove(parent);
        paths.retain(|path| {
            if !self.room(path) {
                return false;
            }
            self.count += 1;
            self.bytes += path.len();
            true
        });
        if paths.is_empty() {
            return removed;
        }
        self.by_parent.insert(parent.to_string(), Arc::new(paths));
        true
    }

    /// `roots` の下にあるものを `old` から写す（上限まで）
    #[cfg(any(test, windows, target_os = "linux"))]
    pub(super) fn keep_under(&mut self, old: &Files, roots: &[std::path::PathBuf]) {
        for (parent, items) in &old.by_parent {
            let parent = &super::real(parent);
            if roots.iter().any(|r| parent.starts_with(r)) {
                self.replace(parent, items.to_vec());
            }
        }
    }

    #[cfg(any(test, windows, target_os = "linux"))]
    fn remove(&mut self, parent: &str) -> bool {
        let Some(old) = self.by_parent.remove(parent) else { return false };
        self.count -= old.len();
        self.bytes -= old.iter().map(String::len).sum::<usize>();
        true
    }

    #[cfg(any(test, windows, target_os = "linux"))]
    pub(super) fn prune(&mut self, dirs: &[String]) {
        self.by_parent.retain(|p, items| {
            let keep = dirs.binary_search(p).is_ok();
            if !keep {
                self.count -= items.len();
                self.bytes -= items.iter().map(String::len).sum::<usize>();
            }
            keep
        });
    }
}
