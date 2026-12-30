//! Using the buttons and menus of apps, and voting in polls.

use reqwest::Method;
use serde_json::{Value, json};

use crate::error::Result;
use crate::session::Session;

/// The type of an interaction with a part of a message.
/// See <https://docs.discord.food/interactions/receiving-and-responding#interaction-type>.
const MESSAGE_COMPONENT: u8 = 3;

/// A click on a button, or a choice in a menu.
#[derive(Debug)]
pub struct Interaction {
    pub application_id: String,
    pub guild_id: Option<String>,
    pub channel_id: String,
    pub message_id: String,
    pub message_flags: u64,
    /// Of the gateway, where the answer arrives.
    pub session_id: String,
    /// The type of the component.
    pub kind: u32,
    pub custom_id: String,
    /// What was chosen in a menu; `None` for a button.
    pub values: Option<Vec<String>>,
    pub nonce: String,
}

impl Interaction {
    fn body(&self) -> Value {
        let mut data = json!({"component_type": self.kind, "custom_id": self.custom_id});
        if let Some(values) = &self.values {
            data["type"] = json!(self.kind);
            data["values"] = json!(values);
        }
        let mut body = json!({
            "type": MESSAGE_COMPONENT,
            "nonce": self.nonce,
            "channel_id": self.channel_id,
            "message_id": self.message_id,
            "message_flags": self.message_flags,
            "application_id": self.application_id,
            "session_id": self.session_id,
            "data": data,
        });
        if let Some(guild_id) = &self.guild_id {
            body["guild_id"] = json!(guild_id);
        }
        body
    }
}

impl Session {
    /// Tell an app what the user did. Its answer comes through the gateway.
    pub async fn interact(&self, interaction: &Interaction) -> Result<()> {
        let body = interaction.body();
        self.call(Method::POST, "/interactions", &[], Some(&body))
            .await
            .map(drop)
    }

    /// Replace the user's votes in a poll; none takes them back.
    pub async fn vote(&self, channel_id: &str, message_id: &str, answers: &[u32]) -> Result<()> {
        let path = format!("/channels/{channel_id}/polls/{message_id}/answers/@me");
        let body = json!({"answer_ids": answers});
        self.call(Method::PUT, &path, &[], Some(&body))
            .await
            .map(drop)
    }
}
