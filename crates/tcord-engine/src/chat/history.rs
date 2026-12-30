//! The cached messages of one channel.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

use super::snowflake;
use super::view::SendState;

/// Messages in one page, Discord's default.
pub(super) const HISTORY_PAGE: u32 = 50;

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

/// Which part of a channel's history to load.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HistoryPage {
    Newest,
    /// Before the oldest message that is there.
    Older,
    /// After the newest one that is there, when newer ones are missing.
    Newer,
    /// Around a message, instead of what is there.
    Around(String),
}

/// Messages oldest first: sent ones by id, then the ones still being sent.
#[derive(Debug, Default)]
pub(super) struct History {
    pub(super) entries: VecDeque<Entry>,
    pub(super) has_more_before: bool,
    /// The newest messages are missing, because an older part was asked for.
    pub(super) has_more_after: bool,
    /// Something arrived since the last page after which more was missing.
    missed: bool,
    /// Another number after every jump, to recognise pages asked for before.
    pub(super) part: u64,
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

    /// Start with the messages that are not sent yet.
    pub(super) fn starting_with(unsent: impl Iterator<Item = Entry>) -> Self {
        static PARTS: AtomicU64 = AtomicU64::new(1);
        Self {
            part: PARTS.fetch_add(1 << 32, Ordering::Relaxed),
            entries: unsent.collect(),
            has_more_before: true,
            ..Self::default()
        }
    }

    /// Whether a message belongs into a part that is not here. A later page brings it.
    pub(super) fn misses(&mut self, entry: &Entry) -> bool {
        let misses = self.has_more_after
            && entry.state == SendState::Sent
            && self.position(&entry.message.id).is_none()
            && snowflake(&entry.message.id) > self.newest_sent().map_or(0, snowflake);
        self.missed |= misses;
        misses
    }

    /// A page is asked for; from now on, what arrives may be missing in it.
    pub(super) fn begin(&mut self, page: &HistoryPage) {
        if !matches!(page, HistoryPage::Older) {
            self.missed = false;
        }
    }

    /// Store a page; `full` when there may be more in the direction it was asked for.
    pub(super) fn set(&mut self, page: &HistoryPage, messages: Vec<Message>, full: bool) {
        if matches!(page, HistoryPage::Newest | HistoryPage::Around(_)) {
            self.part += 1;
        }
        match page {
            HistoryPage::Newest => self.set_newest(messages, full),
            HistoryPage::Older => self.add_older(messages, full),
            HistoryPage::Newer => {
                self.add(messages);
                self.has_more_after = full || self.missed;
            }
            HistoryPage::Around(id) => self.set_around(snowflake(id), messages),
        }
    }

    fn set_around(&mut self, id: u64, messages: Vec<Message>) {
        let older = |message: &&Message| snowflake(&message.id) < id;
        let before = messages.iter().filter(older).count();
        let after = messages.len() - before;
        // Discord splits a page in halves; an odd one may be shorter by one.
        let half = HISTORY_PAGE as usize / 2 - 1;
        self.entries.retain(|entry| entry.state != SendState::Sent);
        self.add(messages);
        self.has_more_before = before >= half;
        self.has_more_after = after >= half || self.missed;
        self.loaded = true;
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
        self.has_more_after = false;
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

    pub(super) fn newest_sent(&self) -> Option<&str> {
        self.entries
            .iter()
            .rfind(|entry| entry.state == SendState::Sent)
            .map(|entry| entry.message.id.as_str())
    }

    pub(super) fn oldest_sent(&self) -> Option<&str> {
        self.entries
            .iter()
            .find(|entry| entry.state == SendState::Sent)
            .map(|entry| entry.message.id.as_str())
    }
}
