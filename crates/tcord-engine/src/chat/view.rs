//! What the interface receives. Names, colours and permissions are resolved here, so it never
//! needs the rest of the model to draw something.

use serde::Serialize;

use crate::model::{Channel, Emoji, Member, Message, Presence, Timestamp, User, de};
use crate::rest::OutgoingFile;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum SendState {
    /// Discord has it.
    Sent,
    /// On its way; the id is the nonce.
    Pending,
    /// Not delivered. It can be retried or discarded; the id is the nonce.
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum NameKind {
    User,
    Role,
    Channel,
}

/// The name behind a `<@1>`, `<@&1>` or `<#1>` in a message text.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct NameRef {
    pub kind: NameKind,
    pub id: String,
    pub name: String,
    /// RGB colour of a role.
    pub color: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct ChatMessage {
    #[serde(flatten)]
    #[cfg_attr(test, ts(flatten))]
    pub message: Message,
    pub state: SendState,
    /// How much of its files is on its way, in percent. Only while it is pending.
    pub uploaded: Option<u8>,
    /// Nickname, display name or username.
    pub author_name: String,
    /// RGB colour of the author's highest coloured role.
    pub author_color: Option<u32>,
    /// Whether it pings the signed-in user.
    pub mentions_me: bool,
    /// Names for the ids mentioned in the text; unknown ones are left out.
    pub names: Vec<NameRef>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct HistoryView {
    /// Oldest first.
    pub messages: Vec<ChatMessage>,
    pub has_more_before: bool,
    /// Newer messages are missing, because an older part of the channel was asked for.
    pub has_more_after: bool,
    /// Whether a page was fetched. Until then the messages are incomplete.
    pub loaded: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct ProfileRole {
    pub name: String,
    /// RGB, 0 for none.
    pub color: u32,
}

/// A person, in one server or in general.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct ProfileView {
    pub user: User,
    /// Null outside of a server, or if they are not in it.
    pub member: Option<Member>,
    /// Nickname, display name or username.
    pub name: String,
    /// RGB colour of their highest coloured role.
    pub color: Option<u32>,
    /// The highest first.
    pub roles: Vec<ProfileRole>,
    /// Markdown.
    pub bio: Option<String>,
    pub pronouns: Option<String>,
    /// Up to four letters of a server the person wears on their name.
    pub tag: Option<String>,
    /// Name of the colours of their nameplate, such as `teal`.
    pub nameplate: Option<String>,
    /// What their badges are for.
    pub badges: Vec<String>,
    /// When they came to the server.
    #[serde(serialize_with = "de::write_optional_time")]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub joined_at: Option<Timestamp>,
    /// Names of the servers both are in.
    pub mutual_guilds: Vec<String>,
    pub mutual_friends: u32,
}

/// One line of the list of members.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[cfg_attr(
    test,
    derive(ts_rs::TS),
    ts(
        export,
        tag = "type",
        rename_all = "camelCase",
        rename_all_fields = "camelCase"
    )
)]
pub enum MemberRow {
    Group {
        /// `online` and `offline` are not roles.
        id: String,
        name: String,
        count: u32,
    },
    Member {
        id: String,
        /// Nickname, display name or username.
        name: String,
        username: String,
        /// RGB colour of their highest coloured role.
        color: Option<u32>,
        bot: bool,
        presence: Presence,
    },
    /// Discord did not send it yet.
    Missing,
}

/// A part of the list of members beside a channel.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct MemberListView {
    pub rows: Vec<MemberRow>,
    /// How many rows there are in all.
    pub total: u32,
    /// How many people, also those who are offline and not in the list.
    pub members: u32,
    /// Whether Discord sent anything.
    pub loaded: bool,
}

/// What the last search found, in its order.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct FoundView {
    pub messages: Vec<ChatMessage>,
    /// How many there are, as Discord estimates it.
    pub total: u32,
    /// They come from the copy on this computer, because Discord did not answer yet.
    pub from_copy: bool,
    pub has_more: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct PinnedMessage {
    #[serde(serialize_with = "de::write_time")]
    #[cfg_attr(test, ts(type = "number"))]
    pub pinned_at: Timestamp,
    pub message: ChatMessage,
}

/// The pinned messages of a channel, the last one pinned first.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct PinsView {
    pub items: Vec<PinnedMessage>,
    pub has_more: bool,
    /// Whether they were fetched, and nothing was pinned or unpinned since.
    pub loaded: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct GuildItem {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    /// Discord has an outage for this server.
    pub unavailable: bool,
    pub unread: bool,
    pub mentions: u32,
    pub muted: bool,
    /// When the mute ends by itself.
    #[serde(serialize_with = "de::write_optional_time")]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub muted_until: Option<Timestamp>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct ChannelItem {
    #[serde(flatten)]
    #[cfg_attr(test, ts(flatten))]
    pub channel: Channel,
    /// The name, or the people of a direct message.
    pub title: String,
    /// It has messages the user has not seen, whether they care or not: see `quiet`.
    pub unread: bool,
    pub mentions: u32,
    /// Only mentions count as news here.
    pub quiet: bool,
    /// The channel, or something it is in, is muted.
    pub muted: bool,
    /// The channel itself is muted.
    pub muted_here: bool,
    /// When its own mute ends by itself.
    #[serde(serialize_with = "de::write_optional_time")]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub muted_until: Option<Timestamp>,
    /// The newest message the user has seen, if any.
    pub last_read_id: Option<String>,
    /// Whether it holds messages, unlike a category, forum or voice channel.
    pub readable: bool,
    /// Whether the signed-in user may see it.
    pub accessible: bool,
    /// Whether the signed-in user may write in it.
    pub writable: bool,
    /// Why not.
    pub refusal: Option<Refusal>,
    /// When that ends by itself.
    #[serde(serialize_with = "de::write_optional_time")]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub refused_until: Option<Timestamp>,
    /// Seconds the signed-in user has to wait between two messages; 0 without slow mode.
    pub slowmode: u32,
    /// When slow mode lets them write again; `null` when they may now.
    #[serde(serialize_with = "de::write_optional_time")]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub next_message_at: Option<Timestamp>,
    /// Whether the signed-in user may react with something new to its messages.
    pub reactable: bool,
    /// Whether the signed-in user may pin and unpin messages there.
    pub pinnable: bool,
    /// Whether the signed-in user may send files there.
    pub attachable: bool,
    /// The most bytes a file may have there.
    #[cfg_attr(test, ts(type = "number"))]
    pub max_file_size: u64,
}

/// Why somebody cannot write in a channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum Refusal {
    Permission,
    TimedOut,
    /// A thread that only moderators may write in.
    Locked,
}

/// A message Discord does not have, with what is needed to write it again.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Unsent {
    pub message: ChatMessage,
    pub files: Vec<OutgoingFile>,
}

/// The emoji of one server that the user may use somewhere.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct EmojiGroup {
    pub guild_id: String,
    pub guild_name: String,
    pub emojis: Vec<Emoji>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum MentionableKind {
    User,
    Role,
    /// Everybody in the channel, or with the id `here` those who are online.
    Everyone,
}

/// Whom a message can notify by name.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Mentionable {
    pub kind: MentionableKind,
    pub id: String,
    pub name: String,
    /// The account's name, for people.
    pub username: Option<String>,
    pub color: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct TypingUser {
    pub id: String,
    pub name: String,
}
