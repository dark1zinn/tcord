use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use super::{Channel, Member, Timestamp, User, de};
use crate::error::Result;

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Attachment {
    #[serde(default, deserialize_with = "de::text_or_empty")]
    pub filename: String,
    /// Empty when Discord sent something that is not a web address.
    #[serde(default, deserialize_with = "de::link_or_empty")]
    pub url: String,
    #[serde(default, deserialize_with = "de::link")]
    pub proxy_url: Option<String>,
    #[serde(default, deserialize_with = "de::or_default")]
    #[cfg_attr(test, ts(type = "number"))]
    pub size: u64,
    #[serde(default, deserialize_with = "de::text")]
    pub content_type: Option<String>,
    #[serde(default, deserialize_with = "de::optional")]
    pub width: Option<u32>,
    #[serde(default, deserialize_with = "de::optional")]
    pub height: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct EmbedMedia {
    #[serde(deserialize_with = "de::required_link")]
    pub url: String,
    #[serde(default, deserialize_with = "de::link")]
    pub proxy_url: Option<String>,
    #[serde(default, deserialize_with = "de::optional")]
    pub width: Option<u32>,
    #[serde(default, deserialize_with = "de::optional")]
    pub height: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Embed {
    #[serde(
        rename(deserialize = "type"),
        default = "rich",
        deserialize_with = "embed_kind"
    )]
    pub kind: String,
    #[serde(default, deserialize_with = "de::text")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "de::link")]
    pub url: Option<String>,
    #[serde(default, deserialize_with = "de::optional")]
    pub image: Option<EmbedMedia>,
    #[serde(default, deserialize_with = "de::optional")]
    pub thumbnail: Option<EmbedMedia>,
    #[serde(default, deserialize_with = "de::optional")]
    pub video: Option<EmbedMedia>,
}

fn rich() -> String {
    "rich".into()
}

fn embed_kind<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    Ok(de::text(deserializer)?.unwrap_or_else(rich))
}

/// A sticker reference. `format` 1 PNG, 2 APNG, 3 LOTTIE, 4 GIF.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Sticker {
    #[serde(deserialize_with = "de::id")]
    pub id: String,
    #[serde(default, deserialize_with = "de::text_or_empty")]
    pub name: String,
    #[serde(
        rename(deserialize = "format_type"),
        default = "png",
        deserialize_with = "sticker_format"
    )]
    pub format: u8,
}

fn png() -> u8 {
    1
}

fn sticker_format<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u8, D::Error> {
    Ok(de::optional(deserializer)?.unwrap_or_else(png))
}

/// The message a reply answers.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct MessageReference {
    pub message_id: String,
    pub channel_id: String,
    pub guild_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Message {
    #[serde(deserialize_with = "de::id")]
    pub id: String,
    #[serde(deserialize_with = "de::id")]
    pub channel_id: String,
    #[serde(default, deserialize_with = "de::text")]
    pub guild_id: Option<String>,
    pub author: User,
    #[serde(default, deserialize_with = "de::optional")]
    pub member: Option<Member>,
    #[serde(default, deserialize_with = "de::text_or_empty")]
    pub content: String,
    #[serde(deserialize_with = "de::time", serialize_with = "de::write_time")]
    #[cfg_attr(test, ts(type = "number"))]
    pub timestamp: Timestamp,
    #[serde(
        default,
        deserialize_with = "de::optional_time",
        serialize_with = "de::write_optional_time"
    )]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub edited_timestamp: Option<Timestamp>,
    /// Discord's message type number.
    #[serde(
        rename(deserialize = "type"),
        default,
        deserialize_with = "de::or_default"
    )]
    pub kind: u8,
    /// Mentioned users.
    #[serde(default, deserialize_with = "de::list")]
    pub mentions: Vec<User>,
    #[serde(
        rename(deserialize = "mention_roles"),
        default,
        deserialize_with = "de::list"
    )]
    pub mention_role_ids: Vec<String>,
    #[serde(default, deserialize_with = "de::or_default")]
    pub mention_everyone: bool,
    #[serde(default, deserialize_with = "de::list")]
    pub attachments: Vec<Attachment>,
    #[serde(default, deserialize_with = "de::list")]
    pub embeds: Vec<Embed>,
    #[serde(
        rename(deserialize = "sticker_items"),
        default,
        deserialize_with = "de::list"
    )]
    pub stickers: Vec<Sticker>,
    /// The message this one replies to, when Discord sent it along.
    #[serde(
        rename(deserialize = "referenced_message"),
        default,
        deserialize_with = "de::optional"
    )]
    pub referenced: Option<Box<Message>>,
    /// The thread started from this message, if any.
    #[serde(default, deserialize_with = "de::optional")]
    pub thread: Option<Box<Channel>>,
    #[serde(default, deserialize_with = "de::text")]
    pub nonce: Option<String>,
}

impl Message {
    pub fn from_value(value: &Value) -> Result<Self> {
        super::read::<Self>(value, "message").map(Self::resolve)
    }

    /// Fill in what nested objects leave to the message around them.
    pub(crate) fn resolve(mut self) -> Self {
        if let Some(member) = &mut self.member {
            member.user_id.clone_from(&self.author.id);
        }
        self.referenced = self.referenced.map(|message| Box::new(message.resolve()));
        self.thread = self
            .thread
            .map(|thread| Box::new(thread.resolve(self.guild_id.as_deref(), &[])));
        self
    }
}
