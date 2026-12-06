//! Linux で、SMB の共有を、このデバイスのパスにする（GVFS・マウント済みの CIFS を探し、無ければ `gio mount` する）。

use super::Share;
use crate::fs::{FsError, FsResult};
use std::io::{Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// `gio mount` を待つ上限
const MOUNT_TIMEOUT: Duration = Duration::from_secs(60);

fn same(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// `/proc/mounts` の 1 行の、空白などの符号（`\040` など）を戻す
fn unescape_mount(s: &str) -> String {
    let mut out = String::new();
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 4 <= b.len() && b[i + 1..i + 4].iter().all(|c| (b'0'..=b'7').contains(c)) {
            let n = u32::from(b[i + 1] - b'0') * 64 + u32::from(b[i + 2] - b'0') * 8 + u32::from(b[i + 3] - b'0');
            out.push(char::from_u32(n).unwrap_or('?'));
            i += 4;
        } else {
            let ch = s[i..].chars().next().unwrap_or('\\');
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

/// `mount.cifs` でマウント済みの、この共有のフォルダ（`/proc/mounts` の文面から探す）
pub fn find_cifs(mounts: &str, share: &Share) -> Option<PathBuf> {
    for line in mounts.lines() {
        let mut f = line.split_whitespace();
        let (Some(src), Some(dir), Some(kind)) = (f.next(), f.next(), f.next()) else { continue };
        if !matches!(kind, "cifs" | "smb3") {
            continue;
        }
        let src = unescape_mount(src);
        let mut parts = src.trim_start_matches('/').split('/');
        let (Some(h), Some(s)) = (parts.next(), parts.next()) else { continue };
        if same(h, &share.host) && same(s, &share.share) {
            return Some(PathBuf::from(unescape_mount(dir)));
        }
    }
    None
}

/// GVFS のフォルダの名前（`smb-share:server=nas,share=public`）が、この共有か
pub fn gvfs_matches(name: &str, share: &Share) -> bool {
    let Some(rest) = name.strip_prefix("smb-share:") else { return false };
    let (mut server, mut sh) = (None, None);
    for kv in rest.split(',') {
        match kv.split_once('=') {
            Some(("server", v)) => server = Some(v),
            Some(("share", v)) => sh = Some(v),
            _ => {}
        }
    }
    matches!((server, sh), (Some(h), Some(s)) if same(h, &share.host) && same(s, &share.share))
}

fn gvfs_root() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR") {
        let p = PathBuf::from(dir).join("gvfs");
        if p.is_dir() {
            return Some(p);
        }
    }
    let uid = std::fs::metadata("/proc/self").ok()?.uid();
    let p = PathBuf::from(format!("/run/user/{uid}/gvfs"));
    p.is_dir().then_some(p)
}

/// 共有が、もうマウントされていれば、そのフォルダ
fn mounted(share: &Share) -> Option<PathBuf> {
    if let Ok(text) = std::fs::read_to_string("/proc/mounts") {
        if let Some(p) = find_cifs(&text, share) {
            return Some(p);
        }
    }
    let root = gvfs_root()?;
    for e in std::fs::read_dir(&root).ok()?.flatten() {
        if gvfs_matches(&e.file_name().to_string_lossy(), share) {
            return Some(e.path());
        }
    }
    None
}

/// `gio mount` が尋ねてきたことへの答え（ユーザー名・ドメイン・パスワード）。尋ねている途中でなければ None
pub fn answer_for(output: &str, auth: Option<&(String, String)>) -> Option<String> {
    let last = output.rsplit('\n').next()?;
    if !last.trim_end().ends_with(':') {
        return None;
    }
    let l = last.to_lowercase();
    let (user, pass) = auth.map(|(u, p)| (u.as_str(), p.as_str())).unwrap_or(("", ""));
    if l.contains("password") {
        Some(format!("{pass}\n"))
    } else if l.contains("user") {
        Some(format!("{user}\n"))
    } else {
        // ドメインなど。既定のままにする
        Some("\n".into())
    }
}

/// 失敗の文面から、認証の失敗かを見分ける
pub fn failure_code(stderr: &str) -> &'static str {
    let l = stderr.to_lowercase();
    if l.contains("password") || l.contains("logon") || l.contains("authentication") || l.contains("permission denied") || l.contains("access denied") {
        "auth"
    } else if l.contains("not found") || l.contains("no such") || l.contains("unable to connect") || l.contains("timed out") || l.contains("resolve") {
        "offline"
    } else {
        "io"
    }
}

fn gio_mount(share: &Share, auth: Option<&(String, String)>) -> FsResult<()> {
    let mut cmd = Command::new("gio");
    cmd.arg("mount");
    if auth.is_none() {
        // 資格情報が無ければ、匿名（ゲスト）で
        cmd.arg("-a");
    }
    cmd.arg(format!("smb://{}/{}", share.host, share.share)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            FsError::new("unsupported", "gio（GLib）が見つかりません。gvfs を入れるか、共有を OS でマウントしてください")
        } else {
            FsError::new("io", format!("gio を起動できません: {e}"))
        }
    })?;
    let mut stdin = child.stdin.take();
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    if let Some(mut out) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut buf = [0u8; 256];
            while let Ok(n) = out.read(&mut buf) {
                if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
    }
    let started = Instant::now();
    let mut pending = String::new();
    let status = loop {
        // 尋ねられたこと（ユーザー名・パスワード）に答える
        while let Ok(chunk) = rx.try_recv() {
            pending.push_str(&String::from_utf8_lossy(&chunk));
        }
        if let (Some(answer), Some(w)) = (answer_for(&pending, auth), stdin.as_mut()) {
            let _ = w.write_all(answer.as_bytes());
            let _ = w.flush();
            pending.clear();
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => {}
            Err(e) => return Err(FsError::new("io", format!("gio を待てません: {e}"))),
        }
        if started.elapsed() > MOUNT_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            return Err(FsError::new("offline", "共有へのつなぎがタイムアウトしました"));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    if status.success() {
        return Ok(());
    }
    let mut err = String::new();
    if let Some(mut e) = child.stderr.take() {
        let _ = e.read_to_string(&mut err);
    }
    // すでにマウントされているときは、失敗ではない
    if err.to_lowercase().contains("already mounted") {
        return Ok(());
    }
    let first = err.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim().to_string();
    Err(FsError::new(failure_code(&err), format!("共有につなげませんでした: {first}")))
}

/// 共有を、このデバイスのパスにして返す（マウント済みならそれ。まだなら、マウントする）
pub fn resolve(share: &Share, auth: Option<(String, String)>) -> FsResult<String> {
    let root = match mounted(share) {
        Some(r) => r,
        None => {
            gio_mount(share, auth.as_ref())?;
            // マウントしたフォルダが現れるまで、少し待つ
            let mut found = None;
            for _ in 0..40 {
                found = mounted(share);
                if found.is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            found.ok_or_else(|| FsError::new("offline", "共有をマウントしましたが、フォルダが見つかりません"))?
        }
    };
    let mut path = root;
    for s in &share.sub {
        path.push(s);
    }
    // 入れるか確かめる（入れなければ、その理由を出す）
    std::fs::read_dir(&path).map_err(|e| FsError::io(&e, &path))?;
    Ok(path.to_string_lossy().into_owned())
}
