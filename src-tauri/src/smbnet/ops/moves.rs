//! Moves that cannot use a single server rename. Never unlink an existing destination.
use super::*;
use std::collections::BTreeMap;

fn zone_path(at: &At) -> At {
    At { share: at.share.clone(), path: format!("{}:Zone.Identifier", at.path) }
}

async fn supports_streams(conn: &Conn, at: &At) -> FsResult<bool> {
    let r = open(conn, at, &read_attrs()).await?;
    let result = match handle(&r) {
        Some(h) => h.query_fs_info::<smbrs::FileFsAttributeInformation>().await.map(|a| a.attributes.named_streams()).map_err(err),
        None => Err(FsError::new("unsupported", "共有の属性を確認できません")),
    };
    close(&r).await;
    result
}

async fn read_zone(conn: &Conn, at: &At) -> FsResult<Vec<u8>> {
    let r = open(conn, &zone_path(at), &read_data()).await?;
    let result = async {
        let Resource::File(f) = &r else { return Err(FsError::new("invalid", "印を読み込めません")) };
        let size = f.get_len().await.map_err(err)?;
        if size > 65536 { return Err(FsError::new("unsupported", "印が大きすぎます")); }
        let mut bytes = vec![0; size as usize];
        read_exact_at(f, &mut bytes, 0).await?;
        Ok(bytes)
    }.await;
    close(&r).await;
    result
}

async fn streams(conn: &Conn, at: &At) -> FsResult<Option<Vec<u8>>> {
    if !supports_streams(conn, at).await? { return Ok(None); }
    let r = open(conn, at, &read_attrs()).await?;
    let list = match handle(&r) {
        Some(h) => h.query_info::<smbrs::FileStreamInformation>().await.map_err(err),
        None => Err(FsError::new("unsupported", "追加のデータストリームを確認できません")),
    };
    close(&r).await;
    let mut zone = false;
    for s in list?.iter() {
        let name = s.stream_name.to_string();
        if name.eq_ignore_ascii_case(":Zone.Identifier:$DATA") { zone = true; }
        else if name != "::$DATA" {
            return Err(FsError::new("unsupported", format!("追加のデータストリームを移せないため元を残しました: {}{name}", at.path)));
        }
    }
    Ok(if zone { read_zone(conn, at).await.ok() } else { None })
}

pub(crate) async fn move_streams(conn: &Conn, rel: &str) -> FsResult<Option<Vec<u8>>> {
    let at = need_path(&conn.root, rel)?;
    check_parents(conn, &at).await?;
    reject_link(conn, &at).await?;
    streams(conn, &at).await
}

async fn write_zone(conn: &Conn, at: &At, data: &[u8]) -> FsResult<()> {
    if data.len() > 65536 || !supports_streams(conn, at).await? { return Ok(()); }
    let r = open(conn, &zone_path(at), &new_file_args()).await?;
    let result = match &r {
        Resource::File(f) => write_all(f, data, 0).await,
        _ => Err(FsError::new("invalid", "印を書けません")),
    };
    close(&r).await;
    result
}

pub(crate) async fn put_zone(conn: &Conn, rel: &str, data: &[u8]) -> FsResult<()> {
    let at = need_path(&conn.root, rel)?;
    check_parents(conn, &at).await?;
    reject_link(conn, &at).await?;
    write_zone(conn, &at, data).await
}

fn under(root: &At, rel: &str) -> At {
    if rel.is_empty() { root.clone() } else { root.child(rel) }
}

// Relative name -> directory flag, length and last write time.
type Tree = BTreeMap<String, (bool, u64, i64)>;

/// With `stoppable`, a job that is to stop ends the scan
async fn scan(conn: &Conn, root: &At, job: &Job, stoppable: bool) -> FsResult<Tree> {
    let mut tree = Tree::new();
    let mut todo = vec![String::new()];
    while let Some(rel) = todo.pop() {
        if stoppable {
            job.check()?;
        }
        let at = under(root, &rel);
        reject_link(conn, &at).await?;
        let r = open(conn, &at, &read_attrs()).await?;
        let item = match &r {
            Resource::File(f) => f.get_len().await.map(|size| (false, size, ms(f.handle().modified().into()))).map_err(err),
            Resource::Directory(d) => Ok((true, 0, ms(d.handle.modified().into()))),
            _ => Err(FsError::new("unsupported", "項目の種類を確認できません")),
        };
        close(&r).await;
        let item = item?;
        if item.0 {
            for (name, ..) in read_dir(conn, &at, false).await? {
                if name.contains(['/', '\\', ':']) { return Err(FsError::new("invalid", "項目名を確認できません")); }
                todo.push(if rel.is_empty() { name } else { format!("{rel}\\{name}") });
            }
        }
        tree.insert(rel, item);
        job.step();
    }
    Ok(tree)
}

async fn compare(conn: &Conn, a: &At, b: &At, size: u64, job: &Job) -> FsResult<()> {
    let x = open(conn, a, &read_data()).await?;
    let result = async {
        let y = open(conn, b, &read_data()).await?;
        let check = async {
            let (Resource::File(l), Resource::File(r)) = (&x, &y) else { return Err(changed()) };
            let len = size.min(BLOCK as u64) as usize;
            let (mut left, mut right) = (vec![0; len], vec![0; len]);
            let mut pos = 0;
            while pos < size {
                job.check()?;
                let n = (size - pos).min(BLOCK as u64) as usize;
                futures_util::try_join!(read_exact_at(l, &mut left[..n], pos), read_exact_at(r, &mut right[..n], pos))?;
                if left[..n] != right[..n] { return Err(changed()); }
                pos += n as u64;
            }
            Ok(())
        }.await;
        close(&y).await;
        check
    }.await;
    close(&x).await;
    result
}

fn changed() -> FsError {
    FsError::new("partial", "移動中に内容が変わったため、元を残しました")
}

async fn independent(conn: &Conn, from: &At, dest: &At, job: &Job) -> FsResult<()> {
    let probe = staging_at(dest);
    job.temp(&probe);
    make_dir(conn, &probe).await?;
    let name = probe.path.rsplit('\\').next().unwrap();
    let path = from.path.rsplit_once('\\').map_or_else(|| name.to_owned(), |(p, _)| format!("{p}\\{name}"));
    let seen = exists(conn, &At { share: from.share.clone(), path }).await;
    // Remove only our empty probe, never its children.
    delete_one(conn, &probe, true).await?;
    job.gone(&probe);
    if seen? { return Err(FsError::new("same_path", "二つの共有が同じフォルダを指しています")); }
    Ok(())
}

pub(super) async fn across(conn: &Conn, from: &At, to: &At, overwrite: bool, job: &Job) -> FsResult<()> {
    independent(conn, from, to, job).await?;
    let before = scan(conn, from, job, true).await?;
    job.expects(before.values().filter(|item| !item.0).map(|item| item.1).sum());
    let dir = before[""].0;
    if overwrite && exists(conn, to).await? && (dir || is_dir(conn, to).await?) {
        return Err(FsError::new("exists", "フォルダは上書きできません"));
    }
    let tmp = staging_at(to);
    let prepare = async {
        // Walk the original manifest, not a growing tree under an aliased mount.
        for (rel, &(folder, _, _)) in &before {
            job.check()?;
            let (src, dst) = (under(from, rel), under(&tmp, rel));
            let zone = streams(conn, &src).await?;
            // The staging folder is there from its first step on; a single file has this name only once it is whole
            let root = rel.is_empty();
            if root && folder { job.temp(&tmp); }
            if folder { make_dir(conn, &dst).await?; } else { copy_file(conn, &src, conn, &dst, job).await?; }
            if root && !folder { job.temp(&tmp); }
            job.made(dst.clone(), folder);
            if let Some(data) = zone { let _ = write_zone(conn, &dst, &data).await; }
        }
        let made = scan(conn, &tmp, job, true).await?;
        if before.len() != made.len() { return Err(changed()); }
        for (rel, &(folder, size, _)) in &before {
            if made.get(rel).map(|m| (m.0, m.1)) != Some((folder, size)) { return Err(changed()); }
            if !folder { compare(conn, &under(from, rel), &under(&tmp, rel), size, job).await?; }
        }
        if before != scan(conn, from, job, true).await? || made != scan(conn, &tmp, job, true).await? { return Err(changed()); }
        Ok(made)
    };
    let made = match prepare.await {
        Ok(made) => made,
        Err(_) if job.stopped() => return Err(job.give_up(conn, &tmp).await),
        Err(mut e) => {
            e.message.push_str(&format!("（一時項目が残っている場合があります: {}）", tmp.path));
            return Err(e);
        }
    };
    rename_known(conn, &tmp, to, overwrite && !dir, dir).await.map_err(|mut e| {
        e.message.push_str(&format!("（一時項目が残っている場合があります: {}）", tmp.path));
        e
    })?;
    job.gone(&tmp);
    job.arrived();
    job.if_given_up("サーバーが応答しないため、元を削除できず残っています");
    let finish = async {
        for rel in before.keys() { streams(conn, &under(from, rel)).await?; job.step(); }
        let mut published = scan(conn, to, job, false).await?;
        // Some servers change the root directory timestamp on rename.
        if dir { published.get_mut("").ok_or_else(changed)?.2 = made[""].2; }
        if made != published || before != scan(conn, from, job, false).await? { return Err(changed()); }
        for (rel, &(folder, ..)) in before.iter().rev() {
            let at = under(from, rel);
            check_parents(conn, &at).await?;
            reject_link(conn, &at).await?;
            delete_one(conn, &at, folder).await?;
            job.step();
        }
        Ok(())
    };
    finish.await.map_err(|e: FsError| FsError::new("partial", format!("元を削除できず残っています: {}", e.message)))?;
    job.if_given_up("移動しましたが、サーバーが応答しないため結果を確認できません");
    Ok(())
}
