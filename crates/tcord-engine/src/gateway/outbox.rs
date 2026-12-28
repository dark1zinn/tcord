//! A bounded queue from the engine to the interface that never makes the engine wait.

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard};

use tokio::sync::Notify;

/// What [`Outbox::next`] returns.
#[derive(Debug, PartialEq)]
pub(crate) enum Next<T> {
    Item(T),
    /// Items were dropped because nobody read them: read the current state again.
    Lagged,
    /// Nothing is left and nothing more will come.
    Closed,
}

struct State<T> {
    queue: VecDeque<T>,
    lagged: bool,
    closed: bool,
}

/// When `capacity` items wait, they are all replaced by one [`Next::Lagged`]. Later items are
/// dropped until the reader has seen it, because reading again covers them.
pub(crate) struct Outbox<T> {
    capacity: usize,
    state: Mutex<State<T>>,
    changed: Notify,
}

impl<T> Outbox<T> {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            state: Mutex::new(State {
                queue: VecDeque::new(),
                lagged: false,
                closed: false,
            }),
            changed: Notify::new(),
        }
    }

    fn state(&self) -> MutexGuard<'_, State<T>> {
        // Every critical section leaves the state valid, so a poisoned lock is still usable.
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// Queue an item that reading the state again would cover.
    pub(crate) fn push(&self, item: T) {
        let mut state = self.state();
        if state.lagged {
            return;
        }
        if state.queue.len() >= self.capacity {
            state.queue = VecDeque::new();
            state.lagged = true;
        } else {
            state.queue.push_back(item);
        }
        drop(state);
        self.changed.notify_one();
    }

    /// Queue an item that must arrive even when others are dropped.
    pub(crate) fn push_essential(&self, item: T) {
        self.state().queue.push_back(item);
        self.changed.notify_one();
    }

    /// No more items will come. Queued ones can still be read.
    pub(crate) fn close(&self) {
        self.state().closed = true;
        self.changed.notify_waiters();
        self.changed.notify_one();
    }

    /// The next item, waiting for one. Dropping the future loses nothing.
    pub(crate) async fn next(&self) -> Next<T> {
        loop {
            let changed = self.changed.notified();
            if let Some(next) = self.take() {
                return next;
            }
            changed.await;
        }
    }

    /// Up to `most` items, waiting for the first one; `None` once nothing more will come.
    pub(crate) async fn next_batch(&self, most: usize) -> Option<Vec<Next<T>>> {
        let first = self.next().await;
        if matches!(first, Next::Closed) {
            return None;
        }
        let mut batch = vec![first];
        while batch.len() < most {
            match self.take() {
                Some(Next::Closed) | None => break,
                Some(next) => batch.push(next),
            }
        }
        Some(batch)
    }

    fn take(&self) -> Option<Next<T>> {
        let mut state = self.state();
        // The dropped items came before whatever is queued now.
        if std::mem::take(&mut state.lagged) {
            return Some(Next::Lagged);
        }
        match state.queue.pop_front() {
            Some(item) => Some(Next::Item(item)),
            None => state.closed.then_some(Next::Closed),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_overflow_becomes_one_read_again() {
        let outbox = Outbox::new(3);
        for item in 0..10 {
            outbox.push(item);
        }
        outbox.push_essential(99);
        assert_eq!(outbox.next().await, Next::Lagged);
        assert_eq!(outbox.next().await, Next::Item(99));
        outbox.push(10);
        assert_eq!(outbox.next().await, Next::Item(10));
        outbox.push(11);
        outbox.close();
        assert_eq!(outbox.next().await, Next::Item(11));
        assert_eq!(outbox.next().await, Next::Closed);
        assert_eq!(outbox.next().await, Next::Closed);
    }

    #[tokio::test]
    async fn a_waiting_reader_is_woken() {
        let outbox = std::sync::Arc::new(Outbox::new(3));
        let reader = tokio::spawn({
            let outbox = std::sync::Arc::clone(&outbox);
            async move { (outbox.next().await, outbox.next().await) }
        });
        tokio::task::yield_now().await;
        outbox.push(1);
        tokio::task::yield_now().await;
        outbox.close();
        assert_eq!(reader.await.unwrap(), (Next::Item(1), Next::Closed));
    }
}
