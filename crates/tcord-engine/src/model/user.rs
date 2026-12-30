use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use super::{Timestamp, de};
use crate::error::Result;

/// A Discord account.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct User {
    #[serde(deserialize_with = "de::id")]
    pub id: String,
    #[serde(default, deserialize_with = "de::text_or_empty")]
    pub username: String,
    #[serde(default, deserialize_with = "de::text")]
    pub global_name: Option<String>,
    /// Avatar hash (`a_` prefix when animated).
    #[serde(default, deserialize_with = "de::text")]
    pub avatar: Option<String>,
    /// Asset hash of the picture drawn over the avatar.
    #[serde(
        rename(deserialize = "avatar_decoration_data"),
        default,
        deserialize_with = "decoration"
    )]
    pub avatar_decoration: Option<String>,
    #[serde(default, deserialize_with = "de::or_default")]
    pub bot: bool,
    /// Kind of Nitro, 0 for none. Only known for the signed-in user.
    #[serde(default, deserialize_with = "de::or_default", skip_serializing)]
    #[cfg_attr(test, ts(skip))]
    pub premium_type: u8,
}

fn decoration<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    #[derive(Deserialize)]
    struct Decoration {
        #[serde(default, deserialize_with = "de::text")]
        asset: Option<String>,
    }
    Ok(de::optional::<D, Decoration>(deserializer)?.and_then(|decoration| decoration.asset))
}

impl User {
    pub fn from_value(value: &Value) -> Result<Self> {
        super::read(value, "user")
    }
}

/// A server member (only the fields chat rendering and permissions need).
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(from = "RawMember", rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Member {
    /// Empty when the payload does not say whose membership it is.
    pub user_id: String,
    pub nick: Option<String>,
    /// Avatar hash for this server.
    pub avatar: Option<String>,
    pub roles: Vec<String>,
    /// A moderator took the right to write until then.
    #[serde(skip_serializing)]
    #[cfg_attr(test, ts(skip))]
    pub timed_out_until: Option<Timestamp>,
}

#[derive(Deserialize)]
struct RawMember {
    #[serde(default, deserialize_with = "de::text")]
    user_id: Option<String>,
    /// Present instead of `user_id` in payloads that are not deduplicated.
    #[serde(default, deserialize_with = "de::optional")]
    user: Option<User>,
    #[serde(default, deserialize_with = "de::text")]
    nick: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    avatar: Option<String>,
    #[serde(default, deserialize_with = "de::list")]
    roles: Vec<String>,
    #[serde(default, deserialize_with = "de::optional_time")]
    communication_disabled_until: Option<Timestamp>,
}

impl From<RawMember> for Member {
    fn from(raw: RawMember) -> Self {
        Self {
            user_id: raw
                .user_id
                .or_else(|| raw.user.map(|user| user.id))
                .unwrap_or_default(),
            nick: raw.nick,
            avatar: raw.avatar,
            roles: raw.roles,
            timed_out_until: raw.communication_disabled_until,
        }
    }
}

impl Member {
    /// `None` when the payload does not say whose membership it is.
    pub fn from_value(value: &Value) -> Option<Self> {
        super::read(value, "member").ok().filter(Self::is_known)
    }

    pub(crate) fn is_known(&self) -> bool {
        !self.user_id.is_empty()
    }
}
