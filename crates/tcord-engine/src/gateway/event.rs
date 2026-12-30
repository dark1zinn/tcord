//! What the gateway reports to the rest of the engine.

use serde::Serialize;

use crate::model::{
    Channel, Emoji, Guild, GuildEmoji, Member, MemberListUpdate, Message, PlaceSettings,
    PresenceOf, Role, ThreadMember, User,
};

#[derive(Clone, Debug, PartialEq)]
pub struct ReadState {
    pub channel_id: String,
    pub last_message_id: Option<String>,
    pub mention_count: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Ready {
    pub user: User,
    /// Of this connection, for requests whose answer arrives here.
    pub session_id: Option<String>,
    pub guilds: Vec<Guild>,
    pub private_channels: Vec<Channel>,
    pub read_states: Vec<ReadState>,
    pub users: Vec<User>,
    pub presences: Vec<PresenceOf>,
    pub preferences: Preferences,
}

/// What the user wants to hear about.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Preferences {
    pub places: Vec<PlaceSettings>,
    /// [Discord's notification settings flags](https://docs.discord.food/resources/user-settings#notification-settings-flags).
    pub flags: u64,
    /// People the user blocked or ignores.
    pub ignored: Vec<String>,
    /// Their status asks for silence.
    pub do_not_disturb: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum ConnectionStatus {
    Connecting,
    Connected,
    Resuming,
    Reconnecting,
    Disconnected,
}

impl ConnectionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Connecting => "connecting",
            Self::Connected => "connected",
            Self::Resuming => "resuming",
            Self::Reconnecting => "reconnecting",
            Self::Disconnected => "disconnected",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppAnswer {
    Done,
    Failed,
    /// It wants the user to fill in a form.
    Form,
}

#[derive(Clone, Debug, PartialEq)]
pub enum GatewayEvent {
    Ready(Box<Ready>),
    MessageCreate(Box<Message>),
    MessageUpdate(Box<Message>),
    MessageDelete {
        id: String,
        channel_id: String,
        guild_id: Option<String>,
    },
    /// Somebody reacted to a message (`added`), or took a reaction back.
    Reaction {
        channel_id: String,
        message_id: String,
        user_id: String,
        emoji: Emoji,
        added: bool,
    },
    /// All reactions to a message are gone, or all with one emoji.
    ReactionsCleared {
        channel_id: String,
        message_id: String,
        emoji: Option<Emoji>,
    },
    /// The user removed a message from the list of their mentions.
    MentionForgotten {
        message_id: String,
    },
    PollVote {
        channel_id: String,
        message_id: String,
        user_id: String,
        answer_id: u32,
        added: bool,
    },
    TypingStart {
        channel_id: String,
        guild_id: Option<String>,
        user_id: String,
        timestamp: i64,
    },
    MessageAck {
        channel_id: String,
        message_id: String,
        mention_count: Option<u32>,
    },
    ChannelUpsert(Box<Channel>),
    ChannelDelete {
        id: String,
        guild_id: Option<String>,
    },
    GuildUpsert(Box<Guild>),
    GuildDelete {
        id: String,
        unavailable: bool,
    },
    Status {
        status: ConnectionStatus,
        retry_in: Option<f64>,
    },
    SessionInvalidated,
    ThreadUpsert(Box<Channel>),
    ThreadDelete {
        id: String,
        guild_id: Option<String>,
        parent_id: Option<String>,
    },
    /// The signed-in user joined (`true`) or left (`false`) a thread, or changed its settings.
    ThreadMembership {
        thread_id: String,
        guild_id: Option<String>,
        joined: bool,
        /// `None` when they did not change.
        member: Option<ThreadMember>,
    },
    /// Mutes and levels of a server, or of the direct messages.
    PlaceSettings(Box<PlaceSettings>),
    /// See [`Preferences::flags`].
    NotificationFlags(u64),
    /// The user blocked or ignored somebody, or stopped to.
    Ignored {
        user_id: String,
        ignored: bool,
    },
    /// The user's status began or stopped to ask for silence.
    DoNotDisturb(bool),
    /// Replaces the known active threads of the listed parents (or the whole guild).
    ThreadListSync {
        guild_id: String,
        channel_ids: Option<Vec<String>>,
        threads: Vec<Channel>,
    },
    /// Members from GUILD_MEMBER_ADD/UPDATE and GUILD_MEMBERS_CHUNK.
    Members {
        guild_id: String,
        members: Vec<Member>,
        /// The accounts of those members, as far as Discord sent them.
        users: Vec<User>,
        /// Only of those that are online, and only when they were asked for.
        presences: Vec<PresenceOf>,
    },
    /// People came, left, or do something else.
    Presences(Vec<PresenceOf>),
    /// The list of members beside a channel; see [`super::MemberWatch`].
    MemberList(Box<MemberListUpdate>),
    /// An app answered to a button or menu the user used.
    Interaction {
        nonce: String,
        answer: AppAnswer,
    },
    /// A message was pinned or unpinned.
    PinsChanged {
        channel_id: String,
    },
    /// All emoji a server has now.
    Emojis {
        guild_id: String,
        emojis: Vec<GuildEmoji>,
    },
    RoleUpsert {
        guild_id: String,
        role: Role,
    },
    RoleDelete {
        guild_id: String,
        role_id: String,
    },
}
