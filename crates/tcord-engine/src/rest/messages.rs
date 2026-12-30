//! Messages, typing and read state.

use std::sync::atomic::{AtomicU64, Ordering};

use reqwest::Method;
use serde_json::{Value, json};
use url::form_urlencoded;

use super::array;
use super::uploads::{MAX_FILES, UploadedFile};
use crate::error::{EngineError, Result};
use crate::model::{Emoji, Message, MessageReference};
use crate::session::Session;

impl Session {
    /// Fetch a page of history in chronological order (oldest first).
    pub async fn fetch_messages(
        &self,
        channel_id: &str,
        before: Option<&str>,
        limit: u32,
    ) -> Result<Vec<Message>> {
        if !(1..=100).contains(&limit) {
            return Err(EngineError::InvalidInput(
                "limit must be between 1 and 100".into(),
            ));
        }
        let mut query = vec![("limit", limit.to_string())];
        if let Some(before) = before {
            query.push(("before", before.to_owned()));
        }
        let value = self
            .call(
                Method::GET,
                &format!("/channels/{channel_id}/messages"),
                &query,
                None,
            )
            .await?;
        let mut messages: Vec<Message> = array(&value)
            .map(Message::from_value)
            .collect::<Result<_>>()?;
        messages.sort_by_key(|message| message.id.parse::<u64>().unwrap_or(0));
        Ok(messages)
    }

    /// Send a message; with files, the text may be empty. A missing `nonce` is generated;
    /// `enforce_nonce` makes a retry with the same nonce idempotent.
    pub async fn send_message(
        &self,
        channel_id: &str,
        content: &str,
        reply_to: Option<MessageReference>,
        nonce: Option<String>,
        files: &[UploadedFile],
    ) -> Result<Message> {
        validate_message(content, files.len())?;
        let mut body = json!({
            "content": content,
            "nonce": nonce.unwrap_or_else(generate_nonce),
            "enforce_nonce": true,
            "allowed_mentions": {
                "parse": ["users", "roles", "everyone"],
                "replied_user": true,
            },
        });
        if !files.is_empty() {
            let refer = |(index, file): (usize, &UploadedFile)| {
                json!({
                    "id": index.to_string(),
                    "filename": file.name,
                    "uploaded_filename": file.uploaded_as,
                })
            };
            body["attachments"] = files.iter().enumerate().map(refer).collect();
        }
        if let Some(reference) = reply_to {
            body["message_reference"] = json!({
                "message_id": reference.message_id,
                "channel_id": reference.channel_id,
                "guild_id": reference.guild_id,
                "fail_if_not_exists": false,
            });
        }
        let value = self
            .call(
                Method::POST,
                &format!("/channels/{channel_id}/messages"),
                &[],
                Some(&body),
            )
            .await?;
        Message::from_value(&value)
    }

    pub async fn edit_message(
        &self,
        channel_id: &str,
        message_id: &str,
        content: &str,
    ) -> Result<Message> {
        validate_content(content)?;
        let value = self
            .call(
                Method::PATCH,
                &format!("/channels/{channel_id}/messages/{message_id}"),
                &[],
                Some(&json!({"content": content})),
            )
            .await?;
        Message::from_value(&value)
    }

    pub async fn delete_message(&self, channel_id: &str, message_id: &str) -> Result<()> {
        self.call(
            Method::DELETE,
            &format!("/channels/{channel_id}/messages/{message_id}"),
            &[],
            None,
        )
        .await
        .map(drop)
    }

    /// React to a message (`added`), or take that back.
    pub async fn react(
        &self,
        channel_id: &str,
        message_id: &str,
        emoji: &Emoji,
        added: bool,
    ) -> Result<()> {
        let name = match &emoji.id {
            Some(id) => format!("{}:{id}", emoji.name),
            None => emoji.name.clone(),
        };
        let name: String = form_urlencoded::byte_serialize(name.as_bytes()).collect();
        let reactions = format!("/channels/{channel_id}/messages/{message_id}/reactions/{name}");
        // Ordinary reactions are of type 0; the others cost money.
        let (method, path) = if added {
            (Method::PUT, format!("{reactions}/@me"))
        } else {
            (Method::DELETE, format!("{reactions}/0/@me"))
        };
        self.call(method, &path, &[], None).await.map(drop)
    }

    pub async fn trigger_typing(&self, channel_id: &str) -> Result<()> {
        self.call(
            Method::POST,
            &format!("/channels/{channel_id}/typing"),
            &[],
            None,
        )
        .await
        .map(drop)
    }

    /// Mark `message_id` as the last read message of the channel.
    pub async fn ack_message(&self, channel_id: &str, message_id: &str) -> Result<()> {
        self.ack(channel_id, message_id, json!({})).await
    }

    /// Like [`Self::ack_message`], going back to an older message. Discord does not count the
    /// `mentions` after it.
    pub async fn ack_back_to(
        &self,
        channel_id: &str,
        message_id: &str,
        mentions: u32,
    ) -> Result<()> {
        let manual = json!({"manual": true, "mention_count": mentions});
        self.ack(channel_id, message_id, manual).await
    }

    /// Mark the last read message of many channels at once.
    pub async fn ack_messages(&self, read: &[(String, String)]) -> Result<()> {
        for part in read.chunks(MAX_ACKS) {
            let states: Vec<Value> = part
                .iter()
                .map(|(channel_id, message_id)| {
                    json!({"read_state_type": 0, "channel_id": channel_id, "message_id": message_id})
                })
                .collect();
            let body = json!({"read_states": states});
            self.call(Method::POST, "/read-states/ack-bulk", &[], Some(&body))
                .await?;
        }
        Ok(())
    }

    /// Messages that mentioned the user in the last seven days, oldest first.
    pub async fn fetch_mentions(&self, before: Option<&str>, limit: u32) -> Result<Vec<Message>> {
        let mut query = vec![("limit", limit.to_string())];
        query.extend(before.map(|before| ("before", before.to_owned())));
        let value = self
            .call(Method::GET, "/users/@me/mentions", &query, None)
            .await?;
        let mut messages: Vec<Message> = array(&value)
            .filter_map(|message| Message::from_value(message).ok())
            .collect();
        messages.reverse();
        Ok(messages)
    }

    async fn ack(&self, channel_id: &str, message_id: &str, mut body: Value) -> Result<()> {
        let user = self.auth().snapshot().user.map(|user| user.id);
        let previous = {
            let ack = self.ack_token.lock().expect("ack token poisoned");
            match &*ack {
                Some((owner, token)) if Some(owner) == user.as_ref() => token.clone(),
                _ => None,
            }
        };
        body["token"] = json!(previous);
        let value = self
            .call(
                Method::POST,
                &format!("/channels/{channel_id}/messages/{message_id}/ack"),
                &[],
                Some(&body),
            )
            .await?;
        if let Some(user) = user {
            let token = value
                .get("token")
                .and_then(Value::as_str)
                .map(str::to_owned);
            *self.ack_token.lock().expect("ack token poisoned") = Some((user, token));
        }
        Ok(())
    }
}

/// Read states in one request. Not documented; a cautious guess.
const MAX_ACKS: usize = 100;
/// Discord's message length limit.
pub const MAX_MESSAGE_CHARS: usize = 2000;

pub(crate) fn validate_message(content: &str, files: usize) -> Result<()> {
    if files > MAX_FILES {
        return Err(EngineError::InvalidInput(format!(
            "a message can have at most {MAX_FILES} files"
        )));
    }
    if files > 0 && content.is_empty() {
        return Ok(());
    }
    validate_content(content)
}

pub(crate) fn validate_content(content: &str) -> Result<()> {
    if content.trim().is_empty() {
        return Err(EngineError::InvalidInput(
            "message content must not be empty".into(),
        ));
    }
    if content.chars().count() > MAX_MESSAGE_CHARS {
        return Err(EngineError::InvalidInput(format!(
            "message content exceeds {MAX_MESSAGE_CHARS} characters"
        )));
    }
    Ok(())
}

/// A snowflake-shaped nonce for the current time, larger than every earlier one.
pub fn generate_nonce() -> String {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let unix_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    let now = unix_ms.saturating_sub(1_420_070_400_000) << 22;
    let next = |last: u64| now.max(last + 1);
    let last = LAST.try_update(Ordering::Relaxed, Ordering::Relaxed, |last| {
        Some(next(last))
    });
    next(last.unwrap_or(0)).to_string()
}
