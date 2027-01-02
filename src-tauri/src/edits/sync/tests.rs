use super::*;
use crate::edits::server::{Proto, Target};
use crate::webdav::commands::never;
use futures_util::future::BoxFuture;
use std::collections::BTreeMap;
use std::sync::Mutex;

/// メモリの中のサーバー
#[derive(Default)]
struct Fake {
    /// パス → (中身, 書いた回数)
    files: Mutex<BTreeMap<String, (Vec<u8>, u64)>>,
    /// 版が大きさだけ（同じ大きさの書き換えを、版では見分けられない）
    weak: bool,
    offline: Mutex<bool>,
    /// 書けたが、返事が届かない
    lose_reply: Mutex<bool>,
    puts: Mutex<Vec<String>>,
}

impl Fake {
    fn write(&self, path: &str, body: &str) {
        let mut files = self.files.lock().unwrap();
        let rev = files.get(path).map_or(0, |f| f.1) + 1;
        files.insert(path.into(), (body.into(), rev));
    }

    fn read(&self, path: &str) -> Option<String> {
        self.files.lock().unwrap().get(path).map(|f| String::from_utf8(f.0.clone()).unwrap())
    }

    fn version(&self, path: &str) -> Option<Version> {
        self.files.lock().unwrap().get(path).map(|(body, rev)| match self.weak {
            true => Version { tag: body.len().to_string(), strong: false },
            false => Version { tag: rev.to_string(), strong: true },
        })
    }

    fn reachable(&self) -> FsResult<()> {
        match *self.offline.lock().unwrap() {
            true => Err(FsError::new("offline", "接続できません")),
            false => Ok(()),
        }
    }
}

impl Server for Fake {
    fn stat<'a>(&'a self, _: &'a Target, path: &'a str) -> BoxFuture<'a, FsResult<Option<Version>>> {
        Box::pin(async move {
            self.reachable()?;
            Ok(self.version(path))
        })
    }

    fn fetch<'a>(&'a self, _: &'a Target, path: &'a str, dest: &'a Path, _: Option<Progress>) -> BoxFuture<'a, FsResult<()>> {
        Box::pin(async move {
            self.reachable()?;
            let body = self.files.lock().unwrap().get(path).map(|f| f.0.clone()).ok_or_else(|| FsError::new("not_found", "無い"))?;
            std::fs::write(dest, body).map_err(|e| FsError::io(&e, dest))
        })
    }

    fn put<'a>(&'a self, _: &'a Target, path: &'a str, src: &'a Path, over: Option<&'a Version>, _: Option<Progress>, _: Stop) -> BoxFuture<'a, FsResult<Version>> {
        Box::pin(async move {
            self.reachable()?;
            let now = self.version(path);
            match (over, &now) {
                (None, Some(_)) => return Err(FsError::new("exists", "ある")),
                (Some(want), now) if now.as_ref() != Some(want) => return Err(FsError::new("precondition", "変わった")),
                _ => {}
            }
            self.puts.lock().unwrap().push(path.to_string());
            self.write(path, &std::fs::read_to_string(src).unwrap());
            if *self.lose_reply.lock().unwrap() {
                return Err(FsError::new("offline", "返事がありません"));
            }
            Ok(self.version(path).unwrap())
        })
    }
}

const LABEL: &str = "PC 2027-01-02 1530";
const OTHER: &str = "docs/note (PC 2027-01-02 1530).txt";

struct Case {
    _dir: tempfile::TempDir,
    store: Store,
    server: Fake,
    id: String,
}

impl Case {
    /// サーバーの `docs/note.txt`（中身 `first`）を開いたところ
    fn open(server: Fake) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let store = Store { root: dir.path().join("edits") };
        server.write("docs/note.txt", "first");
        let id = store.create().unwrap();
        let file = store.file(&id, "note.txt").unwrap();
        std::fs::write(&file, "first").unwrap();
        let item = Item { local: "note.txt".into(), send_to: "docs/note.txt".into(), base: server.version("docs/note.txt"), base_hash: Some(hash_file(&file).unwrap()), error: None, diverted_from: None };
        let target = Target { proto: Proto::Dav, place: "p".into(), base: "https://example.invalid/".into() };
        store.save(&id, &Record { target, place_name: "場所".into(), path: "docs/note.txt".into(), items: vec![item], touched: now_ms(), notices: Vec::new() }).unwrap();
        Self { _dir: dir, store, server, id }
    }

    fn edit(&self, file: &str, body: &str) {
        std::fs::write(self.store.files(&self.id).join(file), body).unwrap();
    }

    async fn send(&self) -> FsResult<()> {
        send(&self.server, &self.store, &self.id, LABEL, None, never()).await
    }

    fn record(&self) -> Record {
        self.store.load(&self.id).unwrap()
    }

    fn dirty(&self) -> bool {
        !unsent(&self.store, &self.id, &mut self.record()).is_empty()
    }

    fn puts(&self) -> Vec<String> {
        self.server.puts.lock().unwrap().clone()
    }
}

#[tokio::test]
async fn an_unchanged_copy_sends_nothing() {
    let case = Case::open(Fake::default());
    case.send().await.unwrap();
    assert!(case.puts().is_empty());
    assert!(!case.dirty());
}

#[tokio::test]
async fn each_save_reaches_the_file_it_was_opened_from() {
    let case = Case::open(Fake::default());
    for body in ["second", "third"] {
        case.edit("note.txt", body);
        assert!(case.dirty());
        case.send().await.unwrap();
        assert_eq!(case.server.read("docs/note.txt").as_deref(), Some(body));
        assert!(!case.dirty());
    }
    assert_eq!(case.puts(), ["docs/note.txt", "docs/note.txt"]);
    assert!(case.record().notices.is_empty());
}

#[tokio::test]
async fn a_change_by_someone_else_stays_and_ours_is_saved_beside_it() {
    let case = Case::open(Fake::default());
    case.server.write("docs/note.txt", "theirs");
    case.edit("note.txt", "mine");
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("theirs"));
    assert_eq!(case.server.read(OTHER).as_deref(), Some("mine"));
    assert_eq!(case.record().notices, [Notice::Diverted { name: "note.txt".into(), saved: "note (PC 2027-01-02 1530).txt".into() }]);
    // 次の保存も、別の名前へ
    case.edit("note.txt", "mine again");
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("theirs"));
    assert_eq!(case.server.read(OTHER).as_deref(), Some("mine again"));
    assert_eq!(case.record().notices.len(), 1);
    // 送れないあいだの印は、変更が入るほうのファイル
    case.edit("note.txt", "mine, offline");
    *case.server.offline.lock().unwrap() = true;
    assert!(case.send().await.is_err());
    assert_eq!(case.record().shown_path(0), OTHER);
}

#[tokio::test]
async fn a_file_deleted_on_the_server_is_not_brought_back_under_its_name() {
    let case = Case::open(Fake::default());
    case.server.files.lock().unwrap().clear();
    case.edit("note.txt", "mine");
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/note.txt"), None);
    assert_eq!(case.server.read(OTHER).as_deref(), Some("mine"));
}

#[tokio::test]
async fn an_unsent_change_is_kept_and_sent_later() {
    let case = Case::open(Fake::default());
    case.edit("note.txt", "mine");
    *case.server.offline.lock().unwrap() = true;
    assert_eq!(case.send().await.unwrap_err().code, "offline");
    assert_eq!(case.send().await.unwrap_err().code, "offline");
    assert!(case.dirty());
    let record = case.record();
    assert_eq!(record.items[0].error.as_ref().unwrap().code, "offline");
    assert_eq!(record.notices.len(), 1, "{:?}", record.notices);
    assert_eq!(record.shown_path(0), "docs/note.txt");
    *case.server.offline.lock().unwrap() = false;
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("mine"));
    assert!(case.record().items[0].error.is_none());
    assert!(!case.dirty());
}

#[tokio::test]
async fn a_write_whose_reply_was_lost_is_not_taken_for_a_change_by_someone_else() {
    let case = Case::open(Fake::default());
    case.edit("note.txt", "mine");
    *case.server.lose_reply.lock().unwrap() = true;
    assert!(case.send().await.is_err());
    *case.server.lose_reply.lock().unwrap() = false;
    case.send().await.unwrap();
    assert_eq!(case.puts(), ["docs/note.txt"]);
    assert_eq!(case.server.read(OTHER), None);
    assert!(!case.dirty());
}

#[tokio::test]
async fn a_version_that_does_not_show_every_write_is_checked_by_the_content() {
    let case = Case::open(Fake { weak: true, ..Fake::default() });
    // 同じ大きさの書き換え（版は変わらない）
    case.server.write("docs/note.txt", "FIRST");
    case.edit("note.txt", "mine!");
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("FIRST"));
    assert_eq!(case.server.read(OTHER).as_deref(), Some("mine!"));

    let same = Case::open(Fake { weak: true, ..Fake::default() });
    same.edit("note.txt", "mine!");
    same.send().await.unwrap();
    assert_eq!(same.server.read("docs/note.txt").as_deref(), Some("mine!"));
    assert_eq!(same.server.read(OTHER), None);
}

#[tokio::test]
async fn a_file_saved_under_another_name_is_sent_too() {
    let case = Case::open(Fake::default());
    case.edit("copy.txt", "as another");
    for temp in [".~lock.note.txt#", "~$note.txt", "note.txt~", "5C8E2000", "save.tmp", "#note.txt#", ".note.txt.swp"] {
        case.edit(temp, "x");
    }
    case.send().await.unwrap();
    assert_eq!(case.puts(), ["docs/copy.txt"]);
    assert_eq!(case.server.read("docs/copy.txt").as_deref(), Some("as another"));
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("first"));
}

#[tokio::test]
async fn saving_as_a_name_that_is_taken_on_the_server_does_not_replace_it() {
    let case = Case::open(Fake::default());
    case.server.write("docs/copy.txt", "theirs");
    case.edit("copy.txt", "mine");
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/copy.txt").as_deref(), Some("theirs"));
    assert_eq!(case.server.read("docs/copy (PC 2027-01-02 1530).txt").as_deref(), Some("mine"));
}

#[tokio::test]
async fn a_copy_is_removed_only_after_a_restart_of_the_device_and_with_nothing_to_send() {
    let case = Case::open(Fake::default());
    let (before, after) = (case.record().touched, case.record().touched + 1);
    assert!(!remove_if_finished(&case.store, &case.id, before));
    case.edit("note.txt", "not sent yet");
    assert!(!remove_if_finished(&case.store, &case.id, after));
    case.send().await.unwrap();
    assert!(remove_if_finished(&case.store, &case.id, case.record().touched + 1));
    assert!(case.store.ids().is_empty());
}

#[test]
fn another_name_keeps_the_extension_and_fits_in_a_file_system() {
    assert_eq!(other_name("a/b/note.txt", "PC", 1), "a/b/note (PC).txt");
    assert_eq!(other_name("note.txt", "PC", 2), "note (PC 2).txt");
    assert_eq!(other_name(".env", "PC", 1), ".env (PC)");
    assert_eq!(other_name("Makefile", "PC", 1), "Makefile (PC)");
    let long = format!("{}.txt", "長".repeat(120));
    let other = other_name(&long, "PC 2027-01-02 1530", 1);
    assert!(other.len() <= NAME_LIMIT && other.ends_with(" (PC 2027-01-02 1530).txt"), "{other}");
}
