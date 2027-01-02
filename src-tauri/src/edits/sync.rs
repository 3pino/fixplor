//! コピーの変更をサーバーへ送る。他の人の変更は上書きしない。

use super::server::{Server, Target, Version};
use super::store::{hash_file, now_ms, Failure, Item, Notice, Record, Store};
use crate::fs::{name, FsError, FsResult};
use crate::webdav::commands::Stop;
use crate::webdav::Progress;
use std::path::Path;

/// 名前の長さの上限（バイト）。ファイルシステムの多くは 255 まで
const NAME_LIMIT: usize = 240;

/// 別のアプリが保存の途中に作る名前（別名で保存されたファイルとして送らない）
pub(super) fn ignored(file: &str) -> bool {
    let lower = file.to_ascii_lowercase();
    // Excel は、拡張子の無い 8 桁の 16 進数の名前に書いてから、名前を替える
    let excel = file.len() == 8 && file.bytes().all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b));
    file.starts_with('.') || file.starts_with('~') || file.ends_with('~') || lower.ends_with(".tmp") || (file.starts_with('#') && file.ends_with('#')) || excel
}

pub(super) fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(dir, _)| dir)
}

pub(super) fn last(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn join(dir: &str, file: &str) -> String {
    if dir.is_empty() {
        file.to_string()
    } else {
        format!("{dir}/{file}")
    }
}

/// `path` の隣の、別の名前（`note (label).txt`。`n` が 2 からは番号を足す）
pub fn other_name(path: &str, label: &str, n: u32) -> String {
    let file = last(path);
    let (mut stem, ext) = match file.rfind('.') {
        Some(i) if i > 0 => file.split_at(i),
        _ => (file, ""),
    };
    let suffix = if n <= 1 { format!(" ({label})") } else { format!(" ({label} {n})") };
    while stem.len() + suffix.len() + ext.len() > NAME_LIMIT {
        let Some((i, _)) = stem.char_indices().next_back() else { break };
        stem = &stem[..i];
    }
    join(parent(path), &format!("{stem}{suffix}{ext}"))
}

/// 同じフォルダに別名で保存されたファイルを、送るものに加える
fn find_new_files(store: &Store, id: &str, record: &mut Record) {
    let mut found = Vec::new();
    if let Ok(rd) = std::fs::read_dir(store.files(id)) {
        for entry in rd.flatten() {
            if !entry.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let local = name::wire(entry.file_name());
            if !ignored(&local) && !record.items.iter().any(|i| i.local == local) {
                found.push(local);
            }
        }
    }
    found.sort();
    for local in found {
        let send_to = join(parent(&record.path), &local);
        record.items.push(Item { local, send_to, base: None, base_hash: None, error: None, diverted_from: None });
    }
    // 一度も送らないうちに消えたものは、送らない
    let mut index = 0;
    record.items.retain(|i| {
        index += 1;
        index == 1 || i.base.is_some() || store.file(id, &i.local).is_some_and(|p| p.is_file())
    });
}

struct Sending<'a> {
    server: &'a dyn Server,
    store: &'a Store,
    id: &'a str,
    label: &'a str,
    progress: Option<Progress>,
    stop: Stop,
}

/// サーバーのファイルの中身の SHA-256（`id` のコピーのフォルダへ受け取って、消す）
pub async fn server_hash(server: &dyn Server, store: &Store, id: &str, target: &Target, path: &str) -> FsResult<String> {
    let dest = store.dir(id).join("remote");
    let _ = std::fs::remove_file(&dest);
    let result = async {
        server.fetch(target, path, &dest, None).await?;
        hashed(&dest).await
    }
    .await;
    let _ = std::fs::remove_file(&dest);
    result
}

/// サーバーと中身が違うファイル（`items` の何番目かと、その記録）。別名で保存されたばかりのものも含める
pub fn unsent(store: &Store, id: &str, record: &mut Record) -> Vec<(usize, Item)> {
    find_new_files(store, id, record);
    let differs = |item: &Item| {
        let Some(path) = store.file(id, &item.local) else { return false };
        match hash_file(&path) {
            Ok(hash) => item.base_hash.as_deref() != Some(hash.as_str()),
            // 名前を替えて保存する途中・消されたものは、送るものが無い
            Err(e) => e.code != "not_found",
        }
    };
    record.items.iter().enumerate().filter(|(_, item)| differs(item)).map(|(i, item)| (i, item.clone())).collect()
}

impl Sending<'_> {
    async fn server_hash(&self, record: &Record, path: &str) -> FsResult<String> {
        server_hash(self.server, self.store, self.id, &record.target, path).await
    }

    /// 今の内容を、サーバーと同じものとして記録する
    fn done(&self, record: &mut Record, index: usize, version: Version, hash: &str) -> FsResult<()> {
        let item = &mut record.items[index];
        item.base = Some(version);
        item.base_hash = Some(hash.to_string());
        item.error = None;
        if let Some(from) = item.diverted_from.take() {
            record.notices.push(Notice::Diverted { name: name::shown(&from), saved: name::shown(last(&item.send_to)) });
        }
        record.touched = now_ms();
        self.store.save(self.id, record)
    }

    /// 送信先を別の名前にする。送る前に記録する（途中でアプリが終わっても、同じ名前で続ける）
    fn divert(&self, record: &mut Record, index: usize, n: &mut u32) -> FsResult<()> {
        *n += 1;
        let intended = match index {
            0 => record.path.clone(),
            _ => join(parent(&record.path), &record.items[index].local),
        };
        let item = &mut record.items[index];
        item.diverted_from.get_or_insert_with(|| last(&intended).to_string());
        item.send_to = other_name(&intended, self.label, *n);
        item.base = None;
        item.base_hash = None;
        self.store.save(self.id, record)
    }

    async fn item(&self, record: &mut Record, index: usize) -> FsResult<()> {
        let Some(path) = self.store.file(self.id, &record.items[index].local) else { return Ok(()) };
        if !path.is_file() {
            // 消されたか、名前を替えて保存する途中。サーバーのファイルは消さない
            return Ok(());
        }
        // 送っている間に書き換わっても混ざらないように、コピーを送る
        let snapshot = self.store.dir(self.id).join("snapshot");
        let hash = copy_and_hash(&path, &snapshot).await?;
        let result = self.snapshot(record, index, &snapshot, &hash).await;
        let _ = std::fs::remove_file(&snapshot);
        result
    }

    async fn snapshot(&self, record: &mut Record, index: usize, snapshot: &Path, hash: &str) -> FsResult<()> {
        if record.items[index].base_hash.as_deref() == Some(hash) {
            if record.items[index].error.take().is_some() {
                self.store.save(self.id, record)?;
            }
            return Ok(());
        }
        let mut n = 0;
        // 確認と書き込みの間に相手が変わったら、確認からやり直す
        for _ in 0..4 {
            let item = record.items[index].clone();
            let now = self.server.stat(&record.target, &item.send_to).await?;
            let over = match (item.base, now) {
                (None, None) => None,
                (None, Some(now)) => {
                    // 前に送れていて、返事だけが届かなかった
                    if self.server_hash(record, &item.send_to).await? == hash {
                        return self.done(record, index, now, hash);
                    }
                    self.divert(record, index, &mut n)?;
                    continue;
                }
                (Some(_), None) => {
                    self.divert(record, index, &mut n)?;
                    continue;
                }
                (Some(base), Some(now)) if now == base && base.strong => Some(base),
                (Some(_), Some(now)) => {
                    // 版だけでは分からないので、中身を比べる
                    let remote = self.server_hash(record, &item.send_to).await?;
                    if remote == hash {
                        return self.done(record, index, now, hash);
                    }
                    if item.base_hash.as_deref() != Some(remote.as_str()) {
                        self.divert(record, index, &mut n)?;
                        continue;
                    }
                    Some(now)
                }
            };
            let to = record.items[index].send_to.clone();
            match self.server.put(&record.target, &to, snapshot, over.as_ref(), self.progress.clone(), self.stop.clone()).await {
                Ok(version) => return self.done(record, index, version, hash),
                Err(e) if e.code == "precondition" || (e.code == "exists" && over.is_none()) => {}
                Err(e) => return Err(e),
            }
        }
        Err(FsError::new("precondition", "相手のファイルが変わり続けていて、送れません"))
    }
}

async fn hashed(path: &Path) -> FsResult<String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || hash_file(&path)).await.map_err(|e| FsError::new("io", e.to_string()))?
}

async fn copy_and_hash(from: &Path, to: &Path) -> FsResult<String> {
    let (from, to) = (from.to_path_buf(), to.to_path_buf());
    tokio::task::spawn_blocking(move || {
        let _ = std::fs::remove_file(&to);
        // `fs::copy` は読み取り専用の属性も写すので、使わない（次に消せなくなる）
        let mut source = std::fs::File::open(&from).map_err(|e| FsError::io(&e, &from))?;
        let mut copy = std::fs::File::create(&to).map_err(|e| FsError::io(&e, &to))?;
        std::io::copy(&mut source, &mut copy).map_err(|e| FsError::io(&e, &from))?;
        hash_file(&to)
    })
    .await
    .map_err(|e| FsError::new("io", e.to_string()))?
}

/// サーバーと中身が違うファイルを送る。失敗は記録に残し、残りのファイルも送ってから、最初の失敗を返す。
/// 同じコピーについて、同時に呼ばないこと
pub async fn send(server: &dyn Server, store: &Store, id: &str, label: &str, progress: Option<Progress>, stop: Stop) -> FsResult<()> {
    let mut record = store.load(id)?;
    find_new_files(store, id, &mut record);
    store.save(id, &record)?;
    let send = Sending { server, store, id, label, progress, stop };
    let mut first = None;
    for index in 0..record.items.len() {
        if let Err(e) = send.item(&mut record, index).await {
            if e.code != "aborted" {
                let failure = Failure { code: e.code.to_string(), message: e.message.clone() };
                let item = &mut record.items[index];
                // 表示するのは、送れなくなった時だけ（やり直しのたびには出さない）
                if item.error.is_none() {
                    record.notices.push(Notice::Failed { name: name::shown(&item.local), code: failure.code.clone(), message: failure.message.clone() });
                }
                record.items[index].error = Some(failure);
                store.save(id, &record)?;
            }
            first.get_or_insert(e);
        }
    }
    first.map_or(Ok(()), Err)
}

/// コピーが `boot` より前に触ったきりで、送るものが無ければ消す（開いたままのアプリは、起動し直して残らない）。消したら true
pub fn remove_if_finished(store: &Store, id: &str, boot: u64) -> bool {
    let Ok(mut record) = store.load(id) else { return false };
    record.touched < boot && record.notices.is_empty() && unsent(store, id, &mut record).is_empty() && store.remove(id).is_ok()
}

#[cfg(test)]
mod tests;
