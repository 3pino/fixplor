use super::ops::{err, locate, stage, status_code, At};
use super::pool::{parse_base, should_forget};
use smb_rpc::SmbRpcError;
use smbrs::Error as SmbError;

fn root(s: &str) -> Vec<String> {
    parse_base(s).unwrap().1
}

#[test]
fn names_go_as_utf16_and_the_bytes_of_another_place_are_refused() {
    let rel = crate::fs::name::from_bytes(b"share/a\x80");
    assert_eq!(locate(&[], &rel).unwrap_err().code, "bad_name");
    assert_eq!(locate(std::slice::from_ref(&rel), "b").unwrap_err().code, "bad_name");
    // An unpaired surrogate and a real U+FFFD are names on the server
    let surrogate = crate::fs::name::from_wide(&[0x61, 0xD800]);
    assert_eq!(locate(&[], &format!("share/{surrogate}")).unwrap().unwrap().path, surrogate);
    assert_eq!(locate(&[], "share/a\u{FFFD}").unwrap().unwrap().path, "a\u{FFFD}");
}

#[test]
fn 接続先から_ホストと指している場所を取り出す() {
    let (host, segs) = parse_base("smb://nas.local/").unwrap();
    assert_eq!(host, "nas.local");
    assert!(segs.is_empty());
    let (host, segs) = parse_base("smb://nas/public/a%20b/").unwrap();
    assert_eq!(host, "nas");
    assert_eq!(segs, vec!["public", "a b"]);
    assert!(parse_base("smb://nas/public/a%5Cb").is_err());
    assert!(parse_base("sftp://nas/").is_err());
}

#[test]
fn 共有名なしでは_いちばん上が共有の一覧で_その下が共有の中() {
    let r = root("smb://nas/");
    assert_eq!(locate(&r, "").unwrap(), None);
    assert_eq!(locate(&r, "docs").unwrap(), Some(At { share: "docs".into(), path: String::new() }));
    assert_eq!(locate(&r, "docs/a/b.txt").unwrap(), Some(At { share: "docs".into(), path: "a\\b.txt".into() }));
    assert!(locate(&r, "docs/../x").is_err());
}

#[test]
fn 共有名ありでは_共有の中が根になる() {
    let r = root("smb://nas/docs/work/");
    assert_eq!(locate(&r, "").unwrap(), Some(At { share: "docs".into(), path: "work".into() }));
    assert_eq!(locate(&r, "a/b").unwrap(), Some(At { share: "docs".into(), path: "work\\a\\b".into() }));
}

#[test]
fn ステータスは_画面が分岐に使う名前になる() {
    assert_eq!(status_code(0xC0000034), "not_found");
    assert_eq!(status_code(0xC0000022), "denied");
    assert_eq!(status_code(0xC000006D), "auth");
    assert_eq!(status_code(0xC0000035), "exists");
    assert_eq!(status_code(0xC0000101), "not_empty");
    assert_eq!(status_code(0x12345), "io");
}

#[test]
fn ワーカーの切断や送信失敗は_offline_として再接続対象になる() {
    let e = err(SmbError::MessageProcessingError("Failed to send message to worker!".into()));
    assert_eq!(e.code, "offline");
    assert!(should_forget(&e));

    let rpc = err(SmbError::RpcError(SmbRpcError::SendReceiveError(
        "Failed to send RPC request via FSCTL: Message processing failed. Failed to send message to worker!".into(),
    )));
    assert_eq!(rpc.code, "offline");
    assert!(should_forget(&rpc));

    let other_rpc = err(SmbError::RpcError(SmbRpcError::InvalidResponseData("bad")));
    assert_eq!(other_rpc.code, "io");
    assert!(should_forget(&other_rpc));

    let guest_fallback = err(SmbError::InvalidMessage("Signing may be disabled to allow guest or anonymous logins.".into()));
    assert_eq!(guest_fallback.code, "auth");
    assert!(guest_fallback.message.contains("ユーザー名を空"));
}

#[test]
fn ndr32の_netr_share_enum_の要求と応答を組み立てて解析できる() {
    use super::srvsvc::{decode_netr_share_enum_out, encode_netr_share_enum_in, ShareItem};

    let req = encode_netr_share_enum_in("nas");
    assert_eq!(req.len() % 4, 0);
    // 先頭は referent_id (0x00020000), max_count = 4 ("nas\0")
    assert_eq!(&req[0..8], &[0, 0, 2, 0, 4, 0, 0, 0]);

    // 2 件の共有（1 件目: Disk "Public" / remark "Files", 2 件目: IPC "IPC$" / remark NULL）を含む NDR32 応答
    let mut stub = Vec::new();
    let push_u32 = |b: &mut Vec<u8>, v: u32| b.extend_from_slice(&v.to_le_bytes());
    let push_str = |b: &mut Vec<u8>, s: &str| {
        let mut u: Vec<u16> = s.encode_utf16().collect();
        u.push(0);
        let n = u.len() as u32;
        b.extend_from_slice(&n.to_le_bytes());
        b.extend_from_slice(&0u32.to_le_bytes());
        b.extend_from_slice(&n.to_le_bytes());
        for c in u {
            b.extend_from_slice(&c.to_le_bytes());
        }
        while !b.len().is_multiple_of(4) {
            b.push(0);
        }
    };
    push_u32(&mut stub, 1); // level
    push_u32(&mut stub, 1); // switch_is
    push_u32(&mut stub, 0x0002_0000); // Info1 ptr
    push_u32(&mut stub, 2); // entries_read
    push_u32(&mut stub, 0x0002_0004); // buffer ptr
    push_u32(&mut stub, 2); // max_count
    // entry 0: Public (Disk = 0)
    push_u32(&mut stub, 0x0002_0008);
    push_u32(&mut stub, 0);
    push_u32(&mut stub, 0x0002_000c);
    // entry 1: IPC$ (IPC = 3 | special 0x80000000)
    push_u32(&mut stub, 0x0002_0010);
    push_u32(&mut stub, 0x8000_0003);
    push_u32(&mut stub, 0);
    // deferred strings
    push_str(&mut stub, "Public");
    push_str(&mut stub, "Files");
    push_str(&mut stub, "IPC$");
    // total_entries, resume_handle, status
    push_u32(&mut stub, 2);
    push_u32(&mut stub, 0);
    push_u32(&mut stub, 0);

    let items = decode_netr_share_enum_out(&stub).unwrap();
    assert_eq!(
        items,
        vec![
            ShareItem { name: "Public".into(), is_disk: true },
            ShareItem { name: "IPC$".into(), is_disk: false },
        ]
    );
}

#[test]
fn 失敗した段階名がエラーの先頭に付く() {
    let denied = err(SmbError::UnexpectedMessageStatus(0xC0000022));
    assert_eq!(denied.code, "denied");
    let staged = stage("open_pipe", denied);
    assert_eq!(staged.code, "denied");
    assert!(staged.message.starts_with("SMB [open_pipe]: "), "{}", staged.message);
}
