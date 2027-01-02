//! 開いたファイルのコピーと、その記録（`<root>/<id>/record.json`・`file/`）。

use super::server::{Target, Version};
use crate::fs::{FsError, FsResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 送れていない理由
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Failure {
    pub code: String,
    pub message: String,
}

/// コピーのフォルダの中の 1 つのファイル
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Item {
    /// `file/` の中の名前（`fs::name` の形）
    pub local: String,
    /// 変更の送信先（サーバーのパス）
    pub send_to: String,
    /// 最後に同じ内容だったときの版。無ければ、`send_to` に新しく作る
    pub base: Option<Version>,
    /// 最後に同じ内容だったときの、中身の SHA-256
    pub base_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<Failure>,
    /// 別の名前へ送ることにした元の名前。送り終えたら、利用者に伝えて消す
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diverted_from: Option<String>,
    /// 「送る」を押された。一時や控えのような名前でも送る
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub requested: bool,
    /// 送り始めて、届いたか分からない内容の SHA-256。内容は `<id>/sending-<SHA-256>` に残す
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unconfirmed: Vec<String>,
}

/// 利用者へ伝えること
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Notice {
    /// サーバーのファイルが変わっていた・無くなっていたので、別の名前に保存した
    Diverted { name: String, saved: String },
    /// 自分の書きかけか分からないファイルを上書きする前に、中身を別の名前で残した
    Kept { name: String, saved: String },
    Failed { name: String, code: String, message: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Record {
    pub target: Target,
    /// 場所の名前（場所を外した後も、どこのファイルかを示す）
    pub place_name: String,
    /// 開いたときのサーバーのパス
    pub path: String,
    /// 最初の要素が、開いたファイル。残りは、同じフォルダに別名で保存されたファイル
    pub items: Vec<Item>,
    /// 最後に開いたか、送った時（ミリ秒）
    pub touched: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notices: Vec<Notice>,
}

impl Record {
    /// 未送信の印を付けるファイル（サーバーのパス）。別の名前へ送ることにしても、そのファイルがまだ無いうちは元のファイル
    pub fn shown_path(&self, index: usize) -> &str {
        let item = &self.items[index];
        if index == 0 && item.base.is_none() {
            &self.path
        } else {
            &item.send_to
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn hash_file(path: &Path) -> FsResult<String> {
    let mut file = std::fs::File::open(path).map_err(|e| FsError::io(&e, path))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => hasher.update(&buf[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(FsError::io(&e, path)),
        }
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

#[derive(Debug, Clone)]
pub struct Store {
    pub root: PathBuf,
}

const RECORD: &str = "record.json";

impl Store {
    pub fn dir(&self, id: &str) -> PathBuf {
        self.root.join(id)
    }

    pub fn files(&self, id: &str) -> PathBuf {
        self.dir(id).join("file")
    }

    /// コピーのファイルのパス。名前がこの OS で扱えなければ None
    pub fn file(&self, id: &str, local: &str) -> Option<PathBuf> {
        Some(self.files(id).join(crate::fs::name::os(local)?))
    }

    /// 新しいコピーのフォルダ（記録はまだ無い）
    pub fn create(&self) -> FsResult<String> {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let id = format!("{nanos:x}-{}", std::process::id());
        std::fs::create_dir_all(&self.root).map_err(|e| FsError::io(&e, &self.root))?;
        std::fs::create_dir(self.dir(&id)).map_err(|e| FsError::io(&e, &self.dir(&id)))?;
        std::fs::create_dir(self.files(&id)).map_err(|e| FsError::io(&e, &self.files(&id)))?;
        Ok(id)
    }

    /// 記録のファイルがあるか（読めるとは限らない）
    pub fn has_record(&self, id: &str) -> bool {
        self.dir(id).join(RECORD).is_file()
    }

    pub fn load(&self, id: &str) -> FsResult<Record> {
        let path = self.dir(id).join(RECORD);
        let bytes = std::fs::read(&path).map_err(|e| FsError::io(&e, &path))?;
        serde_json::from_slice(&bytes).map_err(|e| FsError::new("io", format!("記録を読めません: {e}")))
    }

    pub fn save(&self, id: &str, record: &Record) -> FsResult<()> {
        let path = self.dir(id).join(RECORD);
        let bytes = serde_json::to_vec_pretty(record).map_err(|e| FsError::new("io", e.to_string()))?;
        app_paths::fs::atomic_write(&path, &bytes).map_err(|e| FsError::io(&e, &path))
    }

    /// 記録のあるコピー
    pub fn ids(&self) -> Vec<String> {
        let Ok(rd) = std::fs::read_dir(&self.root) else { return Vec::new() };
        let mut ids: Vec<String> = rd.flatten().filter(|e| e.path().join(RECORD).is_file()).filter_map(|e| e.file_name().into_string().ok()).collect();
        ids.sort();
        ids
    }

    /// 記録の無いフォルダ（開く途中で終わったもの）を消す。コピーを作っている間には呼ばない
    pub fn remove_unfinished(&self) {
        for entry in std::fs::read_dir(&self.root).into_iter().flatten().flatten() {
            if !entry.path().join(RECORD).is_file() {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }

    pub fn remove(&self, id: &str) -> FsResult<()> {
        let dir = self.dir(id);
        // 記録を先に消す（途中で止まっても、半分だけのコピーを送らない）
        let _ = std::fs::remove_file(dir.join(RECORD));
        std::fs::remove_dir_all(&dir).map_err(|e| FsError::io(&e, &dir))
    }
}
