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

/// An emoji the way its server lists it.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct GuildEmoji {
    #[serde(flatten)]
    pub emoji: Emoji,
    /// Only members with one of these roles may use it; everybody when empty.
    #[serde(default, deserialize_with = "de::list")]
    pub roles: Vec<String>,
    /// `false` when the server lost the boosts for it.
    #[serde(default, deserialize_with = "de::optional")]
    pub available: Option<bool>,
}

impl Emoji {
    /// Whether both are the same emoji. The name of a server's emoji can change.
    pub fn is(&self, other: &Self) -> bool {
        self.id == other.id && (self.id.is_some() || self.name == other.name)
    }
}
