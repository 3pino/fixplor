//! One copy or move: whether it is to stop, how far it is, and what it has made.

use super::{delete_one, At, Conn};
use crate::fs::{FsError, FsResult};
use crate::webdav::commands::{aborted, Stop};
use crate::webdav::Progress;
use futures_util::FutureExt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

pub(crate) struct Job {
    stop: Stop,
    progress: Option<Progress>,
    done: AtomicU64,
    total: AtomicU64,
    /// Items whose creation the server confirmed, each with whether it is a folder. A folder comes before what is in it
    made: Mutex<Vec<(At, bool)>>,
    /// Something this job made could not be removed
    stuck: AtomicBool,
}

impl Job {
    pub fn new(stop: Stop, progress: Option<Progress>) -> Self {
        Self { stop, progress, done: AtomicU64::new(0), total: AtomicU64::new(0), made: Mutex::default(), stuck: AtomicBool::new(false) }
    }

    pub fn stopped(&self) -> bool {
        self.stop.clone().now_or_never().is_some()
    }

    pub fn check(&self) -> FsResult<()> {
        if self.stopped() {
            Err(aborted())
        } else {
            Ok(())
        }
    }

    /// The job carries at least this many bytes
    pub fn expects(&self, total: u64) {
        self.total.fetch_max(total, Ordering::Relaxed);
    }

    pub fn carried(&self, bytes: u64) {
        let done = self.done.fetch_add(bytes, Ordering::Relaxed) + bytes;
        if let Some(p) = &self.progress {
            p(done, self.total.load(Ordering::Relaxed).max(done));
        }
    }

    /// Bytes counted by a way of copying that gave up, and will be carried again
    pub fn retract(&self, bytes: u64) {
        self.done.fetch_sub(bytes, Ordering::Relaxed);
    }

    pub fn made(&self, at: At, dir: bool) {
        self.made.lock().unwrap().push((at, dir));
    }

    /// Removes a temporary file this job created
    pub async fn discard(&self, conn: &Conn, at: &At) {
        if matches!(delete_one(conn, at, false).await, Err(e) if e.code != "not_found") {
            self.stuck.store(true, Ordering::Relaxed);
        }
    }

    /// Ends a stopped job. Removes what it made, the last first (so a folder is empty by its turn), and nothing else: a
    /// folder that holds anything more stays. `tmp` is where it was building, named to the user when something stays
    pub async fn give_up(&self, conn: &Conn, tmp: &At) -> FsError {
        let made = std::mem::take(&mut *self.made.lock().unwrap());
        let mut stays = self.stuck.load(Ordering::Relaxed);
        for (at, dir) in made.into_iter().rev() {
            match delete_one(conn, &at, dir).await {
                Ok(()) => {}
                Err(e) if e.code == "not_found" => {}
                Err(e) => {
                    stays = true;
                    // Every further request would only wait for its time limit
                    if e.code == "offline" {
                        break;
                    }
                }
            }
        }
        if stays {
            FsError::new("partial", format!("中止しました。一時項目が残っている場合があります: {}", tmp.path))
        } else {
            aborted()
        }
    }
}
