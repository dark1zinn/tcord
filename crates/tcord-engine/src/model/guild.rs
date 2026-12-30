use serde::Deserialize;
use serde_json::Value;

use super::{Channel, GuildEmoji, Level, Member, de};
use crate::error::Result;

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(from = "RawRole")]
pub struct Role {
    pub id: String,
    pub name: String,
    /// RGB, 0 for none.
    pub color: u32,
    pub position: i64,
    pub permissions: u64,
    /// Everybody may mention it.
    pub mentionable: bool,
}

#[derive(Deserialize)]
struct RawRole {
    #[serde(deserialize_with = "de::id")]
    id: String,
    #[serde(default, deserialize_with = "de::text_or_empty")]
    name: String,
    #[serde(default, deserialize_with = "de::or_default")]
    color: u32,
    /// Replaces `color` in newer payloads.
    #[serde(default, deserialize_with = "de::optional")]
    colors: Option<RoleColors>,
    #[serde(default, deserialize_with = "de::or_default")]
    position: i64,
    #[serde(default, deserialize_with = "de::bits")]
    permissions: u64,
    #[serde(default, deserialize_with = "de::or_default")]
    mentionable: bool,
}

#[derive(Deserialize)]
struct RoleColors {
    #[serde(default, deserialize_with = "de::optional")]
    primary_color: Option<u32>,
}

impl From<RawRole> for Role {
    fn from(raw: RawRole) -> Self {
        Self {
            id: raw.id,
            name: raw.name,
            color: raw
                .colors
                .and_then(|colors| colors.primary_color)
                .unwrap_or(raw.color),
            position: raw.position,
            permissions: raw.permissions,
            mentionable: raw.mentionable,
        }
    }
}

impl Role {
    pub fn from_value(value: &Value) -> Result<Self> {
        super::read(value, "role")
    }
}

/// A server. The interface receives a summary of it, not this type.
#[derive(Clone, Debug, PartialEq)]
pub struct Guild {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub owner_id: Option<String>,
    /// `None` when the payload omits the list (GUILD_UPDATE), unlike an empty list.
    pub channels: Option<Vec<Channel>>,
    /// Active threads; `None` when omitted.
    pub threads: Option<Vec<Channel>>,
    pub roles: Vec<Role>,
    /// The signed-in user's membership, when the payload carries it.
    pub me: Option<Member>,
    pub unavailable: bool,
    /// `None` when the payload omits them.
    pub emojis: Option<Vec<GuildEmoji>>,
    /// Which messages notify members who chose nothing themselves.
    pub default_level: Option<Level>,
    /// What its boosts give it, from 0 to 3.
    pub premium_tier: Option<u8>,
}

/// A REST partial guild or a gateway guild, whose texts may sit in `properties`.
#[derive(Deserialize)]
pub(crate) struct RawGuild {
    #[serde(deserialize_with = "de::id")]
    id: String,
    #[serde(default, deserialize_with = "de::optional")]
    properties: Option<GuildTexts>,
    #[serde(flatten)]
    texts: GuildTexts,
    #[serde(default, deserialize_with = "de::optional_list")]
    channels: Option<Vec<Channel>>,
    #[serde(default, deserialize_with = "de::optional_list")]
    threads: Option<Vec<Channel>>,
    #[serde(default, deserialize_with = "de::list")]
    roles: Vec<Role>,
    #[serde(default, deserialize_with = "de::list")]
    members: Vec<Member>,
    #[serde(default, deserialize_with = "de::optional_list")]
    emojis: Option<Vec<GuildEmoji>>,
    #[serde(default, deserialize_with = "de::or_default")]
    unavailable: bool,
}

#[derive(Default, Deserialize)]
struct GuildTexts {
    #[serde(default, deserialize_with = "de::text")]
    name: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    icon: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    owner_id: Option<String>,
    #[serde(
        rename = "default_message_notifications",
        default,
        deserialize_with = "Level::read"
    )]
    default_level: Option<Level>,
    #[serde(default, deserialize_with = "de::optional")]
    premium_tier: Option<u8>,
}

impl RawGuild {
    /// `me` is the signed-in user's id, used to pick its member from `members`.
    pub(crate) fn into_guild(self, me: Option<&str>) -> Guild {
        let id = self.id;
        let own = |channels: Vec<Channel>| -> Vec<Channel> {
            channels
                .into_iter()
                .map(|channel| channel.resolve(Some(&id), &[]))
                .collect()
        };
        let properties = self.properties.unwrap_or_default();
        Guild {
            name: properties.name.or(self.texts.name).unwrap_or_default(),
            icon: properties.icon.or(self.texts.icon),
            owner_id: properties.owner_id.or(self.texts.owner_id),
            default_level: properties.default_level.or(self.texts.default_level),
            premium_tier: properties.premium_tier.or(self.texts.premium_tier),
            channels: self.channels.map(own),
            threads: self.threads.map(own),
            emojis: self.emojis,
            roles: self.roles,
            me: self
                .members
                .into_iter()
                .find(|member| me == Some(member.user_id.as_str())),
            unavailable: self.unavailable,
            id,
        }
    }
}

impl Guild {
    pub fn from_value(value: &Value) -> Result<Self> {
        Self::parse(value, None)
    }

    /// `me` is the signed-in user's id, used to pick its member from `members`.
    pub fn parse(value: &Value, me: Option<&str>) -> Result<Self> {
        super::read::<RawGuild>(value, "guild").map(|guild| guild.into_guild(me))
    }
}
