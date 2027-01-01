//! Lets a few pieces of work run at once, the one who asked last going first: what was asked for last is what is on
//! the screen now, and what was scrolled past can wait.

use std::sync::Mutex;
use tokio::sync::oneshot;

struct Line {
    free: usize,
    waiting: Vec<oneshot::Sender<()>>,
}

pub struct Turns(Mutex<Line>);

/// Held while the work runs
pub struct Turn<'a>(&'a Turns);

impl Turns {
    pub fn new(at_once: usize) -> Self {
        Self(Mutex::new(Line { free: at_once, waiting: Vec::new() }))
    }

    fn line(&self) -> std::sync::MutexGuard<'_, Line> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Not to be dropped while waiting: a turn given at that moment would be lost
    pub async fn take(&self) -> Turn<'_> {
        let wait = {
            let mut line = self.line();
            if line.free > 0 {
                line.free -= 1;
                None
            } else {
                let (sender, receiver) = oneshot::channel();
                line.waiting.push(sender);
                Some(receiver)
            }
        };
        if let Some(receiver) = wait {
            // the sender is kept until it sends
            let _ = receiver.await;
        }
        Turn(self)
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut line = self.0.line();
        while let Some(next) = line.waiting.pop() {
            if next.send(()).is_ok() {
                return;
            }
        }
        line.free += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn the_one_who_asked_last_goes_first() {
        let turns = Arc::new(Turns::new(1));
        let order = Arc::new(Mutex::new(Vec::new()));
        let first = turns.take().await;
        let mut waiting = Vec::new();
        for name in ["earlier", "later"] {
            let (shared, order) = (turns.clone(), order.clone());
            waiting.push(tokio::spawn(async move {
                let _turn = shared.take().await;
                order.lock().unwrap().push(name);
            }));
            while turns.line().waiting.len() < waiting.len() {
                tokio::task::yield_now().await;
            }
        }
        drop(first);
        for task in waiting {
            task.await.unwrap();
        }
        assert_eq!(*order.lock().unwrap(), ["later", "earlier"]);
        // every turn came back
        assert_eq!(turns.line().free, 1);
    }
}
