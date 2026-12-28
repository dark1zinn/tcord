//! Types shared by several parts of the engine.

use serde::Deserialize;

/// The signed-in Discord account (or another user referenced by the engine).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct User {
    pub id: String,
    pub username: String,
    #[serde(default)]
    pub global_name: Option<String>,
    /// Avatar hash (`a_` prefix when animated).
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub bot: bool,
}
