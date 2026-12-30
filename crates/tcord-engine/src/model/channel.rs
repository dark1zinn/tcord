use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use super::{ThreadMember, Timestamp, User, de};
use crate::error::Result;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum ChannelKind {
    Text,
    Dm,
    Voice,
    GroupDm,
    Category,
    Announcement,
    AnnouncementThread,
    PublicThread,
    PrivateThread,
    Stage,
    Forum,
    Media,
    /// A kind this version does not know.
    Other,
}

impl ChannelKind {
    /// Discord's channel type numbers.
    const CODES: [(u8, Self); 12] = [
        (0, Self::Text),
        (1, Self::Dm),
        (2, Self::Voice),
        (3, Self::GroupDm),
        (4, Self::Category),
        (5, Self::Announcement),
        (10, Self::AnnouncementThread),
        (11, Self::PublicThread),
        (12, Self::PrivateThread),
        (13, Self::Stage),
        (15, Self::Forum),
        (16, Self::Media),
    ];

    /// Discord's number, 255 for [`Self::Other`].
    pub fn code(self) -> u8 {
        Self::CODES
            .iter()
            .find(|(_, kind)| *kind == self)
            .map_or(255, |(code, _)| *code)
    }

    fn read<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let code: u8 = de::optional(deserializer)?.unwrap_or(255);
        Ok(Self::CODES
            .iter()
            .find(|(known, _)| *known == code)
            .map_or(Self::Other, |(_, kind)| *kind))
    }

    pub fn is_private(self) -> bool {
        matches!(self, Self::Dm | Self::GroupDm)
    }

    pub fn is_thread(self) -> bool {
        matches!(
            self,
            Self::AnnouncementThread | Self::PublicThread | Self::PrivateThread
        )
    }

    pub fn is_forum(self) -> bool {
        matches!(self, Self::Forum | Self::Media)
    }

    /// Whether it holds a message history Tcord can show.
    pub fn is_readable(self) -> bool {
        self.is_private() || self.is_thread() || matches!(self, Self::Text | Self::Announcement)
    }
}

/// A channel permission overwrite. `kind` 0 = role, 1 = member.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct PermissionOverwrite {
    #[serde(deserialize_with = "de::id")]
    pub id: String,
    #[serde(rename = "type", default, deserialize_with = "overwrite_kind")]
    pub kind: u8,
    #[serde(default, deserialize_with = "de::bits")]
    pub allow: u64,
    #[serde(default, deserialize_with = "de::bits")]
    pub deny: u64,
}

fn overwrite_kind<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u8, D::Error> {
    Ok(match de::text(deserializer)?.as_deref() {
        Some("1" | "member") => 1,
        _ => 0,
    })
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct ThreadMetadata {
    #[serde(default, deserialize_with = "de::or_default")]
    pub archived: bool,
    #[serde(default, deserialize_with = "de::or_default")]
    pub locked: bool,
    #[serde(
        default,
        deserialize_with = "de::optional_time",
        serialize_with = "de::write_optional_time"
    )]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub archive_timestamp: Option<Timestamp>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Channel {
    #[serde(deserialize_with = "de::id")]
    pub id: String,
    #[serde(
        rename(deserialize = "type"),
        default = "missing_kind",
        deserialize_with = "ChannelKind::read"
    )]
    pub kind: ChannelKind,
    #[serde(default, deserialize_with = "de::text")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    pub guild_id: Option<String>,
    #[serde(default, deserialize_with = "de::or_default")]
    #[cfg_attr(test, ts(type = "number"))]
    pub position: i64,
    #[serde(default, deserialize_with = "de::text")]
    pub parent_id: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    pub last_message_id: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    pub topic: Option<String>,
    #[serde(default, deserialize_with = "de::list")]
    pub recipients: Vec<User>,
    /// Recipients of a deduplicated payload, until [`Self::resolve`] looks them up.
    #[serde(default, deserialize_with = "de::list", skip_serializing)]
    #[cfg_attr(test, ts(skip))]
    pub(crate) recipient_ids: Vec<String>,
    #[serde(default, deserialize_with = "de::list", skip_serializing)]
    #[cfg_attr(test, ts(skip))]
    pub permission_overwrites: Vec<PermissionOverwrite>,
    #[serde(default, deserialize_with = "de::text")]
    pub owner_id: Option<String>,
    #[serde(default, deserialize_with = "de::optional")]
    pub thread_metadata: Option<ThreadMetadata>,
    #[serde(default, deserialize_with = "de::optional")]
    pub message_count: Option<u32>,
    /// Seconds between two messages of one person; 0 without slow mode.
    #[serde(default, deserialize_with = "de::or_default", skip_serializing)]
    #[cfg_attr(test, ts(skip))]
    pub rate_limit_per_user: u32,
    /// The signed-in user's settings for this thread, if they are a member.
    #[serde(
        rename(deserialize = "member"),
        default,
        deserialize_with = "ThreadMember::read",
        skip_serializing
    )]
    #[cfg_attr(test, ts(skip))]
    pub membership: Option<ThreadMember>,
    /// Whether the signed-in user is a member of this thread.
    #[serde(skip_deserializing)]
    pub joined: bool,
}

/// Payloads without a type are text channels.
fn missing_kind() -> ChannelKind {
    ChannelKind::Text
}

impl Channel {
    /// Read a channel. `users` resolves deduplicated `recipient_ids` when present.
    pub fn from_value(value: &Value, guild_id: Option<&str>, users: &[User]) -> Result<Self> {
        let channel: Self = super::read(value, "channel")?;
        Ok(channel.resolve(guild_id, users))
    }

    /// Fill in what the payload leaves to its surroundings.
    pub(crate) fn resolve(mut self, guild_id: Option<&str>, users: &[User]) -> Self {
        if self.guild_id.is_none() {
            self.guild_id = guild_id.map(str::to_owned);
        }
        self.joined |= self.membership.is_some();
        for id in std::mem::take(&mut self.recipient_ids) {
            if let Some(user) = users.iter().find(|user| user.id == id) {
                self.recipients.push(user.clone());
            }
        }
        self
    }
}
