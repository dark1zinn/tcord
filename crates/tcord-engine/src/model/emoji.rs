use serde::{Deserialize, Serialize};

use super::de;

/// An emoji of a server, or without an id one that is ordinary text.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Emoji {
    #[serde(default, deserialize_with = "de::text")]
    pub id: Option<String>,
    /// Empty for a server's emoji that was deleted.
    #[serde(default, deserialize_with = "de::text_or_empty")]
    pub name: String,
    #[serde(default, deserialize_with = "de::or_default")]
    pub animated: bool,
}
