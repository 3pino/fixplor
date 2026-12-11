//! アプリの設定ファイル（`settings.jsonc`）を設定フォルダに保存・読み込みする。
//! コメント付き JSON（JSONC）のまま保持し、一時ファイルに書いてから付け替えることで壊れにくくする。

use crate::fs::{FsError, FsResult};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

pub struct SettingsFile {
    path: Option<PathBuf>,
    lock: Mutex<()>,
}

impl SettingsFile {
    pub fn new(path: Option<PathBuf>) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
        }
    }

    pub fn path_string(&self) -> Option<String> {
        self.path.as_ref().map(|p| p.to_string_lossy().into_owned())
    }

    pub fn path(&self) -> Option<&PathBuf> {
        self.path.as_ref()
    }

    pub fn load(&self) -> FsResult<Option<String>> {
        let Some(path) = &self.path else {
            return Ok(None);
        };
        let _guard = self.lock.lock().unwrap();
        match fs::read_to_string(path) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(FsError::io(&e, path)),
        }
    }

    pub fn save(&self, content: &str) -> FsResult<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let _guard = self.lock.lock().unwrap();
        let parent = path
            .parent()
            .ok_or_else(|| FsError::new("invalid", "設定フォルダが分かりません"))?;
        fs::create_dir_all(parent).map_err(|e| FsError::io(&e, parent))?;
        let tmp = parent.join(format!(".settings-{}.part", std::process::id()));
        let written = (|| -> std::io::Result<()> {
            let mut f = fs::File::create(&tmp)?;
            f.write_all(content.as_bytes())?;
            f.sync_all()
        })();
        if let Err(e) = written {
            let _ = fs::remove_file(&tmp);
            return Err(FsError::io(&e, path));
        }
        if let Err(e) = fs::rename(&tmp, path) {
            let _ = fs::remove_file(&tmp);
            return Err(FsError::io(&e, path));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn loads_none_when_missing_and_saves_atomically() {
        let tmp = tempdir().unwrap();
        let file = tmp.path().join("cfg/settings.jsonc");
        let store = SettingsFile::new(Some(file.clone()));
        assert_eq!(store.load().unwrap(), None);
        let body = "// fixplor settings\n{\n  \"showHidden\": true,\n}\n";
        store.save(body).unwrap();
        assert_eq!(store.load().unwrap().as_deref(), Some(body));
    }
}
