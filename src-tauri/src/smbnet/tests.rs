use super::ops::{locate, status_code, At};
use super::pool::parse_base;

fn root(s: &str) -> Vec<String> {
    parse_base(s).unwrap().1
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
