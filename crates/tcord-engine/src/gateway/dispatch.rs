//! Turns dispatch payloads into [`GatewayEvent`]s.

use std::collections::HashSet;

use serde_json::Value;
use serde_json::value::RawValue;

use super::connection::{Outcome, Socket};
use super::event::{ConnectionStatus, GatewayEvent, ReadState, Ready};
use super::supervisor::Runner;
use crate::discord::{Channel, Guild, Member, Message, Role};
use crate::error::{EngineError, Result};
use crate::limits::resume_allowed;
use crate::models::User;

impl Runner {
    fn emit(&self, event: GatewayEvent) {
        self.events.push(event);
    }

    /// Handle a dispatch. Returns an outcome only when the connection must end.
    pub(super) async fn dispatch(
        &mut self,
        socket: &mut Socket,
        kind: Option<&str>,
        data: Option<&RawValue>,
        failures: &mut u32,
    ) -> Option<Outcome> {
        let (Some(kind), Some(data)) = (kind, data) else {
            return None;
        };
        let parse = || serde_json::from_str::<Value>(data.get()).ok();
        match kind {
            "READY" => {
                let value = parse()?;
                let Ok(ready) = parse_ready(&value) else {
                    return Some(Outcome::Reidentify);
                };
                self.user_id = Some(ready.user.id.clone());
                self.session_id = value
                    .get("session_id")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                self.resume_url = value
                    .get("resume_gateway_url")
                    .and_then(Value::as_str)
                    .filter(|resume| resume_allowed(resume, &self.config.url))
                    .map(str::to_owned);
                *failures = 0;
                self.status(ConnectionStatus::Connected, None);
                self.accepted(socket).await;
                match self.ready.take() {
                    Some(first) => {
                        let _ = first.send(Ok(ready));
                    }
                    None => self.emit(GatewayEvent::Ready(Box::new(ready))),
                }
            }
            "RESUMED" => {
                *failures = 0;
                self.status(ConnectionStatus::Connected, None);
                self.accepted(socket).await;
            }
            "MESSAGE_CREATE" => {
                if let Ok(message) = Message::from_value(&parse()?) {
                    self.emit(GatewayEvent::MessageCreate(Box::new(message)));
                }
            }
            "MESSAGE_UPDATE" => {
                let value = parse()?;
                if value.get("author").is_some()
                    && value.get("content").is_some()
                    && let Ok(message) = Message::from_value(&value)
                {
                    self.emit(GatewayEvent::MessageUpdate(Box::new(message)));
                }
            }
            "MESSAGE_DELETE" => {
                let value = parse()?;
                if let (Some(id), Some(channel_id)) =
                    (text(&value, "id"), text(&value, "channel_id"))
                {
                    self.emit(GatewayEvent::MessageDelete {
                        id,
                        channel_id,
                        guild_id: text(&value, "guild_id"),
                    });
                }
            }
            "MESSAGE_DELETE_BULK" => {
                let value = parse()?;
                let channel_id = text(&value, "channel_id")?;
                let guild_id = text(&value, "guild_id");
                let ids: Vec<String> = value
                    .get("ids")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|id| id.as_str().map(str::to_owned))
                    .collect();
                for id in ids {
                    self.emit(GatewayEvent::MessageDelete {
                        id,
                        channel_id: channel_id.clone(),
                        guild_id: guild_id.clone(),
                    });
                }
            }
            "TYPING_START" => {
                let value = parse()?;
                self.emit(GatewayEvent::TypingStart {
                    channel_id: text(&value, "channel_id")?,
                    guild_id: text(&value, "guild_id"),
                    user_id: text(&value, "user_id")?,
                    timestamp: value.get("timestamp").and_then(Value::as_i64).unwrap_or(0),
                });
            }
            "MESSAGE_ACK" => {
                let value = parse()?;
                self.emit(GatewayEvent::MessageAck {
                    channel_id: text(&value, "channel_id")?,
                    message_id: text(&value, "message_id")?,
                    mention_count: value
                        .get("mention_count")
                        .and_then(Value::as_u64)
                        .map(|count| count as u32),
                });
            }
            "CHANNEL_CREATE" | "CHANNEL_UPDATE" => {
                if let Ok(channel) = Channel::from_value(&parse()?, None, &[]) {
                    self.emit(GatewayEvent::ChannelUpsert(Box::new(channel)));
                }
            }
            "CHANNEL_DELETE" => {
                let value = parse()?;
                self.emit(GatewayEvent::ChannelDelete {
                    id: text(&value, "id")?,
                    guild_id: text(&value, "guild_id"),
                });
            }
            "GUILD_CREATE" | "GUILD_UPDATE" => {
                let me = self.auth.snapshot().user.map(|user| user.id);
                if let Ok(guild) = Guild::parse(&parse()?, me.as_deref()) {
                    self.emit(GatewayEvent::GuildUpsert(Box::new(guild)));
                }
            }
            "GUILD_DELETE" => {
                let value = parse()?;
                self.emit(GatewayEvent::GuildDelete {
                    id: text(&value, "id")?,
                    unavailable: value
                        .get("unavailable")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                });
            }
            "THREAD_CREATE" | "THREAD_UPDATE" => {
                if let Ok(thread) = Channel::from_value(&parse()?, None, &[]) {
                    self.emit(GatewayEvent::ThreadUpsert(Box::new(thread)));
                }
            }
            "THREAD_DELETE" => {
                let value = parse()?;
                self.emit(GatewayEvent::ThreadDelete {
                    id: text(&value, "id")?,
                    guild_id: text(&value, "guild_id"),
                    parent_id: text(&value, "parent_id"),
                });
            }
            "THREAD_LIST_SYNC" => {
                let value = parse()?;
                let guild_id = text(&value, "guild_id")?;
                let channel_ids = value
                    .get("channel_ids")
                    .and_then(Value::as_array)
                    .map(|ids| {
                        ids.iter()
                            .filter_map(|id| id.as_str().map(str::to_owned))
                            .collect()
                    });
                // `members` lists the signed-in user's thread memberships separately.
                let joined: HashSet<&str> = value
                    .get("members")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|member| member.get("id").and_then(Value::as_str))
                    .collect();
                let threads = value
                    .get("threads")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|thread| Channel::from_value(thread, Some(&guild_id), &[]).ok())
                    .map(|mut thread| {
                        thread.joined |= joined.contains(thread.id.as_str());
                        thread
                    })
                    .collect();
                self.emit(GatewayEvent::ThreadListSync {
                    guild_id,
                    channel_ids,
                    threads,
                });
            }
            "THREAD_MEMBER_UPDATE" => {
                // Always about the signed-in user (e.g. after joining or unarchiving).
                let value = parse()?;
                self.emit(GatewayEvent::ThreadMembership {
                    thread_id: text(&value, "id")?,
                    guild_id: text(&value, "guild_id"),
                    joined: true,
                });
            }
            "THREAD_MEMBERS_UPDATE" => {
                let value = parse()?;
                let me = self.user_id.as_deref()?;
                let added = value
                    .get("added_members")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .any(|member| member.get("user_id").and_then(Value::as_str) == Some(me));
                let removed = value
                    .get("removed_member_ids")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .any(|id| id.as_str() == Some(me));
                if added || removed {
                    self.emit(GatewayEvent::ThreadMembership {
                        thread_id: text(&value, "id")?,
                        guild_id: text(&value, "guild_id"),
                        joined: added,
                    });
                }
            }
            "GUILD_MEMBER_ADD" | "GUILD_MEMBER_UPDATE" => {
                let value = parse()?;
                if let (Some(guild_id), Some(member)) =
                    (text(&value, "guild_id"), Member::from_value(&value))
                {
                    self.emit(GatewayEvent::Members {
                        guild_id,
                        members: vec![member],
                    });
                }
            }
            "GUILD_MEMBERS_CHUNK" => {
                let value = parse()?;
                let guild_id = text(&value, "guild_id")?;
                let members = value
                    .get("members")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Member::from_value)
                    .collect();
                self.emit(GatewayEvent::Members { guild_id, members });
            }
            "GUILD_ROLE_CREATE" | "GUILD_ROLE_UPDATE" => {
                let value = parse()?;
                let guild_id = text(&value, "guild_id")?;
                if let Some(Ok(role)) = value.get("role").map(Role::from_value) {
                    self.emit(GatewayEvent::RoleUpsert { guild_id, role });
                }
            }
            "GUILD_ROLE_DELETE" => {
                let value = parse()?;
                self.emit(GatewayEvent::RoleDelete {
                    guild_id: text(&value, "guild_id")?,
                    role_id: text(&value, "role_id")?,
                });
            }
            _ => {}
        }
        None
    }
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

/// Parse READY, accepting both deduplicated (capability) and legacy shapes.
pub fn parse_ready(value: &Value) -> Result<Ready> {
    let user = User::from_value(
        value
            .get("user")
            .ok_or_else(|| EngineError::Protocol("READY without user".into()))?,
    )?;
    let users: Vec<User> = value
        .get("users")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|user| User::from_value(user).ok())
        .collect();
    let merged: Vec<&Value> = value
        .get("merged_members")
        .and_then(Value::as_array)
        .map(|lists| lists.iter().collect())
        .unwrap_or_default();
    let guilds = value
        .get("guilds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(index, guild)| {
            let mut guild = Guild::parse(guild, Some(&user.id)).ok()?;
            if guild.me.is_none() {
                // merged_members is aligned with guilds; each entry lists this user's member.
                guild.me = merged
                    .get(index)
                    .and_then(|members| members.as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(Member::from_value)
                    .find(|member| member.user_id == user.id);
            }
            Some(guild)
        })
        .collect();
    let private_channels = value
        .get("private_channels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|channel| Channel::from_value(channel, None, &users).ok())
        .collect();
    let entries = match value.get("read_state") {
        Some(Value::Object(object)) => object.get("entries").and_then(Value::as_array),
        Some(Value::Array(array)) => Some(array),
        _ => None,
    };
    let read_states = entries
        .into_iter()
        .flatten()
        .filter(|entry| {
            entry
                .get("read_state_type")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                == 0
        })
        .filter_map(|entry| {
            Some(ReadState {
                channel_id: text(entry, "id")?,
                last_message_id: text(entry, "last_message_id"),
                mention_count: entry
                    .get("mention_count")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32,
            })
        })
        .collect();
    Ok(Ready {
        user,
        guilds,
        private_channels,
        read_states,
        users,
    })
}
