//! コピーの変更をサーバーへ送る。他の人の変更は上書きしない。

use super::server::{Proto, Server, Target, Version};
use super::store::{hash_file, now_ms, Failure, Item, Notice, Record, Store};
use crate::fs::{name, FsError, FsResult};
use crate::webdav::commands::Stop;
use crate::webdav::Progress;
use serde_json::Value;
use std::io::Read;
use std::path::{Path, PathBuf};

/// 名前の長さの上限（バイト）。ファイルシステムの多くは 255 まで
const NAME_LIMIT: usize = 240;
/// 上書きの前に残すサーバーの中身を、送り終えるまで置くファイル
const ASIDE: &str = "aside";

/// 別のアプリのロック・swap のファイル。送らず、一覧にも出さない
pub(super) fn lock_or_swap(file: &str) -> bool {
    let file = last(file);
    let extension = file.rsplit_once('.').map_or("", |(_, e)| e);
    // Vim は `.swp` から順に使い、書けるかの確認に `.swx` を使う
    let swap = extension == "kate-swp" || matches!(extension.as_bytes(), [b's', b'w', b'k'..=b'p' | b'x']);
    // MS Office の持ち主のファイル、LibreOffice と Emacs のロック
    file.starts_with("~$") || (file.starts_with(".~lock.") && file.ends_with('#')) || file.starts_with(".#") || (file.starts_with('.') && swap)
}

/// 保存の途中の一時や控えかもしれない名前。勝手には送らず、未送信に出す。`known` は、開いたファイルと送れたファイルの名前
fn may_be_temporary(file: &str, known: &[&str]) -> bool {
    // コピーのフォルダの中に作られたフォルダのもの
    if file.contains('/') {
        return true;
    }
    let lower = file.to_ascii_lowercase();
    // Excel は、拡張子の無い 8 桁の 16 進数の名前に書いてから、名前を替える
    let excel = file.len() == 8 && file.bytes().all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b));
    // 元の名前の後に足した名前（`note.txt.new`・`.note.txt.Ab12Cd`・`.~note.txt`）
    let bare = file.strip_prefix('.').unwrap_or(file);
    let beside = known.iter().filter(|n| n.rfind('.').is_some_and(|i| i > 0)).any(|n| {
        [file, bare].iter().any(|f| f.strip_prefix(n).is_some_and(|rest| rest.starts_with('.'))) || file.strip_prefix(".~") == Some(n)
    });
    lower.ends_with(".tmp") || file.ends_with('~') || (file.starts_with('#') && file.ends_with('#')) || file.starts_with(".goutputstream-") || excel || beside
}

/// 勝手に送るか。開いたファイル・送れたことのあるもの・「送る」を押されたもの・一時や控えではない名前
pub fn automatic(record: &Record, index: usize) -> bool {
    let item = &record.items[index];
    let known: Vec<&str> = record.items.iter().enumerate().filter(|(i, item)| *i == 0 || item.base.is_some()).map(|(_, item)| item.local.as_str()).collect();
    index == 0 || item.base.is_some() || item.requested || !may_be_temporary(&item.local, &known)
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

/// コピーのフォルダの中のファイル（ロックと swap は除く）。中に作られたフォルダのものは `フォルダ/名前`
pub fn files(store: &Store, id: &str) -> Vec<String> {
    fn walk(dir: &Path, prefix: &str, found: &mut Vec<String>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for entry in rd.flatten() {
            let file = format!("{prefix}{}", name::wire(entry.file_name()));
            match entry.file_type() {
                Ok(t) if t.is_dir() => walk(&entry.path(), &format!("{file}/"), found),
                Ok(t) if t.is_file() && !lock_or_swap(&file) => found.push(file),
                _ => {}
            }
        }
    }
    let mut found = Vec::new();
    walk(&store.files(id), "", &mut found);
    found.sort();
    found
}

/// 同じフォルダに別名で保存されたファイルを、記録に加える
fn find_new_files(store: &Store, id: &str, record: &mut Record) {
    for local in files(store, id) {
        if !record.items.iter().any(|i| i.local == local) {
            let send_to = join(parent(&record.path), &local);
            record.items.push(Item { local, send_to, ..Item::default() });
        }
    }
    // 一度も送らないうちに消えたものは、送らない
    let mut index = 0;
    record.items.retain(|i| {
        index += 1;
        index == 1 || i.base.is_some() || store.file(id, &i.local).is_some_and(|p| p.is_file())
    });
}

/// 送り始めた内容を残すファイル
fn sending_file(store: &Store, id: &str, hash: &str) -> PathBuf {
    store.dir(id).join(format!("sending-{hash}"))
}

/// どの記録も指さなくなった、送り始めた内容を消す
fn drop_unused(store: &Store, id: &str, record: &Record, hashes: &[String]) {
    for hash in hashes {
        if !record.items.iter().any(|i| i.unconfirmed.contains(hash)) {
            let _ = std::fs::remove_file(sending_file(store, id, hash));
        }
    }
}

/// `part` が `full` の先頭の一部か
fn begins(full: &Path, part: &Path) -> std::io::Result<bool> {
    let (mut full, mut part) = (std::fs::File::open(full)?, std::fs::File::open(part)?);
    let mut left = part.metadata()?.len();
    if left > full.metadata()?.len() {
        return Ok(false);
    }
    let (mut a, mut b) = (vec![0u8; 256 * 1024], vec![0u8; 256 * 1024]);
    while left > 0 {
        let n = a.len().min(usize::try_from(left).unwrap_or(usize::MAX));
        full.read_exact(&mut a[..n])?;
        part.read_exact(&mut b[..n])?;
        if a[..n] != b[..n] {
            return Ok(false);
        }
        left -= n as u64;
    }
    Ok(true)
}

/// サーバーのファイルの中身
enum Remote {
    /// 今の手元と同じ
    Same,
    /// 最後に同じだったときのまま
    Base,
    /// 自分が送り始めた内容
    Ours,
    /// 自分が送り始めた内容の、先頭の一部。書きかけか、他の人が空にしたか末尾を削ったのかは、分からない。
    /// 値は中身の SHA-256 で、中身は `<id>/aside` に置いてある
    Part(String),
    /// 他の人が変えた
    Other,
}

struct Sending<'a> {
    server: &'a dyn Server,
    store: &'a Store,
    id: &'a str,
    label: &'a str,
    progress: Option<Progress>,
    stop: Stop,
}

/// サーバーのファイルを `id` のコピーのフォルダへ受け取り、`check` に渡して、消す
async fn with_remote<T: Send + 'static>(server: &dyn Server, store: &Store, id: &str, target: &Target, path: &str, check: impl FnOnce(&Path) -> FsResult<T> + Send + 'static) -> FsResult<T> {
    let dest = store.dir(id).join("remote");
    let _ = std::fs::remove_file(&dest);
    let result = async {
        server.fetch(target, path, &dest, None).await?;
        let dest = dest.clone();
        tokio::task::spawn_blocking(move || check(&dest)).await.map_err(|e| FsError::new("io", e.to_string()))?
    }
    .await;
    let _ = std::fs::remove_file(&dest);
    result
}

/// サーバーのファイルの中身の SHA-256
pub async fn server_hash(server: &dyn Server, store: &Store, id: &str, target: &Target, path: &str) -> FsResult<String> {
    with_remote(server, store, id, target, path, hash_file).await
}

/// サーバーと中身が違うかもしれないファイル（`items` の何番目かと、その記録）。別名で保存されたばかりのものも含める
pub fn unsent(store: &Store, id: &str, record: &mut Record) -> Vec<(usize, Item)> {
    find_new_files(store, id, record);
    let differs = |item: &Item| {
        let Some(path) = store.file(id, &item.local) else { return false };
        match hash_file(&path) {
            // 送り始めた内容が届いたか分からなければ、手元が元に戻っていても、送り直す
            Ok(hash) => !item.unconfirmed.is_empty() || item.base_hash.as_deref() != Some(hash.as_str()),
            // 名前を替えて保存する途中・消されたものは、送るものが無い
            Err(e) => e.code != "not_found",
        }
    };
    record.items.iter().enumerate().filter(|(_, item)| differs(item)).map(|(i, item)| (i, item.clone())).collect()
}

impl Sending<'_> {
    async fn compare(&self, record: &Record, index: usize, path: &str, hash: &str) -> FsResult<Remote> {
        let item = record.items[index].clone();
        let sent: Vec<(String, PathBuf)> = item.unconfirmed.iter().map(|h| (h.clone(), sending_file(self.store, self.id, h))).collect();
        // WebDAV は、サーバーによって、途中まで書いた内容が残る
        let partial = record.target.proto == Proto::Dav;
        let aside = self.store.dir(self.id).join(ASIDE);
        let hash = hash.to_string();
        with_remote(self.server, self.store, self.id, &record.target, path, move |remote| {
            let now = hash_file(remote)?;
            Ok(if now == hash {
                Remote::Same
            } else if item.base_hash.as_deref() == Some(now.as_str()) {
                Remote::Base
            } else if sent.iter().any(|(h, _)| *h == now) {
                Remote::Ours
            } else if partial && sent.iter().any(|(_, kept)| begins(kept, remote).unwrap_or(false)) {
                std::fs::rename(remote, &aside).map_err(|e| FsError::io(&e, &aside))?;
                Remote::Part(now)
            } else {
                Remote::Other
            })
        })
        .await
    }

    /// 上書きする前の中身を、サーバーの隣に別の名前で残して、伝える。残せなければ失敗にして、上書きしない
    async fn set_aside(&self, record: &mut Record, index: usize, hash: &str) -> FsResult<()> {
        let aside = self.store.dir(self.id).join(ASIDE);
        let to = record.items[index].send_to.clone();
        let label = format!("上書き前 {}", self.label);
        let mut n = 1;
        let result = loop {
            let beside = other_name(&to, &label, n);
            // `If-None-Match` を無視するサーバー（rclone など）は同じ名前を上書きするので、書く前に有無を聞く
            let written = match self.server.stat(&record.target, &beside).await {
                Ok(None) => self.server.put(&record.target, &beside, &aside, None, None, self.stop.clone()).await.map(drop),
                Ok(Some(_)) => Err(FsError::new("exists", "同じ名前のファイルがあります")),
                Err(e) => Err(e),
            };
            match written {
                Ok(()) => break Ok(beside),
                Err(e) if e.code == "exists" => match server_hash(self.server, self.store, self.id, &record.target, &beside).await {
                    // 前の再送で残したもの
                    Ok(there) if there == hash => break Ok(beside),
                    Ok(_) if n < 20 => n += 1,
                    Ok(_) => break Err(e),
                    Err(e) => break Err(e),
                },
                Err(e) => break Err(e),
            }
        };
        let _ = std::fs::remove_file(&aside);
        let notice = Notice::Kept { name: name::shown(last(&to)), saved: name::shown(last(&result?)) };
        if !record.notices.contains(&notice) {
            record.notices.push(notice);
            self.store.save(self.id, record)?;
        }
        Ok(())
    }

    /// 今の内容を、サーバーと同じものとして記録する
    fn done(&self, record: &mut Record, index: usize, version: Version, hash: &str) -> FsResult<()> {
        let item = &mut record.items[index];
        item.base = Some(version);
        item.base_hash = Some(hash.to_string());
        item.error = None;
        let sent = std::mem::take(&mut item.unconfirmed);
        if let Some(from) = item.diverted_from.take() {
            record.notices.push(Notice::Diverted { name: name::shown(&from), saved: name::shown(last(&item.send_to)) });
        }
        record.touched = now_ms();
        self.store.save(self.id, record)?;
        drop_unused(self.store, self.id, record, &sent);
        Ok(())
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
        // 送れたことのあるものは、名前によらず送り続ける
        item.requested |= item.base.is_some();
        item.base = None;
        item.base_hash = None;
        let sent = std::mem::take(&mut item.unconfirmed);
        self.store.save(self.id, record)?;
        drop_unused(self.store, self.id, record, &sent);
        Ok(())
    }

    /// 送る内容を、届いたと分かるまで覚える（途中で終わっても、サーバーの中身が自分のものと分かる）。中身を残すのは、
    /// 書きかけと比べる WebDAV のみ（他は SHA-256 で足りる）。返すのは、送るファイル
    fn keep(&self, record: &mut Record, index: usize, src: &Path, hash: &str) -> FsResult<PathBuf> {
        let kept = match record.target.proto {
            Proto::Dav => sending_file(self.store, self.id, hash),
            _ => src.to_path_buf(),
        };
        if src != kept {
            std::fs::rename(src, &kept).map_err(|e| FsError::io(&e, &kept))?;
        }
        let sent = &mut record.items[index].unconfirmed;
        if !sent.iter().any(|h| h == hash) {
            sent.push(hash.to_string());
            self.store.save(self.id, record)?;
        }
        Ok(kept)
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
        if record.items[index].unconfirmed.is_empty() && record.items[index].base_hash.as_deref() == Some(hash) {
            if record.items[index].error.take().is_some() {
                self.store.save(self.id, record)?;
            }
            return Ok(());
        }
        let mut src = snapshot.to_path_buf();
        let mut n = 0;
        // 確認と書き込みの間に相手が変わったら、確認からやり直す
        for _ in 0..4 {
            let item = record.items[index].clone();
            let now = self.server.stat(&record.target, &item.send_to).await?;
            let over = match (item.base, now) {
                (None, None) => None,
                (Some(_), None) => {
                    if src != snapshot {
                        copy_and_hash(&src, snapshot).await?;
                        src = snapshot.to_path_buf();
                    }
                    self.divert(record, index, &mut n)?;
                    continue;
                }
                (Some(base), Some(now)) if now == base && base.strong => Some(base),
                // 版だけでは分からないので、中身を比べる
                (_, Some(now)) => {
                    let remote = self.compare(record, index, &item.send_to, hash).await?;
                    match remote {
                        // 前に送れていて、返事だけが届かなかった
                        Remote::Same => return self.done(record, index, now, hash),
                        Remote::Base | Remote::Ours => Some(now),
                        Remote::Part(there) => {
                            self.set_aside(record, index, &there).await?;
                            Some(now)
                        }
                        Remote::Other => {
                            // 別の名前にすると、残してある内容は消える。送る内容は、その外へ戻す
                            if src != snapshot {
                                copy_and_hash(&src, snapshot).await?;
                                src = snapshot.to_path_buf();
                            }
                            self.divert(record, index, &mut n)?;
                            continue;
                        }
                    }
                }
            };
            let to = record.items[index].send_to.clone();
            let kept_already = record.items[index].unconfirmed.iter().any(|h| h == hash);
            src = self.keep(record, index, &src, hash)?;
            match self.server.put(&record.target, &to, &src, over.as_ref(), self.progress.clone(), self.stop.clone()).await {
                Ok(version) => return self.done(record, index, version, hash),
                Err(e) => {
                    // 書く前に断られた内容は、サーバーに残らないので覚えない（送れないまま保存を重ねても、デバイスに溜めない）
                    if !kept_already && matches!(e.code, "precondition" | "exists" | "denied" | "auth") {
                        record.items[index].unconfirmed.retain(|h| h != hash);
                        self.store.save(self.id, record)?;
                    }
                    // 確認の後に相手が変わったら、確認からやり直す
                    if e.code == "precondition" || (e.code == "exists" && over.is_none()) {
                        continue;
                    }
                    drop_unused(self.store, self.id, record, &[hash.to_string()]);
                    return Err(e);
                }
            }
        }
        Err(FsError::new("precondition", "相手のファイルが変わり続けていて、送れません"))
    }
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
/// `skip` が真のものは送らない。同じコピーについて、同時に呼ばないこと
#[allow(clippy::too_many_arguments)]
pub async fn send(server: &dyn Server, store: &Store, id: &str, label: &str, progress: Option<Progress>, stop: Stop, skip: &(dyn Fn(&Record, usize) -> bool + Send + Sync)) -> FsResult<()> {
    let mut record = store.load(id)?;
    find_new_files(store, id, &mut record);
    store.save(id, &record)?;
    let send = Sending { server, store, id, label, progress, stop };
    let mut first = None;
    for index in 0..record.items.len() {
        if skip(&record, index) {
            continue;
        }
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

/// 利用者が「送る」を押した。名前によらず、この後も送り直す
pub fn request(store: &Store, id: &str, file: &str) -> FsResult<()> {
    let mut record = store.load(id)?;
    find_new_files(store, id, &mut record);
    if let Some(item) = record.items.iter_mut().find(|i| i.local == file) {
        item.requested = true;
    }
    store.save(id, &record)
}

/// 未送信の 1 つのファイルを削除する。コピーに何も残らなければ、コピーごと消して true
pub fn discard(store: &Store, id: &str, file: &str) -> FsResult<bool> {
    let record = store.load(id);
    if let Some(path) = store.file(id, file).filter(|p| p.is_file()) {
        std::fs::remove_file(&path).map_err(|e| FsError::io(&e, &path))?;
    }
    if let Ok(mut record) = record {
        if let Some(index) = record.items.iter().position(|i| i.local == file) {
            let item = &mut record.items[index];
            let sent = std::mem::take(&mut item.unconfirmed);
            (item.error, item.diverted_from) = (None, None);
            // 開いたファイルと送れたことのあるものは、記録を残す（開いたままのアプリがもう一度保存したら送る）
            if index > 0 && item.base.is_none() {
                record.items.remove(index);
            }
            store.save(id, &record)?;
            drop_unused(store, id, &record, &sent);
        }
    }
    let empty = files(store, id).is_empty();
    if empty {
        store.remove(id)?;
    }
    Ok(empty)
}

/// `path` を開いた（か、別の名前へ送れずにいる）コピー。新しいものを選ぶ
pub fn copy_of(store: &Store, target: &Target, path: &str) -> Option<String> {
    let of = |record: &Record| record.target == *target && record.items.first().is_some_and(|i| i.send_to == path || record.shown_path(0) == path);
    store.ids().into_iter().rev().find(|id| store.load(id).is_ok_and(|r| of(&r)))
}

/// 開いた時の場所が、今の設定でどうなっているか
#[derive(Debug, PartialEq, Eq)]
pub enum Place {
    Same,
    /// 外してから足し直した。同じ接続先の、今の場所
    Now(String),
    /// 接続先が変わった
    Changed,
    Removed,
}

/// `places` は、設定の場所の一覧。一覧が読めなければ、変わっていないとみなす
pub fn place_of(places: &Value, target: &Target) -> Place {
    let Some(list) = places.as_array() else { return Place::Same };
    let field = |place: &Value, key: &str| place.get(key).and_then(Value::as_str).map(str::to_string);
    match list.iter().find(|p| field(p, "id").as_deref() == Some(&target.place)) {
        Some(p) if field(p, "url").as_deref() == Some(&target.base) => Place::Same,
        Some(_) => Place::Changed,
        None => list.iter().find(|p| field(p, "url").as_deref() == Some(&target.base)).and_then(|p| field(p, "id")).map_or(Place::Removed, Place::Now),
    }
}

/// コピーが `boot` より前に触ったきりで、送るものが無ければ消す（開いたままのアプリは、起動し直して残らない）。消したら true
pub fn remove_if_finished(store: &Store, id: &str, boot: u64) -> bool {
    let Ok(mut record) = store.load(id) else { return false };
    record.touched < boot && record.notices.is_empty() && unsent(store, id, &mut record).is_empty() && store.remove(id).is_ok()
}

#[cfg(test)]
mod tests;
