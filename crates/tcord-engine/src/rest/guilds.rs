//! Servers and channels.

use reqwest::Method;

use super::array;
use crate::discord::{Channel, Guild};
use crate::error::Result;
use crate::session::Session;

impl Session {
    pub async fn fetch_guilds(&self) -> Result<Vec<Guild>> {
        let value = self
            .call(Method::GET, "/users/@me/guilds", &[], None)
            .await?;
        array(&value).map(Guild::from_value).collect()
    }

    pub async fn fetch_guild_channels(&self, guild_id: &str) -> Result<Vec<Channel>> {
        let value = self
            .call(
                Method::GET,
                &format!("/guilds/{guild_id}/channels"),
                &[],
                None,
            )
            .await?;
        array(&value)
            .map(|channel| Channel::from_value(channel, Some(guild_id), &[]))
            .collect()
    }

    pub async fn fetch_private_channels(&self) -> Result<Vec<Channel>> {
        let value = self
            .call(Method::GET, "/users/@me/channels", &[], None)
            .await?;
        array(&value)
            .map(|channel| Channel::from_value(channel, None, &[]))
            .collect()
    }
}
