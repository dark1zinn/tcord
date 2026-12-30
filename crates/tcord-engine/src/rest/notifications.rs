//! Muting servers, channels, conversations and threads.

use reqwest::Method;
use serde_json::{Value, json};

use crate::error::{EngineError, Result};
use crate::model::{PlaceSettings, ThreadMember, Timestamp};
use crate::session::Session;

/// Discord's number for a mute without an end.
const FOREVER: i64 = -1;

/// The fields that mute for `seconds` (-1 for good), or with `None` end a mute.
fn mute(seconds: Option<i64>) -> Result<Value> {
    let Some(seconds) = seconds else {
        return Ok(json!({"muted": false, "mute_config": null}));
    };
    let end_time = match seconds {
        FOREVER => None,
        1.. => {
            let end = Timestamp::now().as_second().saturating_add(seconds);
            Some(
                Timestamp::from_second(end)
                    .map_err(|_| invalid())?
                    .to_string(),
            )
        }
        _ => return Err(invalid()),
    };
    Ok(json!({
        "muted": true,
        "mute_config": {"selected_time_window": seconds, "end_time": end_time},
    }))
}

fn invalid() -> EngineError {
    EngineError::InvalidInput("no such mute duration".into())
}

impl Session {
    /// Change the settings of a server, or of the direct messages (`None`).
    async fn change_place(&self, guild_id: Option<&str>, body: &Value) -> Result<PlaceSettings> {
        let place = guild_id.unwrap_or("@me");
        let path = format!("/users/@me/guilds/{place}/settings");
        let value = self.call(Method::PATCH, &path, &[], Some(body)).await?;
        PlaceSettings::from_value(&value)
    }

    /// Mute a server for `seconds`, or with `None` hear from it again.
    pub async fn mute_guild(&self, guild_id: &str, seconds: Option<i64>) -> Result<PlaceSettings> {
        self.change_place(Some(guild_id), &mute(seconds)?).await
    }

    /// Like [`Self::mute_guild`] for a channel, a category or a conversation.
    pub async fn mute_channel(
        &self,
        guild_id: Option<&str>,
        channel_id: &str,
        seconds: Option<i64>,
    ) -> Result<PlaceSettings> {
        let body = json!({"channel_overrides": {channel_id: mute(seconds)?}});
        self.change_place(guild_id, &body).await
    }

    /// Like [`Self::mute_guild`] for a thread the user joined. `None` when nothing changed.
    pub async fn mute_thread(
        &self,
        thread_id: &str,
        seconds: Option<i64>,
    ) -> Result<Option<ThreadMember>> {
        let path = format!("/channels/{thread_id}/thread-members/@me/settings");
        let body = mute(seconds)?;
        let value = self.call(Method::PATCH, &path, &[], Some(&body)).await?;
        if value.is_null() {
            return Ok(None);
        }
        ThreadMember::from_value(&value).map(Some)
    }
}
