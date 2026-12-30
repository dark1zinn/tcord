//! The chat model: servers, channels, messages, permissions and unread state.
//!
//! [`ChatStore`] is the pure model and does no I/O. [`Chat`] keeps it current from the gateway,
//! performs actions, and tells the interface what changed.

mod attention;
mod changes;
mod clean;
mod files;
mod history;
mod live;
mod members;
mod mentions;
mod people;
mod permissions;
mod pins;
mod store;
#[cfg(test)]
mod tests;
mod view;

pub use changes::Change;
pub use clean::{link, to_json};
pub use history::HistoryPage;
pub use live::{Chat, ThreadsLoaded};
pub(crate) use people::fold;
pub use store::ChatStore;
pub use view::{
    ChannelItem, ChatMessage, EmojiGroup, FoundView, GuildItem, HistoryView, MemberListView,
    MemberRow, Mentionable, MentionableKind, NameKind, NameRef, PinnedMessage, PinsView,
    ProfileRole, ProfileView, Refusal, SendState, TypingUser, Unsent,
};

/// Ids are snowflakes: larger means newer. Anything else sorts first.
fn snowflake(id: &str) -> u64 {
    id.parse().unwrap_or(0)
}
