//! One copy or move: whether it is to stop, how far it is, and what it has made.

use super::{delete_one, At, Conn};
use crate::fs::{FsError, FsResult};
use crate::webdav::commands::{aborted, Stop, CLEAN_UP};
use crate::webdav::Progress;
use futures_util::future::{select, Either};
use futures_util::FutureExt;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

pub(crate) struct Job {
    stop: Stop,
    progress: Option<Progress>,
    done: AtomicU64,
    total: AtomicU64,
    /// Items whose creation the server confirmed, each with whether it is a folder. A folder comes before what is in it
    made: Mutex<Vec<(At, bool)>>,
    /// A temporary file this job made and could not remove
    stuck: Mutex<Option<String>>,
    /// Temporary items that may be on the server, the outermost first
    temps: Mutex<Vec<String>>,
    /// What to tell when the job is given up with no temporary item left
    unsure: Mutex<Option<&'static str>>,
    /// A move has put everything at the destination
    arrived: AtomicBool,
    /// Goes up with each step the server answered
    steps: AtomicU64,
}

impl Job {
    pub fn new(stop: Stop, progress: Option<Progress>) -> Self {
        Self {
            stop,
            progress,
            done: AtomicU64::new(0),
            total: AtomicU64::new(0),
            made: Mutex::default(),
            stuck: Mutex::default(),
            temps: Mutex::default(),
            unsure: Mutex::default(),
            arrived: AtomicBool::new(false),
            steps: AtomicU64::new(0),
        }
    }

    /// Runs the work of this job on `conns`. A server that stops answering can leave a request waiting with no limit of
    /// its own (credits do not come back from requests that ran out of time). So once the job is to stop, work that the
    /// server has not answered for `CLEAN_UP` is given up, and the connections with it
    pub async fn bounded<T>(&self, conns: &[&Conn], work: impl Future<Output = FsResult<T>>) -> FsResult<T> {
        let (work, stalled) = (std::pin::pin!(work), std::pin::pin!(self.stalled()));
        match select(work, stalled).await {
            Either::Left((r, _)) => r,
            Either::Right(_) => {
                for conn in conns {
                    conn.abandoned.store(true, Ordering::Relaxed);
                }
                Err(self.left_behind())
            }
        }
    }

    /// `bounded` for a move. Callers take `partial` from a move for "everything arrived", so until it has, no failure
    /// is told as that
    pub async fn bounded_move<T>(&self, conns: &[&Conn], work: impl Future<Output = FsResult<T>>) -> FsResult<T> {
        self.bounded(conns, work).await.map_err(|mut e| {
            if e.code == "partial" && !self.arrived.load(Ordering::Relaxed) {
                e.code = "io";
            }
            e
        })
    }

    pub fn arrived(&self) {
        self.arrived.store(true, Ordering::Relaxed);
    }

    /// Ready when the job is to stop and then the server stays silent
    async fn stalled(&self) {
        self.stop.clone().await;
        loop {
            let seen = self.steps.load(Ordering::Relaxed);
            tokio::time::sleep(CLEAN_UP).await;
            if self.steps.load(Ordering::Relaxed) == seen {
                return;
            }
        }
    }

    /// The error of a job that was given up
    fn left_behind(&self) -> FsError {
        let left = self.stuck.lock().unwrap().clone().or_else(|| self.temps.lock().unwrap().first().cloned());
        match (left, *self.unsure.lock().unwrap()) {
            (Some(path), _) => FsError::new("partial", format!("中止しました。一時項目が残っている場合があります: {path}")),
            (None, Some(message)) => FsError::new("partial", message),
            (None, None) => aborted(),
        }
    }

    /// The server answered a step of the work
    pub fn step(&self) {
        self.steps.fetch_add(1, Ordering::Relaxed);
    }

    /// A temporary item is about to be at `at`
    pub fn temp(&self, at: &At) {
        self.temps.lock().unwrap().push(at.path.clone());
    }

    /// The temporary item at `at` was renamed or removed
    pub fn gone(&self, at: &At) {
        self.temps.lock().unwrap().retain(|path| *path != at.path);
    }

    pub fn if_given_up(&self, message: &'static str) {
        *self.unsure.lock().unwrap() = Some(message);
    }

    /// A temporary file that stays because it could not be removed
    pub fn stuck(&self) -> Option<String> {
        self.stuck.lock().unwrap().clone()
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
        self.step();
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
        self.step();
        self.made.lock().unwrap().push((at, dir));
    }

    /// `delete_one`, counted as a step unless the server did not answer
    async fn delete(&self, conn: &Conn, at: &At, dir: bool) -> FsResult<()> {
        let removed = delete_one(conn, at, dir).await;
        if !matches!(&removed, Err(e) if e.code == "offline") {
            self.step();
        }
        removed
    }

    /// Removes a temporary file this job created
    pub async fn discard(&self, conn: &Conn, at: &At) {
        match self.delete(conn, at, false).await {
            Err(e) if e.code != "not_found" => {
                self.stuck.lock().unwrap().get_or_insert_with(|| at.path.clone());
            }
            _ => self.gone(at),
        }
    }

    /// Ends a stopped job. Removes what it made, the last first (so a folder is empty by its turn), and nothing else: a
    /// folder that holds anything more stays. `tmp` is where it was building, named to the user when something stays
    pub async fn give_up(&self, conn: &Conn, tmp: &At) -> FsError {
        let made = std::mem::take(&mut *self.made.lock().unwrap());
        let mut stays = self.stuck();
        for (at, dir) in made.into_iter().rev() {
            match self.delete(conn, &at, dir).await {
                Ok(()) => {}
                Err(e) if e.code == "not_found" => {}
                Err(e) => {
                    stays.get_or_insert_with(|| tmp.path.clone());
                    // Every further request would only wait for its time limit
                    if e.code == "offline" {
                        break;
                    }
                }
            }
        }
        match stays {
            Some(path) => FsError::new("partial", format!("中止しました。一時項目が残っている場合があります: {path}")),
            None => aborted(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_move_that_is_given_up_is_partial_only_once_everything_has_arrived() {
        let stopped: Stop = futures_util::future::ready(()).boxed().shared();
        for (arrived, code) in [(false, "io"), (true, "partial")] {
            let job = Job::new(stopped.clone(), None);
            job.if_given_up("no answer");
            if arrived {
                job.arrived();
            }
            let e = job.bounded_move(&[], std::future::pending::<FsResult<()>>()).await.unwrap_err();
            assert_eq!((e.code, e.message.as_str()), (code, "no answer"));
        }
    }
}
