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
    /// 送っている途中で切れて、このバイト数までがファイルに残る
    cut_after: Mutex<Option<usize>>,
    /// 切れるのは、このパスへの書き込みのみ
    cut_only: Mutex<Option<&'static str>>,
    /// `If-None-Match` を無視する（同じ名前があっても上書きする）
    overwrites: bool,
    /// 書く前に、この理由で断る
    refuse: Mutex<Option<&'static str>>,
    /// 次の書き込みの直前に、他の人がこの内容を書く
    theirs_first: Mutex<Option<&'static str>>,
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
            if let Some(theirs) = self.theirs_first.lock().unwrap().take() {
                self.write(path, theirs);
            }
            let now = self.version(path);
            match (over, &now) {
                (None, Some(_)) if !self.overwrites => return Err(FsError::new("exists", "ある")),
                (Some(want), now) if now.as_ref() != Some(want) => return Err(FsError::new("precondition", "変わった")),
                _ => {}
            }
            self.puts.lock().unwrap().push(path.to_string());
            let body = std::fs::read_to_string(src).map_err(|e| FsError::io(&e, src))?;
            if let Some(code) = *self.refuse.lock().unwrap() {
                return Err(FsError::new(code, "断られた"));
            }
            let cut = self.cut_only.lock().unwrap().is_none_or(|only| only == path);
            if let Some(n) = self.cut_after.lock().unwrap().filter(|_| cut) {
                self.write(path, &body[..n.min(body.len())]);
                return Err(FsError::new("offline", "切れた"));
            }
            self.write(path, &body);
            if *self.lose_reply.lock().unwrap() {
                return Err(FsError::new("offline", "返事がありません"));
            }
            Ok(self.version(path).unwrap())
        })
    }
}

const LABEL: &str = "PC 2027-01-02 1530";
const OTHER: &str = "docs/note (PC 2027-01-02 1530).txt";
const ASIDE: &str = "docs/note (上書き前 PC 2027-01-02 1530).txt";

fn target() -> Target {
    Target { proto: Proto::Dav, place: "p".into(), base: "https://example.invalid/".into() }
}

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
        let item = Item { local: "note.txt".into(), send_to: "docs/note.txt".into(), base: server.version("docs/note.txt"), base_hash: Some(hash_file(&file).unwrap()), ..Item::default() };
        store.save(&id, &Record { target: target(), place_name: "場所".into(), path: "docs/note.txt".into(), items: vec![item], touched: now_ms(), notices: Vec::new() }).unwrap();
        Self { _dir: dir, store, server, id }
    }

    fn edit(&self, file: &str, body: &str) {
        std::fs::write(self.store.files(&self.id).join(file), body).unwrap();
    }

    async fn send(&self) -> FsResult<()> {
        send(&self.server, &self.store, &self.id, LABEL, None, never(), &|record, index| !automatic(record, index)).await
    }

    /// 未送信に出るファイルと、勝手に送るか
    fn listed(&self) -> Vec<(String, bool)> {
        let mut record = self.record();
        unsent(&self.store, &self.id, &mut record).into_iter().map(|(i, item)| (item.local, automatic(&record, i))).collect()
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
    let names = ["copy.txt", ".env", ".gitignore", "~memo.txt", "note (2).txt", "memo"];
    for file in names {
        case.edit(file, "as another");
    }
    case.send().await.unwrap();
    for file in names {
        assert_eq!(case.server.read(&format!("docs/{file}")).as_deref(), Some("as another"), "{file}");
    }
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("first"));
}

#[tokio::test]
async fn a_name_that_may_be_temporary_stays_listed_and_is_sent_when_asked() {
    let case = Case::open(Fake::default());
    let temporary = ["report.tmp", "20270102", "5C8E2000", "note.txt~", "#note.txt#", "note.txt.new", ".note.txt.Ab12Cd", ".goutputstream-AB12CD"];
    for file in temporary {
        case.edit(file, "x");
    }
    std::fs::create_dir(case.store.files(&case.id).join("sub")).unwrap();
    case.edit("sub/inside.txt", "x");
    for lock in [".~lock.note.txt#", "~$note.txt", ".note.txt.swp", ".#note.txt", ".note.txt.kate-swp"] {
        case.edit(lock, "x");
    }
    case.send().await.unwrap();
    assert!(case.puts().is_empty(), "{:?}", case.puts());
    let mut listed: Vec<&str> = temporary.to_vec();
    listed.push("sub/inside.txt");
    listed.sort();
    assert_eq!(case.listed(), listed.iter().map(|f| (f.to_string(), false)).collect::<Vec<_>>());
    // 送っていないものがあるコピーは、起動し直した後も消さない
    assert!(!remove_if_finished(&case.store, &case.id, case.record().touched + 1));
    assert!(case.store.files(&case.id).join("report.tmp").is_file());

    request(&case.store, &case.id, "20270102").unwrap();
    case.send().await.unwrap();
    assert_eq!(case.puts(), ["docs/20270102"]);
    // 一度送ったものは、その後の変更も送る
    case.edit("20270102", "y");
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/20270102").as_deref(), Some("y"));
}

#[tokio::test]
async fn deleting_one_unsent_file_keeps_the_others() {
    let case = Case::open(Fake::default());
    *case.server.offline.lock().unwrap() = true;
    case.edit("note.txt", "mine");
    case.edit("report-final.txt", "a whole new report");
    assert!(case.send().await.is_err());
    assert!(!discard(&case.store, &case.id, "note.txt").unwrap());
    assert_eq!(case.listed(), [("report-final.txt".to_string(), true)]);
    *case.server.offline.lock().unwrap() = false;
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/report-final.txt").as_deref(), Some("a whole new report"));
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("first"));
}

#[tokio::test]
async fn deleting_the_other_file_keeps_the_opened_one_and_the_last_one_removes_the_copy() {
    let case = Case::open(Fake::default());
    case.edit("note.txt", "mine");
    case.edit("draft.tmp", "x");
    assert!(!discard(&case.store, &case.id, "draft.tmp").unwrap());
    assert_eq!(case.record().items.len(), 1);
    assert_eq!(case.listed(), [("note.txt".to_string(), true)]);
    assert!(discard(&case.store, &case.id, "note.txt").unwrap());
    assert!(case.store.ids().is_empty());
}

#[tokio::test]
async fn a_half_written_file_left_by_our_own_send_is_replaced_and_not_taken_for_a_change_by_someone_else() {
    // 同じ内容の送り直し・さらに保存してから・開いたときの内容に戻してから
    for again in ["the whole of mine", "mine, saved once more", "first"] {
        let case = Case::open(Fake::default());
        case.edit("note.txt", "the whole of mine");
        case.edit("copy.txt", "the whole of the copy");
        *case.server.cut_after.lock().unwrap() = Some(6);
        assert!(case.send().await.is_err());
        assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("the wh"));
        *case.server.cut_after.lock().unwrap() = None;
        case.edit("note.txt", again);
        case.send().await.unwrap();
        assert_eq!(case.server.read("docs/note.txt").as_deref(), Some(again));
        assert_eq!(case.server.read("docs/copy.txt").as_deref(), Some("the whole of the copy"));
        // 書きかけと見分けられないので、残してから上書きする
        assert_eq!(case.server.read(ASIDE).as_deref(), Some("the wh"));
        assert_eq!(case.server.read("docs/copy (上書き前 PC 2027-01-02 1530).txt").as_deref(), Some("the wh"));
        assert_eq!(case.server.files.lock().unwrap().len(), 4, "{again}");
        assert_eq!(case.server.read(OTHER), None);
        assert!(!case.dirty());
        assert!(!std::fs::read_dir(case.store.dir(&case.id)).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with("sending-")));
    }
}

#[tokio::test]
async fn a_change_by_someone_else_after_an_interrupted_send_still_stays() {
    let case = Case::open(Fake::default());
    case.edit("note.txt", "mine");
    *case.server.cut_after.lock().unwrap() = Some(2);
    assert!(case.send().await.is_err());
    *case.server.cut_after.lock().unwrap() = None;
    case.server.write("docs/note.txt", "theirs");
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("theirs"));
    assert_eq!(case.server.read(OTHER).as_deref(), Some("mine"));
}

/// 送信が `first line` の書き込みの途中で切れた後、他の人が `theirs` にした
async fn cut_short_by_someone_else(theirs: &str) -> Case {
    cut_short_on(Fake::default(), theirs).await
}

async fn cut_short_on(server: Fake, theirs: &str) -> Case {
    let case = Case::open(server);
    case.edit("note.txt", "line 1\nline 2\nline 3\n");
    *case.server.cut_after.lock().unwrap() = Some(3);
    assert!(case.send().await.is_err());
    *case.server.cut_after.lock().unwrap() = None;
    case.server.write("docs/note.txt", theirs);
    case
}

#[tokio::test]
async fn a_file_someone_else_emptied_or_cut_short_is_kept_beside_before_we_write_over_it() {
    for theirs in ["", "line 1\n"] {
        let case = cut_short_by_someone_else(theirs).await;
        case.send().await.unwrap();
        assert_eq!(case.server.read(ASIDE).as_deref(), Some(theirs), "{theirs:?}");
        assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("line 1\nline 2\nline 3\n"));
        assert!(case.record().notices.contains(&Notice::Kept { name: "note.txt".into(), saved: "note (上書き前 PC 2027-01-02 1530).txt".into() }));
        assert!(!case.dirty());
        assert_eq!(kept(&case), 0);
        assert!(!case.store.dir(&case.id).join("aside").exists());
    }
}

#[tokio::test]
async fn what_was_kept_beside_stays_on_a_server_which_overwrites_a_name_it_has() {
    let case = cut_short_on(Fake { overwrites: true, ..Fake::default() }, "line 1\n").await;
    // 送り直しが、同じ 1 分の間に 2 回とも切れる
    *case.server.cut_after.lock().unwrap() = Some(3);
    *case.server.cut_only.lock().unwrap() = Some("docs/note.txt");
    assert!(case.send().await.is_err());
    assert!(case.send().await.is_err());
    assert_eq!(case.server.read(ASIDE).as_deref(), Some("line 1\n"));
    *case.server.cut_after.lock().unwrap() = None;
    case.send().await.unwrap();
    assert_eq!(case.server.read(ASIDE).as_deref(), Some("line 1\n"));
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("line 1\nline 2\nline 3\n"));
}

#[tokio::test]
async fn the_file_is_not_written_over_while_it_cannot_be_kept_beside() {
    let case = cut_short_by_someone_else("line 1\n").await;
    *case.server.refuse.lock().unwrap() = Some("denied");
    assert_eq!(case.send().await.unwrap_err().code, "denied");
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("line 1\n"));
    assert_eq!(case.server.read(ASIDE), None);
    // 残せたが返事が届かないと、上書きは次の機会。残したものは、もう一度は作らない
    *case.server.refuse.lock().unwrap() = None;
    *case.server.lose_reply.lock().unwrap() = true;
    assert!(case.send().await.is_err());
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("line 1\n"));
    *case.server.lose_reply.lock().unwrap() = false;
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("line 1\nline 2\nline 3\n"));
    assert_eq!(case.server.read(ASIDE).as_deref(), Some("line 1\n"));
    assert_eq!(case.server.files.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn someone_else_writing_while_we_send_again_does_not_lose_what_we_are_sending() {
    let case = Case::open(Fake::default());
    case.edit("note.txt", "mine");
    *case.server.refuse.lock().unwrap() = Some("offline");
    assert!(case.send().await.is_err());
    *case.server.refuse.lock().unwrap() = None;
    *case.server.theirs_first.lock().unwrap() = Some("theirs");
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("theirs"));
    assert_eq!(case.server.read(OTHER).as_deref(), Some("mine"));
}

#[tokio::test]
async fn only_webdav_keeps_the_contents_it_could_not_send() {
    for (proto, files) in [(Proto::Dav, 3), (Proto::Sftp, 0), (Proto::Ftp, 0), (Proto::Smbnet, 0)] {
        let case = Case::open(Fake::default());
        let mut record = case.record();
        record.target.proto = proto;
        case.store.save(&case.id, &record).unwrap();
        *case.server.refuse.lock().unwrap() = Some("server");
        for text in ["one", "two", "three"] {
            case.edit("note.txt", text);
            assert!(case.send().await.is_err());
        }
        assert_eq!(kept(&case), files, "{proto:?}");
        *case.server.refuse.lock().unwrap() = None;
        case.send().await.unwrap();
        assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("three"));
        assert_eq!(kept(&case), 0);
    }
}

#[tokio::test]
async fn a_write_whose_reply_was_lost_is_replaced_by_the_next_save() {
    let case = Case::open(Fake::default());
    case.edit("note.txt", "mine");
    *case.server.lose_reply.lock().unwrap() = true;
    assert!(case.send().await.is_err());
    *case.server.lose_reply.lock().unwrap() = false;
    case.edit("note.txt", "mine, saved once more");
    case.send().await.unwrap();
    assert_eq!(case.server.read("docs/note.txt").as_deref(), Some("mine, saved once more"));
    assert_eq!(case.server.read(OTHER), None);
}

fn kept(case: &Case) -> usize {
    std::fs::read_dir(case.store.dir(&case.id)).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with("sending-")).count()
}

#[tokio::test]
async fn what_the_server_refused_before_writing_is_not_kept() {
    let case = Case::open(Fake::default());
    *case.server.refuse.lock().unwrap() = Some("denied");
    for text in ["one", "two", "three"] {
        case.edit("note.txt", text);
        assert_eq!(case.send().await.unwrap_err().code, "denied");
    }
    assert_eq!(kept(&case), 0);
    assert!(case.record().items[0].unconfirmed.is_empty());
}

#[tokio::test]
async fn a_file_that_is_being_written_is_not_sent() {
    let case = Case::open(Fake::default());
    case.edit("note.txt", "half");
    send(&case.server, &case.store, &case.id, LABEL, None, never(), &|_, _| true).await.unwrap();
    assert!(case.puts().is_empty());
    assert!(case.dirty());
}

#[test]
fn an_opened_file_is_sent_whatever_its_name() {
    let item = |local: &str| Item { local: local.into(), ..Item::default() };
    let record = Record { target: target(), place_name: String::new(), path: "a.tmp".into(), items: vec![item("a.tmp"), item("b.tmp"), item("a.tmp.bak")], touched: 0, notices: Vec::new() };
    assert_eq!((0..3).map(|i| automatic(&record, i)).collect::<Vec<_>>(), [true, false, false]);
}

#[tokio::test]
async fn reopening_finds_the_copy_that_could_not_be_sent_under_the_name_it_was_opened_with() {
    let case = Case::open(Fake::default());
    case.server.write("docs/note.txt", "theirs");
    case.edit("note.txt", "mine");
    *case.server.cut_after.lock().unwrap() = Some(0);
    assert!(case.send().await.is_err());
    assert_eq!(case.record().items[0].send_to, OTHER);
    assert_eq!(copy_of(&case.store, &target(), "docs/note.txt"), Some(case.id.clone()));
    assert_eq!(copy_of(&case.store, &target(), OTHER), Some(case.id.clone()));
    // 別の名前へ送れた後は、元の名前は他の人のファイル
    *case.server.cut_after.lock().unwrap() = None;
    case.send().await.unwrap();
    assert_eq!(copy_of(&case.store, &target(), "docs/note.txt"), None);
}

#[test]
fn the_place_a_copy_came_from_is_looked_up_in_the_settings() {
    let places = serde_json::json!([{ "id": "p", "name": "a", "url": "https://example.invalid/" }, { "id": "q", "name": "b", "url": "https://example.invalid/b/" }]);
    let at = |place: &str, base: &str| place_of(&places, &Target { proto: Proto::Dav, place: place.into(), base: base.into() });
    assert_eq!(at("p", "https://example.invalid/"), Place::Same);
    assert_eq!(at("p", "https://old.invalid/"), Place::Changed);
    assert_eq!(at("gone", "https://example.invalid/b/"), Place::Now("q".into()));
    assert_eq!(at("gone", "https://old.invalid/"), Place::Removed);
    assert_eq!(place_of(&serde_json::Value::Null, &target()), Place::Same);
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
