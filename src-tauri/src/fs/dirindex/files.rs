//! ファイルの名前を、親フォルダごとに持つ。件数の上限は無い。
//! 1 つのフォルダの名前は 1 本の文字列につなぎ、親のパスも 1 回のみ持つ（ファイルごとの確保をしないので、数百万件でもメモリが小さい）。

use std::collections::BTreeMap;
#[cfg(any(test, windows, target_os = "linux"))]
use std::path::Path;
use std::sync::Arc;

/// 名前の区切り（ファイルの名前に入らない文字）
pub(super) const SEP: char = '/';

#[derive(Clone, Default)]
pub(super) struct Files {
    // 親フォルダ → 直下の名前を `SEP` でつないだもの。更新時は、変更があった親だけ作り直す。
    by_parent: BTreeMap<String, Arc<str>>,
    count: usize,
}

fn count_of(names: &str) -> usize {
    names.split(SEP).count()
}

impl Files {
    pub(super) fn len(&self) -> usize {
        self.count
    }

    /// (親フォルダ, 直下の名前を `SEP` でつないだもの)
    pub(super) fn folders(&self) -> impl Iterator<Item = (&str, &str)> {
        self.by_parent.iter().map(|(parent, names)| (parent.as_str(), &**names))
    }

    #[cfg(test)]
    pub(super) fn paths(&self) -> impl Iterator<Item = String> + '_ {
        self.folders().flat_map(|(parent, names)| names.split(SEP).map(move |name| join(parent, name)))
    }

    fn insert(&mut self, parent: &str, names: Arc<str>) {
        self.count += count_of(&names);
        if let Some(old) = self.by_parent.insert(parent.to_string(), names) {
            self.count -= count_of(&old);
        }
    }

    /// 保存から読んだ、1 つのフォルダの分。インデックスに無いフォルダの分は捨てる
    pub(super) fn read(&mut self, dirs: &[String], parent: &str, names: &str) {
        if !names.is_empty() && dirs.binary_search_by(|p| p.as_str().cmp(parent)).is_ok() {
            self.insert(parent, names.into());
        }
    }

    /// `parent` の直下の名前を入れ替える。変わったら true
    #[cfg(any(test, windows, target_os = "linux"))]
    pub(super) fn replace(&mut self, parent: &Path, mut list: Vec<String>) -> bool {
        let parent = super::names::wire(parent);
        let parent = parent.as_str();
        if list.is_empty() {
            return self.remove(parent);
        }
        list.sort_unstable();
        let joined = list.join("/");
        if self.by_parent.get(parent).is_some_and(|old| **old == *joined) {
            return false;
        }
        self.insert(parent, joined.into());
        true
    }

    /// Copies from `old` what is at or below `unread` and was not read this time
    #[cfg(any(test, windows, target_os = "linux"))]
    pub(super) fn keep_under(&mut self, old: &Files, unread: &std::collections::HashSet<std::path::PathBuf>) {
        for (parent, names) in &old.by_parent {
            // Looked up by ancestor: thousands of folders can be unreadable
            if !self.by_parent.contains_key(parent) && super::real(parent).ancestors().any(|a| unread.contains(a)) {
                self.insert(parent, names.clone());
            }
        }
    }

    #[cfg(any(test, windows, target_os = "linux"))]
    fn remove(&mut self, parent: &str) -> bool {
        let Some(old) = self.by_parent.remove(parent) else { return false };
        self.count -= count_of(&old);
        true
    }

    #[cfg(any(test, windows, target_os = "linux"))]
    pub(super) fn prune(&mut self, dirs: &[String]) {
        let count = &mut self.count;
        self.by_parent.retain(|p, names| {
            let keep = dirs.binary_search(p).is_ok();
            if !keep {
                *count -= count_of(names);
            }
            keep
        });
    }
}

/// 親フォルダと名前をつないだパス（親がドライブの直下や `/` なら、区切りは足さない）
pub(crate) fn join(parent: &str, name: &str) -> String {
    let mut path = String::with_capacity(parent.len() + name.len() + 1);
    path.push_str(parent);
    if !parent.ends_with(std::path::MAIN_SEPARATOR) && !parent.ends_with('/') {
        path.push(std::path::MAIN_SEPARATOR);
    }
    path.push_str(name);
    path
}
