//! The cached messages of one channel.

use std::collections::VecDeque;

use super::snowflake;
use super::view::SendState;
use crate::model::Message;

#[derive(Clone, Debug)]
pub(super) struct Entry {
    pub(super) message: Message,
    pub(super) state: SendState,
    /// How much of its files is on its way, in percent.
    pub(super) uploaded: Option<u8>,
}

impl Entry {
    pub(super) fn sent(message: Message) -> Self {
        Self {
            message,
            state: SendState::Sent,
            uploaded: None,
        }
    }
}

/// Messages oldest first: sent ones by id, then the ones still being sent.
#[derive(Debug, Default)]
pub(super) struct History {
    pub(super) entries: VecDeque<Entry>,
    pub(super) has_more_before: bool,
    /// Whether the newest page was fetched. Live messages are kept before that too, so none is
    /// lost while the page is on its way.
    pub(super) loaded: bool,
}

impl History {
    pub(super) fn position(&self, id: &str) -> Option<usize> {
        self.entries
            .iter()
            .rposition(|entry| entry.message.id == id)
    }

    /// Replace the entry with the same id, or put it where it belongs. Returns its position.
    pub(super) fn upsert(&mut self, entry: Entry) -> usize {
        if let Some(position) = self.position(&entry.message.id) {
            self.entries[position] = entry;
            return position;
        }
        let position = if entry.state == SendState::Sent {
            let id = snowflake(&entry.message.id);
            self.entries
                .iter()
                .rposition(|other| {
                    other.state == SendState::Sent && snowflake(&other.message.id) < id
                })
                .map_or(0, |before| before + 1)
        } else {
            self.entries.len()
        };
        self.entries.insert(position, entry);
        position
    }

    /// Drop the oldest sent messages beyond `limit`.
    pub(super) fn trim(&mut self, limit: usize) {
        while self.entries.len() > limit
            && self
                .entries
                .front()
                .is_some_and(|entry| entry.state == SendState::Sent)
        {
            self.entries.pop_front();
            self.has_more_before = true;
        }
    }

    pub(super) fn remove(&mut self, id: &str) -> bool {
        self.position(id)
            .and_then(|position| self.entries.remove(position))
            .is_some()
    }

    /// Store the newest page. Messages it does not reach back to are dropped, because there may
    /// be a gap in between.
    pub(super) fn set_newest(&mut self, page: Vec<Message>, full: bool) {
        let newest = page.last().map_or(0, |message| snowflake(&message.id));
        self.entries.retain(|entry| {
            entry.state != SendState::Sent || snowflake(&entry.message.id) > newest
        });
        self.add(page);
        self.has_more_before = full;
        self.loaded = true;
    }

    /// Store a page before the oldest message.
    pub(super) fn add_older(&mut self, page: Vec<Message>, full: bool) {
        self.add(page);
        self.has_more_before = full;
    }

    fn add(&mut self, page: Vec<Message>) {
        for message in page {
            self.upsert(Entry::sent(message));
        }
    }

    pub(super) fn oldest_sent(&self) -> Option<&str> {
        self.entries
            .iter()
            .find(|entry| entry.state == SendState::Sent)
            .map(|entry| entry.message.id.as_str())
    }
}
