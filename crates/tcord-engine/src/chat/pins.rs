//! The pinned messages of the channel whose pins are on screen.

use crate::model::{Message, Timestamp};

#[derive(Debug, Default)]
pub(super) struct Pins {
    pub(super) channel_id: String,
    /// The last one pinned first.
    pub(super) items: Vec<(Timestamp, Message)>,
    pub(super) has_more: bool,
    /// Whether the items are up to date.
    pub(super) loaded: bool,
}

impl Pins {
    /// Take a message out. Returns whether it was there.
    pub(super) fn remove(&mut self, message_id: &str) -> bool {
        let before = self.items.len();
        self.items.retain(|(_, message)| message.id != message_id);
        self.items.len() != before
    }

    /// Put a changed message in the place of the old one. Returns whether it was there.
    pub(super) fn replace(&mut self, changed: &Message) -> bool {
        let known = self
            .items
            .iter_mut()
            .find(|(_, message)| message.id == changed.id);
        known.is_some_and(|(_, message)| {
            message.clone_from(changed);
            true
        })
    }
}
