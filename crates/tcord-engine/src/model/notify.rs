//! What the user wants to hear about: mutes and notification levels, set in any Discord app.

use std::collections::HashMap;

use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};

use super::{Timestamp, de};
use crate::error::Result;

/// Which messages notify the user.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    All,
    Mentions,
    Nothing,
}

impl Level {
    /// `None` when it is the level of whatever the channel is in.
    pub(super) fn read<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Self>, D::Error> {
        Ok(match de::optional(deserializer)? {
            Some(0_u8) => Some(Self::All),
            Some(1) => Some(Self::Mentions),
            Some(2) => Some(Self::Nothing),
            _ => None,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mute {
    /// `None` lasts until the user ends it.
    pub until: Option<Timestamp>,
}

#[derive(Deserialize)]
struct RawMute {
    #[serde(default, deserialize_with = "de::or_default")]
    muted: bool,
    #[serde(default, deserialize_with = "de::optional")]
    mute_config: Option<MuteConfig>,
}

#[derive(Deserialize)]
struct MuteConfig {
    #[serde(default, deserialize_with = "de::optional_time")]
    end_time: Option<Timestamp>,
}

impl Mute {
    fn read<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Self>, D::Error> {
        let RawMute { muted, mute_config } = RawMute::deserialize(deserializer)?;
        let until = mute_config.and_then(|config| config.end_time);
        Ok(muted.then_some(Self { until }))
    }

    pub fn is_over(&self, now: Timestamp) -> bool {
        self.until.is_some_and(|until| until <= now)
    }
}

/// What the user chose for one channel or category.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct ChannelOverride {
    #[serde(deserialize_with = "de::id")]
    pub channel_id: String,
    #[serde(flatten, deserialize_with = "Mute::read")]
    pub mute: Option<Mute>,
    #[serde(
        rename = "message_notifications",
        default,
        deserialize_with = "Level::read"
    )]
    pub level: Option<Level>,
    #[serde(default, deserialize_with = "de::or_default")]
    flags: u64,
}

impl ChannelOverride {
    /// Whether only mentions make it unread. `None` when nothing was chosen here.
    pub fn quiet(&self) -> Option<bool> {
        chosen(self.flags, 1 << 9, 1 << 10)
    }
}

/// What the user chose for a server, or for all direct messages.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct PlaceSettings {
    /// `None` for direct messages.
    #[serde(default, deserialize_with = "de::text")]
    pub guild_id: Option<String>,
    #[serde(flatten, deserialize_with = "Mute::read")]
    pub mute: Option<Mute>,
    #[serde(
        rename = "message_notifications",
        default,
        deserialize_with = "Level::read"
    )]
    pub level: Option<Level>,
    #[serde(default, deserialize_with = "de::or_default")]
    pub suppress_everyone: bool,
    #[serde(default, deserialize_with = "de::or_default")]
    pub suppress_roles: bool,
    #[serde(default, deserialize_with = "de::or_default")]
    flags: u64,
    #[serde(
        rename = "channel_overrides",
        default,
        deserialize_with = "overrides_by_channel"
    )]
    pub overrides: HashMap<String, ChannelOverride>,
}

impl PlaceSettings {
    pub fn from_value(value: &Value) -> Result<Self> {
        super::read(value, "notification settings")
    }

    /// See [`ChannelOverride::quiet`].
    pub fn quiet(&self) -> Option<bool> {
        chosen(self.flags, 1 << 12, 1 << 11)
    }
}

fn chosen(flags: u64, only_mentions: u64, everything: u64) -> Option<bool> {
    if flags & only_mentions != 0 {
        Some(true)
    } else {
        (flags & everything != 0).then_some(false)
    }
}

fn overrides_by_channel<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<HashMap<String, ChannelOverride>, D::Error> {
    let overrides: Vec<ChannelOverride> = de::list(deserializer)?;
    Ok(overrides
        .into_iter()
        .map(|channel| (channel.channel_id.clone(), channel))
        .collect())
}

/// The signed-in user's membership of a thread.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct ThreadMember {
    #[serde(flatten, deserialize_with = "Mute::read")]
    pub mute: Option<Mute>,
    #[serde(default, deserialize_with = "de::or_default")]
    flags: u64,
}

impl ThreadMember {
    /// Reads objects only; anything else means that the user is not a member.
    pub(super) fn read<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Self>, D::Error> {
        let fields: Option<Map<String, Value>> = de::optional(deserializer)?;
        Ok(fields.and_then(|fields| Self::from_value(&Value::Object(fields)).ok()))
    }

    pub fn from_value(value: &Value) -> Result<Self> {
        super::read(value, "thread member")
    }

    /// `None` when it is the level of the thread's channel.
    pub fn level(&self) -> Option<Level> {
        [
            (1 << 3, Level::Nothing),
            (1 << 2, Level::Mentions),
            (1 << 1, Level::All),
        ]
        .into_iter()
        .find(|(flag, _)| self.flags & flag != 0)
        .map(|(_, level)| level)
    }
}
