//! Windows の NTFS 索引サービス（任意。`windows/index/`）のクライアント。サービスは、ドライブの全部の名前をメモリに持ち、見てよいものだけを返す。
//!
//! 使えないとき（入っていない・止まっている・通信の形が違う・時間切れ）は、アプリの中のインデックス（`dirindex.rs`）で探す。
//! Windows 以外では、いつも「無い」と答える。通信の形は `windows/index/protocol.hpp` と同じにする。
#![cfg_attr(not(windows), allow(dead_code))]

use serde::Serialize;

#[cfg(windows)]
mod client;
#[cfg(windows)]
mod installer;
#[cfg(all(test, windows))]
mod live_tests;

/// サービスが受け持つドライブ（ドライブの文字ごとに 1 ビット）
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Drives {
    /// 探せる
    pub ready: u32,
    /// 初めて読んでいる途中
    pub building: u32,
    /// 件数が多く、メモリの上限に入らない
    pub too_large: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceHit {
    pub path: String,
    pub file: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Answer {
    pub drives: Drives,
    /// 上位の候補を全部確認し終えたドライブ。`drives.ready` にあってここに無いものは、一部しか返っていない
    pub complete: u32,
    pub hits: Vec<ServiceHit>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reply {
    /// サービスが無い・止まっている・通信の形が違う
    Absent,
    Cancelled,
    /// 動いているのに、答えが返らなかった
    Failed,
    Found(Answer),
}

pub struct Query<'a> {
    pub words: &'a [String],
    pub dirs_only: bool,
    pub ignores: &'a [String],
    /// この下のものは、よくある名前でも候補から落とさない（いま見ているフォルダ・ブックマークなど。`C:\a\b` の形）
    pub hints: &'a [String],
}

/// 設定の画面に出す様子
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NtfsServiceStatus {
    pub state: ServiceState,
    pub drives: Vec<String>,
    pub building: Vec<String>,
    /// 入っているサービスの版（無ければ 0）。アプリの版とは別
    pub revision: u32,
    pub update_available: bool,
    pub installer_available: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ServiceState {
    NotInstalled,
    Stopped,
    Starting,
    Active,
    /// 通信の形が違う（サービスかアプリの、どちらかが古い）
    Incompatible,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ActionOutcome {
    Completed,
    Cancelled,
}

/// 操作の失敗
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ActionError {
    /// 利用者がすることがある場合のみ、画面に出す文
    pub hint: Option<&'static str>,
    /// 原因。診断ログに残す（決めた名前と番号のみ。パスは書かない）
    pub event: &'static str,
    pub code: u32,
}

impl ActionError {
    fn new(event: &'static str, code: u32) -> Self {
        Self { hint: None, event, code }
    }
}

/// パスのドライブのビット。ドライブの文字で始まらなければ無し
pub fn path_drive_bit(path: &str) -> Option<u32> {
    match path.as_bytes() {
        [d, b':', b'\\' | b'/', ..] if d.is_ascii_alphabetic() => Some(1 << (d.to_ascii_uppercase() - b'A')),
        _ => None,
    }
}

#[cfg(windows)]
pub use client::{drives, search};
#[cfg(windows)]
pub use installer::{install, installed, start, status, uninstall};

#[cfg(not(windows))]
pub fn drives() -> Drives {
    Drives::default()
}

#[cfg(not(windows))]
pub fn search(_query: &Query<'_>, _cancel: &std::sync::atomic::AtomicBool) -> Reply {
    Reply::Absent
}

#[cfg(not(windows))]
mod unsupported {
    use super::{ActionError, ActionOutcome, NtfsServiceStatus};
    pub fn status() -> Option<NtfsServiceStatus> {
        None
    }
    pub fn installed() -> bool {
        false
    }
    pub fn install() -> Result<ActionOutcome, ActionError> {
        Err(ActionError::new("ntfs-unsupported", 0))
    }
    pub use install as start;
    pub use install as uninstall;
}
#[cfg(not(windows))]
pub use unsupported::{install, installed, start, status, uninstall};

#[cfg(any(windows, test))]
mod protocol {
    use super::{path_drive_bit, Answer, Drives, Query, ServiceHit};

    pub const MAX_RESPONSE: usize = 256 * 1024;
    const HEADER: usize = 28;
    const MAX_REQUEST: usize = 64 * 1024;
    const MAX_WORDS: usize = 16;
    const MAX_IGNORES: usize = 64;
    const MAX_HINTS: usize = 16;
    const MAX_TEXT: usize = 1024;
    const MAX_HITS: u32 = 256;

    /// `None` は、サービスの様子だけを聞く依頼。送りきれない語・除外は省く（返ってきたものは、呼ぶ側がもう一度照らし合わせる）
    pub fn encode(query: Option<&Query<'_>>) -> Option<Vec<u8>> {
        let usable = |list: &[String], limit: usize| -> Vec<Vec<u8>> { list.iter().map(|s| s.trim()).filter(|s| !s.is_empty() && s.len() <= MAX_TEXT && !s.bytes().any(|b| b < 32)).take(limit).map(|s| s.as_bytes().to_vec()).collect() };
        let (op, lists) = match query {
            None => (0, [Vec::new(), Vec::new(), Vec::new()]),
            Some(q) => (if q.dirs_only { 2 } else { 1 }, [usable(q.words, MAX_WORDS), usable(q.ignores, MAX_IGNORES), usable(q.hints, MAX_HINTS)]),
        };
        if query.is_some() && lists[0].is_empty() {
            return None;
        }
        let mut out = b"FXI3\0\0\0\0".to_vec();
        out.push(op);
        out.extend(lists.iter().map(|l| l.len() as u8));
        for s in lists.iter().flatten() {
            out.extend((s.len() as u16).to_le_bytes());
            out.extend(s);
        }
        let size = out.len() as u32;
        out[4..8].copy_from_slice(&size.to_le_bytes());
        (out.len() <= MAX_REQUEST).then_some(out)
    }

    fn u32_at(buf: &[u8], at: usize) -> Option<u32> {
        Some(u32::from_le_bytes(buf.get(at..at + 4)?.try_into().ok()?))
    }

    /// 届いた分に答えの全部があるか。形が違えば `Err`
    pub fn is_whole(buf: &[u8]) -> Result<bool, ()> {
        let Some(size) = u32_at(buf, 4) else { return Ok(false) };
        if !buf.starts_with(b"FXR3") || size as usize > MAX_RESPONSE || buf.len() > size as usize {
            return Err(());
        }
        Ok(buf.len() == size as usize)
    }

    pub fn decode(buf: &[u8]) -> Option<Answer> {
        if is_whole(buf) != Ok(true) {
            return None;
        }
        let drives = Drives { ready: u32_at(buf, 8)?, building: u32_at(buf, 12)?, too_large: u32_at(buf, 16)? };
        let complete = u32_at(buf, 20)?;
        let count = u32_at(buf, 24)?;
        if count > MAX_HITS || complete & !drives.ready != 0 {
            return None;
        }
        let mut rest = &buf[HEADER..];
        let mut hits = Vec::with_capacity(count as usize);
        for _ in 0..count {
            let [a, b, file @ (0 | 1), tail @ ..] = rest else { return None };
            let (path, tail) = tail.split_at_checked(u16::from_le_bytes([*a, *b]) as usize)?;
            let path = std::str::from_utf8(path).ok()?;
            if path_drive_bit(path).is_none() || path.bytes().any(|b| b < 32 || b == b'/') {
                return None;
            }
            hits.push(ServiceHit { path: path.to_string(), file: *file == 1 });
            rest = tail;
        }
        rest.is_empty().then_some(Answer { drives, complete, hits })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ドライブのビット() {
        assert_eq!(path_drive_bit(r"C:\Users"), Some(1 << 2));
        assert_eq!(path_drive_bit("d:/data"), Some(1 << 3));
        for none in ["/home/me", r"\\server\share", "C:", "請:\\"] {
            assert_eq!(path_drive_bit(none), None, "{none}");
        }
    }

    #[test]
    fn 依頼の形() {
        assert_eq!(protocol::encode(None).unwrap(), b"FXI3\x0c\0\0\0\0\0\0\0");
        let (words, ignores) = (["ab".to_string(), " ".into()], [".*".to_string(), "x".repeat(2000)]);
        let q = Query { words: &words, dirs_only: true, ignores: &ignores, hints: &[] };
        assert_eq!(protocol::encode(Some(&q)).unwrap(), b"FXI3\x14\0\0\0\x02\x01\x01\0\x02\0ab\x02\0.*");
        assert!(protocol::encode(Some(&Query { words: &[], dirs_only: false, ignores: &[], hints: &[] })).is_none());
    }

    fn response(complete: u32, path: &str) -> Vec<u8> {
        let mut out = b"FXR3\0\0\0\0".to_vec();
        for n in [4u32, 8, 16, complete, 1] {
            out.extend(n.to_le_bytes());
        }
        out.extend((path.len() as u16).to_le_bytes());
        out.push(1);
        out.extend(path.as_bytes());
        let size = out.len() as u32;
        out[4..8].copy_from_slice(&size.to_le_bytes());
        out
    }

    #[test]
    fn 答えの形_途中までの答えや違う形は受け取らない() {
        let whole = response(4, r"C:\請求書.pdf");
        let answer = protocol::decode(&whole).unwrap();
        assert_eq!(answer.drives, Drives { ready: 4, building: 8, too_large: 16 });
        assert_eq!((answer.complete, &answer.hits[..]), (4, &[ServiceHit { path: r"C:\請求書.pdf".into(), file: true }][..]));
        for n in 0..whole.len() {
            assert_eq!(protocol::is_whole(&whole[..n]), Ok(false));
            assert!(protocol::decode(&whole[..n]).is_none());
        }
        let mut other = whole.clone();
        other[3] = b'2';
        assert!(protocol::is_whole(&other).is_err());
        assert!(protocol::decode(&[&whole[..], b"x"].concat()).is_none());
        assert!(protocol::decode(&response(1, r"C:\a")).is_none(), "受け持たないドライブを終えたことにはできない");
        for path in [r"\\server\x", "C:\\a\nb", "/etc"] {
            assert!(protocol::decode(&response(4, path)).is_none(), "{path}");
        }
    }
}
