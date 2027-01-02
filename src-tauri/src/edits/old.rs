//! 前の版で開いて、一時フォルダに残っているコピー。アプリのデータへ写して、利用者が取り出せるようにする。
//! どこから開いたかは分からないので、送らない。一時フォルダの元は消さない。

use crate::fs::{FsError, FsResult};
use std::path::Path;

/// 写したもののうち、まだ画面に出していないことの印（コピー先の中）
const UNTOLD: &str = ".untold";

/// `from` を `to` へ写す（更新日時も）。途中で止まっても、`to` は元のままか、全部
fn copy(from: &Path, to: &Path) -> std::io::Result<()> {
    let part = to.with_file_name(format!(".{}.part", to.file_name().unwrap_or_default().to_string_lossy()));
    std::fs::copy(from, &part)?;
    let modified = std::fs::metadata(from)?.modified()?;
    std::fs::OpenOptions::new().write(true).open(&part)?.set_modified(modified)?;
    std::fs::rename(&part, to)
}

/// フォルダの中の、空でないファイル（書きかけの受け取りは除く）
fn files(dir: &Path) -> impl Iterator<Item = std::fs::DirEntry> {
    std::fs::read_dir(dir).into_iter().flatten().flatten().filter(|e| {
        let name = e.file_name().to_string_lossy().into_owned();
        e.metadata().is_ok_and(|m| m.is_file() && m.len() > 0) && !(name.starts_with('.') && name.ends_with(".part"))
    })
}

/// 初めての時は、残っているコピーを全部写す。2 回目からは、写した後に書き換わったもの（更新の後も開いていたアプリの保存）を写し直す。
/// 起動で、一時フォルダを片付ける前に呼ぶ
pub fn take_over(temp: &Path, dest: &Path) {
    let mut copied = false;
    if !dest.is_dir() {
        // 途中で止まったら、次の起動でやり直す
        let staging = dest.with_extension("tmp");
        let _ = std::fs::remove_dir_all(&staging);
        if std::fs::create_dir_all(&staging).is_err() {
            return;
        }
        for folder in std::fs::read_dir(temp).into_iter().flatten().flatten() {
            for file in files(&folder.path()) {
                let to = staging.join(folder.file_name());
                if std::fs::create_dir_all(&to).and_then(|()| copy(&file.path(), &to.join(file.file_name()))).is_ok() {
                    copied = true;
                }
            }
        }
        if std::fs::rename(&staging, dest).is_err() {
            return;
        }
    } else {
        for folder in std::fs::read_dir(dest).into_iter().flatten().flatten() {
            for file in files(&folder.path()) {
                let from = temp.join(folder.file_name()).join(file.file_name());
                let newer = std::fs::metadata(&from).and_then(|m| m.modified()).ok().zip(file.metadata().and_then(|m| m.modified()).ok()).is_some_and(|(now, kept)| now > kept);
                if newer && copy(&from, &file.path()).is_ok() {
                    copied = true;
                }
            }
        }
    }
    if copied {
        let _ = std::fs::write(dest.join(UNTOLD), "");
    }
}

/// 画面に出すことがあれば true（1 回だけ）
pub fn untold(dest: &Path) -> bool {
    std::fs::remove_file(dest.join(UNTOLD)).is_ok()
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Old {
    pub id: String,
    pub name: String,
    pub size: u64,
    /// 最後に書き換えた時（ミリ秒）
    pub modified: u64,
}

pub fn list(dest: &Path) -> Vec<Old> {
    let mut out = Vec::new();
    for folder in std::fs::read_dir(dest).into_iter().flatten().flatten() {
        let Ok(id) = folder.file_name().into_string() else { continue };
        for file in files(&folder.path()) {
            let Ok(meta) = file.metadata() else { continue };
            let modified = meta.modified().ok().and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
            out.push(Old { id: id.clone(), name: crate::fs::name::wire(file.file_name()), size: meta.len(), modified });
        }
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.name.cmp(&b.name)));
    out
}

/// 一覧の 1 件のパス。`id` と `name` は、1 段の名前であること
pub fn path(dest: &Path, id: &str, name: &str) -> FsResult<std::path::PathBuf> {
    let one = |s: &str| !s.is_empty() && s != "." && s != ".." && !s.contains(['/', '\\', '\0']);
    let file = crate::fs::name::os(name).filter(|_| one(id) && one(name));
    let file = file.ok_or_else(|| FsError::new("invalid", "名前が正しくありません"))?;
    Ok(dest.join(id).join(file))
}

pub fn discard(dest: &Path, id: &str, name: &str) -> FsResult<()> {
    let path = path(dest, id, name)?;
    std::fs::remove_file(&path).map_err(|e| FsError::io(&e, &path))?;
    let _ = std::fs::remove_dir(dest.join(id));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn set_age(path: &Path, seconds: u64) {
        std::fs::OpenOptions::new().write(true).open(path).unwrap().set_modified(SystemTime::now() - Duration::from_secs(seconds)).unwrap();
    }

    #[test]
    fn copies_left_by_the_version_before_are_kept_and_follow_later_saves() {
        let dir = tempfile::tempdir().unwrap();
        let (temp, dest) = (dir.path().join("temp"), dir.path().join("edits-old"));
        std::fs::create_dir_all(temp.join("1-2")).unwrap();
        std::fs::write(temp.join("1-2/note.txt"), "edited").unwrap();
        std::fs::write(temp.join("1-2/empty"), "").unwrap();
        set_age(&temp.join("1-2/note.txt"), 100);

        take_over(&temp, &dest);
        assert!(untold(&dest) && !untold(&dest));
        let kept = list(&dest);
        assert_eq!(kept.len(), 1);
        assert_eq!((kept[0].id.as_str(), kept[0].name.as_str()), ("1-2", "note.txt"));
        assert!(temp.join("1-2/note.txt").exists());

        // 一時フォルダに後から増えたものは、写さない
        std::fs::create_dir_all(temp.join("3-4")).unwrap();
        std::fs::write(temp.join("3-4/new.txt"), "x").unwrap();
        take_over(&temp, &dest);
        assert!(!untold(&dest));
        assert_eq!(list(&dest).len(), 1);

        std::fs::write(temp.join("1-2/note.txt"), "saved after the update").unwrap();
        take_over(&temp, &dest);
        assert!(untold(&dest));
        assert_eq!(std::fs::read_to_string(path(&dest, "1-2", "note.txt").unwrap()).unwrap(), "saved after the update");

        // 一時フォルダが消えても残る
        std::fs::remove_dir_all(&temp).unwrap();
        take_over(&temp, &dest);
        assert_eq!(list(&dest).len(), 1);
        discard(&dest, "1-2", "note.txt").unwrap();
        assert!(list(&dest).is_empty());
        assert!(path(&dest, "..", "note.txt").is_err());
    }
}
