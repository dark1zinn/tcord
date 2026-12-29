//! Threads and forum posts.

use reqwest::Method;
use serde_json::Value;

use super::array;
use crate::discord::Channel;
use crate::error::Result;
use crate::session::Session;

const THREAD_PAGE: u32 = 25;

/// One page of [`Session::search_threads`].
#[derive(Clone, Debug, PartialEq)]
pub struct ThreadPage {
    pub threads: Vec<Channel>,
    pub has_more: bool,
}

impl Session {
    /// Threads of a text or forum channel, most recently active first.
    pub async fn search_threads(
        &self,
        channel_id: &str,
        archived: bool,
        offset: u32,
    ) -> Result<ThreadPage> {
        let query = [
            ("archived", archived.to_string()),
            ("sort_by", "last_message_time".to_owned()),
            ("sort_order", "desc".to_owned()),
            ("limit", THREAD_PAGE.to_string()),
            ("offset", offset.to_string()),
        ];
        let value = self
            .call(
                Method::GET,
                &format!("/channels/{channel_id}/threads/search"),
                &query,
                None,
            )
            .await?;
        let joined: Vec<&str> = value
            .get("members")
            .map(array)
            .into_iter()
            .flatten()
            .filter_map(|member| member.get("id").and_then(Value::as_str))
            .collect();
        let threads = value
            .get("threads")
            .map(array)
            .into_iter()
            .flatten()
            .filter_map(|thread| Channel::from_value(thread, None, &[]).ok())
            .map(|mut thread| {
                thread.joined |= joined.contains(&thread.id.as_str());
                thread
            })
            .collect();
        Ok(ThreadPage {
            threads,
            has_more: value
                .get("has_more")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }
}
