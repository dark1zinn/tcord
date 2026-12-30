use serde::Serialize;

use super::view::{ChannelItem, ChatMessage};
use crate::auth::AuthSnapshot;
use crate::gateway::ConnectionStatus;

/// What the interface has to read or draw again.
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
pub enum Change {
    /// Anything may have changed: read everything on screen again. Message histories have to
    /// be loaded again.
    Reset,
    /// The server list or a server's name, icon or availability.
    Guilds,
    /// The channels or threads of a server, or the direct messages (`null`).
    Channels {
        guild_id: Option<String>,
    },
    /// A message is new or different. It belongs right after `after_id`, or first (`null`).
    MessageUpserted {
        channel_id: String,
        message: Box<ChatMessage>,
        after_id: Option<String>,
    },
    MessageRemoved {
        channel_id: String,
        message_id: String,
    },
    /// Read this channel's history again.
    History {
        channel_id: String,
    },
    /// Unread state or mention counts of these channels.
    Unread {
        channel_ids: Vec<String>,
    },
    /// The messages that mention the user.
    Mentions,
    /// The results of the last search.
    Found,
    /// The pinned messages of a channel, or whether they are up to date.
    Pins {
        channel_id: String,
    },
    /// A message arrived that the user should hear about, whatever is on screen.
    Alert {
        message: Box<ChatMessage>,
        channel: Box<ChannelItem>,
    },
    Typing {
        channel_id: String,
    },
    /// Somebody came, left, or does something else.
    Presences,
    /// The list of members beside the watched channel.
    MemberList,
    /// Nicknames or role colours in this server.
    Members {
        guild_id: String,
    },
    Connection {
        status: ConnectionStatus,
        /// Seconds until the next attempt.
        retry_in: Option<f64>,
    },
    /// Discord ended the session, or the user logged out. The model is empty.
    SessionEnded,
    /// The login state. States in between may be skipped.
    Auth {
        snapshot: Box<AuthSnapshot>,
    },
}
