//! Lenient reading of Discord's JSON: a field with an unexpected type counts as missing and a
//! broken list entry is skipped, so one odd value never hides a whole server.

use std::collections::HashMap;

use serde::de::{DeserializeOwned, IgnoredAny};
use serde::{Deserialize, Deserializer, Serializer};

use super::Timestamp;

#[derive(Deserialize)]
#[serde(untagged)]
enum Lossy<T> {
    Good(T),
    Bad(IgnoredAny),
}

impl<T> Lossy<T> {
    fn good(self) -> Option<T> {
        match self {
            Self::Good(value) => Some(value),
            Self::Bad(_) => None,
        }
    }
}

/// Ids and other text; Discord and old fixtures sometimes send numbers.
#[derive(Deserialize)]
#[serde(untagged)]
enum Text {
    String(String),
    Unsigned(u64),
    Signed(i64),
    Float(f64),
}

impl From<Text> for String {
    fn from(text: Text) -> Self {
        match text {
            Text::String(text) => text,
            Text::Unsigned(number) => number.to_string(),
            Text::Signed(number) => number.to_string(),
            Text::Float(number) => number.to_string(),
        }
    }
}

/// The value, or its default when it is null or has the wrong type.
pub(crate) fn or_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned + Default,
{
    Ok(Lossy::deserialize(deserializer)?.good().unwrap_or_default())
}

/// The value, or `None` when it is null or has the wrong type.
pub(crate) fn optional<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    Ok(Lossy::deserialize(deserializer)?.good())
}

/// Every readable entry of a list; none when it is not a list.
pub(crate) fn list<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    optional_list(deserializer).map(Option::unwrap_or_default)
}

/// Like [`list`], telling a missing list apart from an empty one.
pub(crate) fn optional_list<'de, D, T>(deserializer: D) -> Result<Option<Vec<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    let entries: Option<Vec<Lossy<T>>> = optional(deserializer)?;
    Ok(entries.map(|entries| entries.into_iter().filter_map(Lossy::good).collect()))
}

/// Entries by position, `None` for broken ones.
pub(crate) fn sparse_list<'de, D, T>(deserializer: D) -> Result<Vec<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    let entries: Vec<Lossy<T>> = or_default(deserializer)?;
    Ok(entries.into_iter().map(Lossy::good).collect())
}

/// A required id.
pub(crate) fn id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    Text::deserialize(deserializer).map(String::from)
}

pub(crate) fn text<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    Ok(optional::<D, Text>(deserializer)?.map(String::from))
}

pub(crate) fn text_or_empty<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    text(deserializer).map(Option::unwrap_or_default)
}

/// A web address; any other kind of address counts as missing.
pub(crate) fn link<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    Ok(text(deserializer)?.and_then(|address| crate::chat::link(&address)))
}

pub(crate) fn link_or_empty<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    link(deserializer).map(Option::unwrap_or_default)
}

pub(crate) fn required_link<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    link(deserializer)?.ok_or_else(|| serde::de::Error::custom("not a web address"))
}

/// Whether the field holds an object, whatever is in it.
pub(crate) fn is_object<'de, D: Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    Ok(optional::<D, HashMap<String, IgnoredAny>>(deserializer)?.is_some())
}

/// Permission bit sets are decimal strings since API v8 (older payloads use numbers).
pub(crate) fn bits<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    Ok(text(deserializer)?
        .and_then(|text| text.parse().ok())
        .unwrap_or(0))
}

/// A required ISO 8601 time.
pub(crate) fn time<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Timestamp, D::Error> {
    String::deserialize(deserializer)?
        .parse()
        .map_err(serde::de::Error::custom)
}

pub(crate) fn optional_time<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Timestamp>, D::Error> {
    Ok(optional::<D, String>(deserializer)?.and_then(|text| text.parse().ok()))
}

/// Times are written as milliseconds since 1970, like JavaScript's `Date.now()`.
pub(crate) fn write_time<S: Serializer>(
    time: &Timestamp,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_i64(time.as_millisecond())
}

pub(crate) fn write_optional_time<S: Serializer>(
    time: &Option<Timestamp>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match time {
        Some(time) => serializer.serialize_some(&time.as_millisecond()),
        None => serializer.serialize_none(),
    }
}
