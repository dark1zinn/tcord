//! Discord's own search.

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::array;
use crate::error::{EngineError, Result};
use crate::model::{Channel, Message};
use crate::session::Session;

/// Discord's limit for one page.
pub(crate) const RESULTS_PAGE: u32 = 25;
/// Discord does not go further.
pub(crate) const MAX_OFFSET: u32 = 9975;
/// Discord's code for a place whose messages are not indexed yet.
const NOT_INDEXED: u64 = 110_000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum SearchOrder {
    #[default]
    Newest,
    Oldest,
    Relevant,
}

/// What to look for. Empty lists and missing values filter nothing.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct SearchRequest {
    /// The server to search; without one, the conversation `channel_id`.
    pub guild_id: Option<String>,
    pub channel_id: Option<String>,
    pub content: String,
    pub author_ids: Vec<String>,
    /// Only in these channels of the server.
    pub channel_ids: Vec<String>,
    /// Who is mentioned.
    pub mention_ids: Vec<String>,
    /// Such as `link`, `file` or `image`.
    pub has: Vec<String>,
    /// Only newer messages.
    pub min_id: Option<String>,
    /// Only older messages.
    pub max_id: Option<String>,
    pub pinned: Option<bool>,
    pub order: SearchOrder,
}

/// One page of results.
pub struct SearchPage {
    pub messages: Vec<Message>,
    /// Threads with results, which may be archived and unknown.
    pub threads: Vec<Channel>,
    pub total: u32,
}

impl Session {
    pub async fn search(&self, request: &SearchRequest, offset: u32) -> Result<SearchPage> {
        let path = match (&request.guild_id, &request.channel_id) {
            (Some(id), _) => format!("/guilds/{id}/messages/search"),
            (None, Some(id)) => format!("/channels/{id}/messages/search"),
            (None, None) => return Err(EngineError::InvalidInput("nowhere to search".into())),
        };
        let (sort_by, sort_order) = match request.order {
            SearchOrder::Newest => ("timestamp", "desc"),
            SearchOrder::Oldest => ("timestamp", "asc"),
            SearchOrder::Relevant => ("relevance", "desc"),
        };
        let mut query: Vec<(&str, String)> = vec![
            ("sort_by", sort_by.into()),
            ("sort_order", sort_order.into()),
            ("limit", RESULTS_PAGE.to_string()),
            // Discord leaves them out for accounts that may not see them.
            ("include_nsfw", "true".into()),
        ];
        if offset > 0 {
            query.push(("offset", offset.to_string()));
        }
        if !request.content.is_empty() {
            query.push(("content", request.content.clone()));
        }
        let lists = [
            ("author_id", &request.author_ids),
            ("channel_id", &request.channel_ids),
            ("mentions", &request.mention_ids),
            ("has", &request.has),
        ];
        for (name, values) in lists {
            query.extend(values.iter().map(|value| (name, value.clone())));
        }
        query.extend(request.min_id.iter().map(|id| ("min_id", id.clone())));
        query.extend(request.max_id.iter().map(|id| ("max_id", id.clone())));
        query.extend(request.pinned.map(|pinned| ("pinned", pinned.to_string())));

        let value = self.call(Method::GET, &path, &query, None).await?;
        let Some(found) = value.get("messages") else {
            let is_early = value.get("code").and_then(Value::as_u64) == Some(NOT_INDEXED);
            let retry_after = value.get("retry_after").and_then(Value::as_f64);
            return Err(if is_early {
                EngineError::NotIndexed {
                    retry_after: retry_after.unwrap_or(0.0),
                }
            } else {
                EngineError::Protocol("a search without results".into())
            });
        };
        let guild_id = request.guild_id.as_deref();
        let threads = value.get("threads").map(array).into_iter().flatten();
        Ok(SearchPage {
            // Each result comes in a list of its own.
            messages: array(found)
                .filter_map(|group| Message::from_value(array(group).next()?).ok())
                .collect(),
            threads: threads
                .filter_map(|thread| Channel::from_value(thread, guild_id, &[]).ok())
                .collect(),
            total: value
                .get("total_results")
                .and_then(Value::as_u64)
                .map_or(0, |total| u32::try_from(total).unwrap_or(u32::MAX)),
        })
    }
}
