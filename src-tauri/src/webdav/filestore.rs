//! 資格情報の保管先（fixplor 独自）。設定フォルダの JSON（`dav-creds.json`）に、置き場所の id ごとに書く。
//!
//! - **暗号化しない**（OS のキーチェーンも使わない）。ユーザーが決めた方式。ファイルは、作るときに所有者だけが読み書きできる権限にする（Unix 系）。
//! - 中身は人が読める JSON（`{"version":1,"migrated":true,"entries":{"<id>":{"base":…,"user":…,"password":…}}}`）。
//! - 書くときは、一時のファイルへ書いてから付け替える（途中で止まっても、前の中身が残る）。書けなければ、メモリの中の値も変えない。
//! - 読めない中身（壊れている・読む権限が無い）は、空として扱わず、使えない（`keychain` の失敗）ことにする。空として上書きして、残っている資格情報を失わないため。
//! - `migrated` は、以前のキーチェーンからの引っ越しが済んだ印（`Creds::migrate`）。

use super::secret::{SecretStore, Unavailable};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

const VERSION: u32 = 1;

#[derive(Clone, Serialize, Deserialize, Default, Debug, PartialEq)]
struct FileData {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    migrated: bool,
    #[serde(default)]
    entries: BTreeMap<String, serde_json::Value>,
}

pub struct FileStore {
    path: Option<PathBuf>,
    /// 読めなかったときは、その理由（以後の操作は、すべて使えない）
    data: Mutex<Result<FileData, String>>,
}

impl FileStore {
    /// 保存先から読む。ファイルが無ければ、空から始める。保存先が無い（設定フォルダが分からない）・読めない中身なら、使えない
    pub fn load(path: Option<PathBuf>) -> Self {
        let data = match &path {
            None => Err("設定フォルダが分かりません".to_string()),
            Some(p) => match std::fs::read_to_string(p) {
                Ok(text) if text.trim().is_empty() => Ok(FileData::default()),
                Ok(text) => serde_json::from_str::<FileData>(&text).map_err(|e| format!("{} を読めません（壊れています。削除すると、認証情報を再入力できます）: {e}", p.display())),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(FileData::default()),
                Err(e) => Err(format!("{} を読めません: {e}", p.display())),
            },
        };
        Self { path, data: Mutex::new(data) }
    }

    /// 保存しない入れ物（試験用）
    #[cfg(test)]
    pub fn memory() -> Self {
        Self { path: None, data: Mutex::new(Ok(FileData::default())) }
    }

    fn persist(&self, data: &FileData) -> Result<(), Unavailable> {
        let Some(path) = &self.path else { return Ok(()) };
        let json = serde_json::to_string_pretty(data).map_err(|e| Unavailable(e.to_string()))?;
        if let Some(dir) = path.parent() {
            // A folder made here is the user's own (0700 on Unix)
            app_paths::fs::ensure_dir(dir).map_err(|e| Unavailable(format!("保存先を作れません: {e}")))?;
        }
        let tmp = path.with_extension("json.tmp");
        write_private(&tmp, json.as_bytes()).and_then(|()| std::fs::rename(&tmp, path)).map_err(|e| Unavailable(format!("保存できません: {e}")))
    }

    /// 変えて、書けたらメモリの中の値に反映する（書けなければ、何も変えない）
    fn update<T>(&self, f: impl FnOnce(&mut FileData) -> T) -> Result<T, Unavailable> {
        let mut guard = self.data.lock().unwrap();
        let cur = guard.as_ref().map_err(|m| Unavailable(m.clone()))?;
        let mut next = cur.clone();
        next.version = VERSION;
        let out = f(&mut next);
        if next != *cur {
            // 何も変わらなければ、書かない
            self.persist(&next)?;
        }
        *guard = Ok(next);
        Ok(out)
    }

    fn read<T>(&self, f: impl FnOnce(&FileData) -> T) -> Result<T, Unavailable> {
        let guard = self.data.lock().unwrap();
        guard.as_ref().map(f).map_err(|m| Unavailable(m.clone()))
    }
}

/// 所有者だけが読み書きできるファイルとして書く（Unix 系。Windows は、ユーザーのフォルダの権限に任せる）
fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(bytes)?;
    f.sync_all()
}

impl SecretStore for FileStore {
    fn get(&self, id: &str) -> Result<Option<String>, Unavailable> {
        self.read(|d| {
            d.entries.get(id).map(|v| match v {
                // 文字列として入っていたもの（読めない形のものを、そのまま持つ）は、そのまま返す
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            })
        })
    }

    fn set(&self, id: &str, secret: &str) -> Result<(), Unavailable> {
        // 人が読める形で書く（JSON として読めなければ、文字列のまま）
        let value = serde_json::from_str::<serde_json::Value>(secret).ok().filter(serde_json::Value::is_object).unwrap_or_else(|| serde_json::Value::String(secret.to_string()));
        self.update(|d| {
            d.entries.insert(id.to_string(), value);
        })
    }

    fn delete(&self, id: &str) -> Result<(), Unavailable> {
        self.update(|d| {
            d.entries.remove(id);
        })
    }

    fn migrated(&self) -> Result<bool, Unavailable> {
        self.read(|d| d.migrated)
    }

    fn mark_migrated(&self) -> Result<(), Unavailable> {
        self.update(|d| d.migrated = true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ENTRY: &str = r#"{"base":"https://h/","user":"taro","password":"p"}"#;

    #[test]
    fn 書いた中身は_読める形で残り_読み直しても同じ() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub").join("dav-creds.json");
        let s = FileStore::load(Some(path.clone()));
        assert_eq!(s.get("a").unwrap(), None);
        s.set("a", ENTRY).unwrap();
        s.set("b", "not json").unwrap();
        // 人が読める JSON（文字列に包んだ JSON ではない）
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\"user\": \"taro\""), "{text}");
        let again = FileStore::load(Some(path.clone()));
        let got: serde_json::Value = serde_json::from_str(&again.get("a").unwrap().unwrap()).unwrap();
        assert_eq!(got, serde_json::from_str::<serde_json::Value>(ENTRY).unwrap());
        assert_eq!(again.get("b").unwrap().as_deref(), Some("not json"));
        again.delete("a").unwrap();
        again.delete("none").unwrap();
        assert_eq!(FileStore::load(Some(path)).get("a").unwrap(), None);
    }

    #[cfg(unix)]
    #[test]
    fn ファイルは_所有者だけが読み書きできる() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dav-creds.json");
        FileStore::load(Some(path.clone())).set("a", ENTRY).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn 引っ越し済みの印は_読み直しても残る() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dav-creds.json");
        let s = FileStore::load(Some(path.clone()));
        assert!(!s.migrated().unwrap());
        s.mark_migrated().unwrap();
        assert!(FileStore::load(Some(path)).migrated().unwrap());
    }

    #[test]
    fn 壊れたファイルは_空として上書きせず_使えない() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dav-creds.json");
        std::fs::write(&path, "{ broken").unwrap();
        let s = FileStore::load(Some(path.clone()));
        assert!(s.get("a").is_err());
        assert!(s.set("a", ENTRY).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ broken");
        // 保存先が分からないときも、使えない
        assert!(FileStore::load(None).get("a").is_err());
    }

    #[test]
    fn 書けなければ_メモリの中も変えない() {
        let dir = tempfile::tempdir().unwrap();
        // 一時ファイルの名前がフォルダで塞がっていて、書けない
        let path = dir.path().join("dav-creds.json");
        std::fs::create_dir(path.with_extension("json.tmp")).unwrap();
        let s = FileStore::load(Some(path));
        assert!(s.set("a", ENTRY).is_err());
        assert_eq!(s.get("a").unwrap(), None);
    }
}
