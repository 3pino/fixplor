//! 動いているファイル操作。更新のための終了で中断する作業として tauri-plugin-update-restart に登録し、
//! 終了の前に中止して、片付けまで待つ。
//!
//! 登録は種類ごとに 1 つで、最後の操作が終わってから少しの間は残す。1 件ずつ続けて呼ばれる一括の操作でも、
//! 合間に作業が無いように見えず、確認の後の次の 1 件が「後から始まった作業」にもならない。

use crate::fs::{FsError, FsResult};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};
use tauri_plugin_update_restart::WorkKind;

/// 作業を 1 つ登録する。返したものを捨てるまでが作業
type Register = Box<dyn Fn(WorkKind) -> Box<dyn Send> + Send + Sync>;

/// 最後の操作が終わってから、登録を残す時間
const LINGER: Duration = Duration::from_secs(2);

/// アプリが動き続ける場合（Android）に、中断の後も新しい操作を断る時間（1 件ずつの繰り返しが止まるまで）
const SETTLE: Duration = Duration::from_millis(500);

/// 種類ごとの登録
struct Registered {
    /// 動いている操作の数
    count: usize,
    /// `count` が 0 になった時
    idle_since: Instant,
    /// 登録を外すのを待っている
    releasing: bool,
    /// 捨てると登録が外れる
    _work: Option<Box<dyn Send>>,
}

#[derive(Default)]
struct State {
    next: u64,
    /// 動いている操作と、立てると中止する旗（旗で中止しない操作は None）
    running: HashMap<u64, Option<Arc<AtomicBool>>>,
    registered: BTreeMap<WorkKind, Registered>,
}

struct Shared {
    state: Mutex<State>,
    ended: Condvar,
    /// 終了の前（中断している）
    stop: tokio::sync::watch::Sender<bool>,
    register: OnceLock<Register>,
    linger: Duration,
}

#[derive(Clone)]
pub struct Operations(Arc<Shared>);

impl Default for Operations {
    fn default() -> Self {
        Self::with_linger(LINGER)
    }
}

/// 動いている操作。捨てると終わり
pub struct Operation {
    operations: Operations,
    id: u64,
    kind: WorkKind,
}

impl Operations {
    fn with_linger(linger: Duration) -> Self {
        Self(Arc::new(Shared {
            state: Mutex::default(),
            ended: Condvar::new(),
            stop: tokio::sync::watch::Sender::new(false),
            register: OnceLock::new(),
            linger,
        }))
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn set_register(&self, register: impl Fn(WorkKind) -> Box<dyn Send> + Send + Sync + 'static) {
        let _ = self.0.register.set(Box::new(register));
    }

    /// 操作を始める。終了の前は、始めずに `aborted`
    pub fn start(&self, kind: WorkKind) -> FsResult<Operation> {
        let mut state = self.lock();
        if *self.0.stop.borrow() {
            return Err(FsError::new("aborted", "中止しました"));
        }
        state.next += 1;
        let id = state.next;
        state.running.insert(id, None);
        state
            .registered
            .entry(kind)
            .or_insert_with(|| Registered { count: 0, idle_since: Instant::now(), releasing: false, _work: self.0.register.get().map(|register| register(kind)) })
            .count += 1;
        Ok(Operation { operations: self.clone(), id, kind })
    }

    /// 終了の前になったら終わる
    pub fn stopped(&self) -> impl Future<Output = ()> + Send + 'static {
        let mut stop = self.0.stop.subscribe();
        async move {
            // 送る側が無くなった（試験の一時の入れ物）ときは、中断は来ない
            let gone = stop.wait_for(|&stopped| stopped).await.is_err();
            if gone {
                std::future::pending::<()>().await;
            }
        }
    }

    /// 動いている操作を中止して、終わる（片付けが済む）まで、長くても `limit` 待つ。以後は新しい操作を始めない。
    /// `resume`（Android。アプリは動き続ける）なら、戻った後はまた始められる。全部終わったら true
    pub fn interrupt(&self, limit: Duration, resume: bool) -> bool {
        let deadline = Instant::now() + limit;
        let mut state = self.lock();
        self.0.stop.send_replace(true);
        for flag in state.running.values().flatten() {
            flag.store(true, Ordering::Relaxed);
        }
        while !state.running.is_empty() {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else { break };
            state = self.0.ended.wait_timeout(state, left).unwrap_or_else(PoisonError::into_inner).0;
        }
        let ended = state.running.is_empty();
        drop(state);
        if resume {
            std::thread::sleep(SETTLE);
            self.0.stop.send_replace(false);
        }
        ended
    }

    /// 操作が無くなって `linger` が過ぎたら、`kind` の登録を外す
    fn release_later(&self, kind: WorkKind) {
        let operations = self.clone();
        std::thread::spawn(move || loop {
            let wait = {
                let mut state = operations.lock();
                let Some(registered) = state.registered.get_mut(&kind) else { return };
                if registered.count > 0 {
                    registered.releasing = false;
                    return;
                }
                let wait = operations.0.linger.saturating_sub(registered.idle_since.elapsed());
                if wait.is_zero() {
                    state.registered.remove(&kind);
                    return;
                }
                wait
            };
            std::thread::sleep(wait);
        });
    }
}

impl Operation {
    /// 終了の前に `flag` を立てる
    pub fn cancel_with(&self, flag: &Arc<AtomicBool>) {
        let mut state = self.operations.lock();
        if *self.operations.0.stop.borrow() {
            flag.store(true, Ordering::Relaxed);
        }
        state.running.insert(self.id, Some(flag.clone()));
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        let release = {
            let mut state = self.operations.lock();
            state.running.remove(&self.id);
            state.registered.get_mut(&self.kind).is_some_and(|registered| {
                registered.count -= 1;
                if registered.count > 0 {
                    return false;
                }
                registered.idle_since = Instant::now();
                // 待っているスレッドがあれば、それが `idle_since` から数え直す
                !std::mem::replace(&mut registered.releasing, true)
            })
        };
        if release {
            self.operations.release_later(self.kind);
        }
        self.operations.0.ended.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type Seen = Arc<Mutex<(Vec<WorkKind>, usize)>>;

    /// 登録した作業の種類（外れたものは消える）と、登録した回数
    fn registered(linger: Duration) -> (Operations, Seen) {
        struct Work(Seen, WorkKind);
        impl Drop for Work {
            fn drop(&mut self) {
                let mut seen = self.0.lock().unwrap();
                let at = seen.0.iter().position(|&kind| kind == self.1).unwrap();
                seen.0.remove(at);
            }
        }
        let operations = Operations::with_linger(linger);
        let seen = Seen::default();
        let list = seen.clone();
        operations.set_register(move |kind| {
            let mut seen = list.lock().unwrap();
            seen.0.push(kind);
            seen.1 += 1;
            Box::new(Work(list.clone(), kind))
        });
        (operations, seen)
    }

    fn wait_until(what: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !what() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn 種類ごとに一度だけ登録し最後の操作の後に外す() {
        let (operations, seen) = registered(Duration::from_millis(50));
        let first = operations.start(WorkKind::Files).unwrap();
        let second = operations.start(WorkKind::Files).unwrap();
        let transfer = operations.start(WorkKind::Transfer).unwrap();
        assert_eq!(seen.lock().unwrap().0, [WorkKind::Files, WorkKind::Transfer]);
        drop((first, transfer));
        wait_until(|| seen.lock().unwrap().0 == [WorkKind::Files]);
        drop(second);
        wait_until(|| seen.lock().unwrap().0.is_empty());
        assert_eq!(seen.lock().unwrap().1, 2);
    }

    #[test]
    fn 続けて始める操作は同じ登録のまま() {
        let (operations, seen) = registered(Duration::from_secs(60));
        for _ in 0..3 {
            drop(operations.start(WorkKind::Transfer).unwrap());
        }
        assert_eq!(*seen.lock().unwrap(), (vec![WorkKind::Transfer], 1));
    }

    #[test]
    fn 中断は旗を立てて片付けの終わりを待ち以後は始めない() {
        let operations = Operations::default();
        let flag = Arc::new(AtomicBool::new(false));
        let operation = operations.start(WorkKind::Files).unwrap();
        operation.cancel_with(&flag);
        let cleaned = Arc::new(AtomicBool::new(false));
        let done = cleaned.clone();
        let running = std::thread::spawn(move || {
            while !flag.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(5));
            }
            done.store(true, Ordering::SeqCst);
            drop(operation);
        });
        assert!(operations.interrupt(Duration::from_secs(5), false));
        assert!(cleaned.load(Ordering::SeqCst), "片付けの後に戻る");
        assert_eq!(operations.start(WorkKind::Files).map(|_| ()).unwrap_err().code, "aborted");
        running.join().unwrap();
    }

    #[test]
    fn 終わらない操作は時間で打ち切りアプリが続くならまた始められる() {
        let operations = Operations::default();
        let stuck = operations.start(WorkKind::Transfer).unwrap();
        assert!(!operations.interrupt(Duration::from_millis(20), true));
        operations.start(WorkKind::Files).unwrap();
        // 中断の後に付けた旗は、立てない
        let flag = Arc::new(AtomicBool::new(false));
        stuck.cancel_with(&flag);
        assert!(!flag.load(Ordering::Relaxed));
    }

    #[tokio::test]
    async fn 中断を待つ側は中断で起きる() {
        let operations = Operations::default();
        let stopped = operations.stopped();
        let interrupting = operations.clone();
        std::thread::spawn(move || interrupting.interrupt(Duration::ZERO, false));
        tokio::time::timeout(Duration::from_secs(5), stopped).await.unwrap();
        // 中断の後に待っても、すぐ終わる
        tokio::time::timeout(Duration::from_secs(5), operations.stopped()).await.unwrap();
    }
}
