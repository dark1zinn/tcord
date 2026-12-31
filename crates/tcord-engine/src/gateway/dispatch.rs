//! Turns dispatch payloads into [`GatewayEvent`]s.

use serde::de::{DeserializeOwned, IgnoredAny};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use serde_json::value::RawValue;

use super::connection::{Outcome, Socket};
use super::event::{AppAnswer, ConnectionStatus, GatewayEvent, Preferences, ReadState, Ready};
use super::supervisor::Runner;
use crate::error::{EngineError, Result};
use crate::limits::resume_allowed;
use crate::model::{
    Channel, Emoji, GuildEmoji, Member, Message, PlaceSettings, PresenceOf, RawGuild, Role,
    ThreadMember, User, de,
};

impl Runner {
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
        match kind {
            "READY" => {
                let Some(raw) = read::<RawReady>(data) else {
                    return Some(Outcome::Reidentify);
                };
                self.user_id = Some(raw.user.id.clone());
                self.session_id.clone_from(&raw.session_id);
                self.resume_url = raw
                    .resume_gateway_url
                    .clone()
                    .filter(|resume| resume_allowed(resume, &self.config.url));
                *failures = 0;
                self.status(ConnectionStatus::Connected, None);
                self.accepted(socket).await;
                let ready = raw.into_ready();
                match self.ready.take() {
                    Some(first) => {
                        let _ = first.send(Ok(ready));
                    }
                    None => self.events.push(GatewayEvent::Ready(Box::new(ready))),
                }
            }
            "RESUMED" => {
                *failures = 0;
                self.status(ConnectionStatus::Connected, None);
                self.accepted(socket).await;
            }
            _ => {
                for event in decode(kind, data, self.user_id.as_deref()) {
                    self.events.push(event);
                }
            }
        }
        None
    }
}

fn read<'de, T: Deserialize<'de>>(data: &'de RawValue) -> Option<T> {
    serde_json::from_str(data.get()).ok()
}

/// The events a payload stands for; none when it is unknown or unreadable. `me` is the
/// signed-in user.
fn decode(kind: &str, data: &RawValue, me: Option<&str>) -> Vec<GatewayEvent> {
    decode_one(kind, data, me).unwrap_or_default()
}

fn decode_one(kind: &str, data: &RawValue, me: Option<&str>) -> Option<Vec<GatewayEvent>> {
    let event = match kind {
        "MESSAGE_CREATE" => GatewayEvent::MessageCreate(Box::new(read::<Message>(data)?.resolve())),
        "MESSAGE_UPDATE" => {
            // Partial updates (an embed was added) leave out the author or the content.
            let probe: UpdateProbe = read(data)?;
            probe.author.and(probe.content)?;
            GatewayEvent::MessageUpdate(Box::new(read::<Message>(data)?.resolve()))
        }
        "MESSAGE_DELETE" => {
            let deleted: Deleted = read(data)?;
            GatewayEvent::MessageDelete {
                id: deleted.id,
                channel_id: deleted.channel_id?,
                guild_id: deleted.guild_id,
            }
        }
        "MESSAGE_DELETE_BULK" => {
            let deleted: BulkDeleted = read(data)?;
            return Some(
                deleted
                    .ids
                    .into_iter()
                    .map(|id| GatewayEvent::MessageDelete {
                        id,
                        channel_id: deleted.channel_id.clone(),
                        guild_id: deleted.guild_id.clone(),
                    })
                    .collect(),
            );
        }
        "RECENT_MENTION_DELETE" => GatewayEvent::MentionForgotten {
            message_id: read::<ForgottenMention>(data)?.message_id,
        },
        "MESSAGE_REACTION_ADD" | "MESSAGE_REACTION_REMOVE" => {
            let changed: ReactionChanged = read(data)?;
            GatewayEvent::Reaction {
                channel_id: changed.channel_id,
                message_id: changed.message_id,
                user_id: changed.user_id?,
                emoji: changed.emoji?,
                added: kind == "MESSAGE_REACTION_ADD",
            }
        }
        "MESSAGE_REACTION_ADD_MANY" => {
            let many: ManyReactions = read(data)?;
            let (channel_id, message_id) = (&many.channel_id, &many.message_id);
            let events = many
                .reactions
                .into_iter()
                .flat_map(|Reacted { users, emoji }| {
                    users
                        .into_iter()
                        .map(move |user_id| GatewayEvent::Reaction {
                            channel_id: channel_id.clone(),
                            message_id: message_id.clone(),
                            user_id,
                            emoji: emoji.clone(),
                            added: true,
                        })
                });
            return Some(events.collect());
        }
        "MESSAGE_REACTION_REMOVE_ALL" | "MESSAGE_REACTION_REMOVE_EMOJI" => {
            let cleared: ReactionChanged = read(data)?;
            // Without its emoji, the second kind must not clear everything.
            if kind == "MESSAGE_REACTION_REMOVE_EMOJI" && cleared.emoji.is_none() {
                return None;
            }
            GatewayEvent::ReactionsCleared {
                channel_id: cleared.channel_id,
                message_id: cleared.message_id,
                emoji: cleared.emoji,
            }
        }
        "MESSAGE_POLL_VOTE_ADD" | "MESSAGE_POLL_VOTE_REMOVE" => {
            let vote: Vote = read(data)?;
            GatewayEvent::PollVote {
                channel_id: vote.channel_id,
                message_id: vote.message_id,
                user_id: vote.user_id,
                answer_id: vote.answer_id,
                added: kind == "MESSAGE_POLL_VOTE_ADD",
            }
        }
        "TYPING_START" => {
            let typing: Typing = read(data)?;
            GatewayEvent::TypingStart {
                channel_id: typing.channel_id,
                guild_id: typing.guild_id,
                user_id: typing.user_id,
                timestamp: typing.timestamp,
            }
        }
        "MESSAGE_ACK" => {
            let ack: Ack = read(data)?;
            GatewayEvent::MessageAck {
                channel_id: ack.channel_id,
                message_id: ack.message_id,
                mention_count: ack.mention_count,
            }
        }
        "CHANNEL_CREATE" | "CHANNEL_UPDATE" => {
            GatewayEvent::ChannelUpsert(Box::new(read::<Channel>(data)?.resolve(None, &[])))
        }
        "CHANNEL_DELETE" => {
            let deleted: Deleted = read(data)?;
            GatewayEvent::ChannelDelete {
                id: deleted.id,
                guild_id: deleted.guild_id,
            }
        }
        "GUILD_CREATE" | "GUILD_UPDATE" => {
            GatewayEvent::GuildUpsert(Box::new(read::<RawGuild>(data)?.into_guild(me)))
        }
        "GUILD_DELETE" => {
            let deleted: Deleted = read(data)?;
            GatewayEvent::GuildDelete {
                id: deleted.id,
                unavailable: deleted.unavailable,
            }
        }
        "THREAD_CREATE" | "THREAD_UPDATE" => {
            GatewayEvent::ThreadUpsert(Box::new(read::<Channel>(data)?.resolve(None, &[])))
        }
        "THREAD_DELETE" => {
            let deleted: Deleted = read(data)?;
            GatewayEvent::ThreadDelete {
                id: deleted.id,
                guild_id: deleted.guild_id,
                parent_id: deleted.parent_id,
            }
        }
        "THREAD_LIST_SYNC" => {
            let sync: ThreadSync = read(data)?;
            let threads = sync
                .threads
                .into_iter()
                .map(|thread| {
                    let mut thread = thread.resolve(Some(&sync.guild_id), &[]);
                    // `members` lists the signed-in user's memberships separately.
                    if let Some(own) = sync.members.iter().find(|own| own.id == thread.id) {
                        thread.joined = true;
                        thread.membership = Some(own.member.clone());
                    }
                    thread
                })
                .collect();
            GatewayEvent::ThreadListSync {
                guild_id: sync.guild_id,
                channel_ids: sync.channel_ids,
                threads,
            }
        }
        // Always about the signed-in user (e.g. after joining or unarchiving).
        "THREAD_MEMBER_UPDATE" => {
            let own: OwnMembership = read(data)?;
            GatewayEvent::ThreadMembership {
                thread_id: own.id,
                guild_id: own.guild_id,
                joined: true,
                member: Some(own.member),
            }
        }
        "THREAD_MEMBERS_UPDATE" => {
            let update: ThreadMembers = read(data)?;
            let me = me?;
            let joined = update.added_members.iter().any(|user| user.user_id == me);
            if !joined && !update.removed_member_ids.iter().any(|id| id == me) {
                return None;
            }
            GatewayEvent::ThreadMembership {
                thread_id: update.id,
                guild_id: update.guild_id,
                joined,
                member: None,
            }
        }
        "GUILD_MEMBER_ADD" | "GUILD_MEMBER_UPDATE" => {
            let guild: InGuild = read(data)?;
            GatewayEvent::Members {
                guild_id: guild.guild_id,
                members: vec![read::<Member>(data).filter(Member::is_known)?],
                users: read::<WithUser>(data)?.user.into_iter().collect(),
                presences: Vec::new(),
            }
        }
        "GUILD_MEMBERS_CHUNK" => {
            let mut chunk: MembersChunk = read(data)?;
            chunk.members.retain(Member::is_known);
            GatewayEvent::Members {
                guild_id: chunk.guild_id,
                members: chunk.members,
                users: read::<ChunkUsers>(data)?
                    .members
                    .into_iter()
                    .filter_map(|member| member.user)
                    .collect(),
                presences: chunk.presences,
            }
        }
        "GUILD_MEMBER_LIST_UPDATE" => GatewayEvent::MemberList(Box::new(read(data)?)),
        "INTERACTION_SUCCESS" | "INTERACTION_FAILURE" | "INTERACTION_MODAL_CREATE" => {
            let answered: Answered = read(data)?;
            GatewayEvent::Interaction {
                nonce: answered.nonce?,
                answer: match kind {
                    "INTERACTION_SUCCESS" => AppAnswer::Done,
                    "INTERACTION_FAILURE" => AppAnswer::Failed,
                    _ => AppAnswer::Form,
                },
            }
        }
        "PRESENCE_UPDATE" => GatewayEvent::Presences(vec![read(data)?]),
        "READY_SUPPLEMENTAL" => {
            let supplement: Supplement = read(data)?;
            GatewayEvent::Presences(supplement.merged_presences.into_list())
        }
        "CHANNEL_PINS_UPDATE" => {
            let changed: InChannel = read(data)?;
            GatewayEvent::PinsChanged {
                channel_id: changed.channel_id,
            }
        }
        "GUILD_EMOJIS_UPDATE" => {
            let changed: EmojisChanged = read(data)?;
            GatewayEvent::Emojis {
                guild_id: changed.guild_id,
                emojis: changed.emojis,
            }
        }
        "GUILD_ROLE_CREATE" | "GUILD_ROLE_UPDATE" => {
            let changed: RoleChanged = read(data)?;
            GatewayEvent::RoleUpsert {
                guild_id: changed.guild_id,
                role: changed.role,
            }
        }
        "GUILD_ROLE_DELETE" => {
            let deleted: RoleDeleted = read(data)?;
            GatewayEvent::RoleDelete {
                guild_id: deleted.guild_id,
                role_id: deleted.role_id,
            }
        }
        "USER_GUILD_SETTINGS_UPDATE" => GatewayEvent::PlaceSettings(Box::new(read(data)?)),
        "NOTIFICATION_SETTINGS_UPDATE" => {
            GatewayEvent::NotificationFlags(read::<NotificationSettings>(data)?.flags)
        }
        "USER_SETTINGS_UPDATE" => {
            let status = read::<UserSettings>(data)?.status?;
            GatewayEvent::DoNotDisturb(status == DO_NOT_DISTURB)
        }
        "RELATIONSHIP_ADD" | "RELATIONSHIP_UPDATE" => {
            let relationship: Relationship = read(data)?;
            GatewayEvent::Ignored {
                ignored: relationship.is_ignored()?,
                user_id: relationship.id,
            }
        }
        "RELATIONSHIP_REMOVE" => GatewayEvent::Ignored {
            user_id: read::<Relationship>(data)?.id,
            ignored: false,
        },
        _ => return None,
    };
    Some(vec![event])
}

#[derive(Deserialize)]
struct UpdateProbe {
    author: Option<IgnoredAny>,
    content: Option<IgnoredAny>,
}

/// Something identified by `id`, with whatever says where it was.
#[derive(Deserialize)]
struct Deleted {
    #[serde(deserialize_with = "de::id")]
    id: String,
    #[serde(default, deserialize_with = "de::text")]
    channel_id: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    guild_id: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    parent_id: Option<String>,
    #[serde(default, deserialize_with = "de::or_default")]
    unavailable: bool,
}

#[derive(Deserialize)]
struct BulkDeleted {
    #[serde(default, deserialize_with = "de::list")]
    ids: Vec<String>,
    #[serde(deserialize_with = "de::id")]
    channel_id: String,
    #[serde(default, deserialize_with = "de::text")]
    guild_id: Option<String>,
}

#[derive(Deserialize)]
struct ForgottenMention {
    #[serde(deserialize_with = "de::id")]
    message_id: String,
}

#[derive(Deserialize)]
struct ReactionChanged {
    #[serde(deserialize_with = "de::id")]
    channel_id: String,
    #[serde(deserialize_with = "de::id")]
    message_id: String,
    #[serde(default, deserialize_with = "de::text")]
    user_id: Option<String>,
    #[serde(default, deserialize_with = "de::optional")]
    emoji: Option<Emoji>,
}

#[derive(Deserialize)]
struct ManyReactions {
    #[serde(deserialize_with = "de::id")]
    channel_id: String,
    #[serde(deserialize_with = "de::id")]
    message_id: String,
    #[serde(default, deserialize_with = "de::list")]
    reactions: Vec<Reacted>,
}

#[derive(Deserialize)]
struct Reacted {
    #[serde(default, deserialize_with = "de::list")]
    users: Vec<String>,
    emoji: Emoji,
}

#[derive(Deserialize)]
struct Vote {
    #[serde(deserialize_with = "de::id")]
    channel_id: String,
    #[serde(deserialize_with = "de::id")]
    message_id: String,
    #[serde(deserialize_with = "de::id")]
    user_id: String,
    answer_id: u32,
}

#[derive(Deserialize)]
struct Typing {
    #[serde(deserialize_with = "de::id")]
    channel_id: String,
    #[serde(default, deserialize_with = "de::text")]
    guild_id: Option<String>,
    #[serde(deserialize_with = "de::id")]
    user_id: String,
    #[serde(default, deserialize_with = "de::or_default")]
    timestamp: i64,
}

#[derive(Deserialize)]
struct Ack {
    #[serde(deserialize_with = "de::id")]
    channel_id: String,
    #[serde(deserialize_with = "de::id")]
    message_id: String,
    #[serde(default, deserialize_with = "de::optional")]
    mention_count: Option<u32>,
}

#[derive(Deserialize)]
struct ThreadSync {
    #[serde(deserialize_with = "de::id")]
    guild_id: String,
    #[serde(default, deserialize_with = "de::optional_list")]
    channel_ids: Option<Vec<String>>,
    #[serde(default, deserialize_with = "de::list")]
    threads: Vec<Channel>,
    #[serde(default, deserialize_with = "de::list")]
    members: Vec<OwnMembership>,
}

#[derive(Deserialize)]
struct OwnMembership {
    /// The thread, not the user.
    #[serde(deserialize_with = "de::id")]
    id: String,
    #[serde(default, deserialize_with = "de::text")]
    guild_id: Option<String>,
    #[serde(flatten)]
    member: ThreadMember,
}

#[derive(Default, Deserialize)]
struct NotificationSettings {
    #[serde(default, deserialize_with = "de::or_default")]
    flags: u64,
}

const DO_NOT_DISTURB: &str = "dnd";

#[derive(Default, Deserialize)]
struct UserSettings {
    #[serde(default, deserialize_with = "de::text")]
    status: Option<String>,
}

#[derive(Deserialize)]
struct Relationship {
    #[serde(deserialize_with = "de::id")]
    id: String,
    #[serde(rename = "type", default, deserialize_with = "de::optional")]
    kind: Option<u8>,
    #[serde(default, deserialize_with = "de::optional")]
    user_ignored: Option<bool>,
}

impl Relationship {
    /// `None` when the payload does not say it.
    fn is_ignored(&self) -> Option<bool> {
        const BLOCKED: u8 = 2;
        if self.kind == Some(BLOCKED) {
            return Some(true);
        }
        self.user_ignored.or(self.kind.map(|_| false))
    }
}

#[derive(Deserialize)]
struct ThreadMembers {
    #[serde(deserialize_with = "de::id")]
    id: String,
    #[serde(default, deserialize_with = "de::text")]
    guild_id: Option<String>,
    #[serde(default, deserialize_with = "de::list")]
    added_members: Vec<AddedMember>,
    #[serde(default, deserialize_with = "de::list")]
    removed_member_ids: Vec<String>,
}

#[derive(Deserialize)]
struct AddedMember {
    #[serde(deserialize_with = "de::id")]
    user_id: String,
}

#[derive(Deserialize)]
struct InGuild {
    #[serde(deserialize_with = "de::id")]
    guild_id: String,
}

#[derive(Deserialize)]
struct MembersChunk {
    #[serde(deserialize_with = "de::id")]
    guild_id: String,
    #[serde(default, deserialize_with = "de::list")]
    members: Vec<Member>,
    #[serde(default, deserialize_with = "de::list")]
    presences: Vec<PresenceOf>,
}

/// What READY leaves out for accounts with many servers.
#[derive(Deserialize)]
struct Supplement {
    #[serde(default, deserialize_with = "de::or_default")]
    merged_presences: MergedPresences,
}

#[derive(Default, Deserialize)]
struct MergedPresences {
    #[serde(default, deserialize_with = "de::list")]
    friends: Vec<PresenceOf>,
    #[serde(default, deserialize_with = "de::sparse_list")]
    guilds: Vec<Option<Vec<PresenceOf>>>,
}

impl MergedPresences {
    fn into_list(self) -> Vec<PresenceOf> {
        let guilds = self.guilds.into_iter().flatten().flatten();
        guilds.chain(self.friends).collect()
    }
}

#[derive(Deserialize)]
struct Answered {
    #[serde(default, deserialize_with = "de::text")]
    nonce: Option<String>,
}

#[derive(Deserialize)]
struct InChannel {
    #[serde(deserialize_with = "de::id")]
    channel_id: String,
}

/// The account inside of a member.
#[derive(Deserialize)]
struct WithUser {
    #[serde(default, deserialize_with = "de::optional")]
    user: Option<User>,
}

#[derive(Deserialize)]
struct ChunkUsers {
    #[serde(default, deserialize_with = "de::list")]
    members: Vec<WithUser>,
}

#[derive(Deserialize)]
struct EmojisChanged {
    #[serde(deserialize_with = "de::id")]
    guild_id: String,
    #[serde(default, deserialize_with = "de::list")]
    emojis: Vec<GuildEmoji>,
}

#[derive(Deserialize)]
struct RoleChanged {
    #[serde(deserialize_with = "de::id")]
    guild_id: String,
    role: Role,
}

#[derive(Deserialize)]
struct RoleDeleted {
    #[serde(deserialize_with = "de::id")]
    guild_id: String,
    #[serde(deserialize_with = "de::id")]
    role_id: String,
}

/// READY, in the deduplicated (capability) and the legacy shape.
#[derive(Deserialize)]
struct RawReady {
    user: User,
    #[serde(default, deserialize_with = "de::text")]
    session_id: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    resume_gateway_url: Option<String>,
    #[serde(default, deserialize_with = "de::list")]
    users: Vec<User>,
    #[serde(default, deserialize_with = "de::sparse_list")]
    guilds: Vec<Option<RawGuild>>,
    /// Aligned with `guilds`; each entry holds the signed-in user's membership.
    #[serde(default, deserialize_with = "de::sparse_list")]
    merged_members: Vec<Option<Vec<Member>>>,
    #[serde(default, deserialize_with = "de::or_default")]
    merged_presences: MergedPresences,
    /// Of friends, in the legacy shape.
    #[serde(default, deserialize_with = "de::list")]
    presences: Vec<PresenceOf>,
    #[serde(default, deserialize_with = "de::list")]
    private_channels: Vec<Channel>,
    #[serde(default, deserialize_with = "entries")]
    read_state: Vec<RawReadState>,
    #[serde(default, deserialize_with = "entries")]
    user_guild_settings: Vec<PlaceSettings>,
    #[serde(default, deserialize_with = "de::or_default")]
    notification_settings: NotificationSettings,
    #[serde(default, deserialize_with = "de::list")]
    relationships: Vec<Relationship>,
    #[serde(default, deserialize_with = "de::or_default")]
    user_settings: UserSettings,
}

/// A list, or an object that has it as `entries` beside a version.
fn entries<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    let list = match Value::deserialize(deserializer)? {
        Value::Object(mut versioned) => versioned.remove("entries").unwrap_or_default(),
        list => list,
    };
    Ok(de::list(list).unwrap_or_default())
}

#[derive(Deserialize)]
struct RawReadState {
    #[serde(deserialize_with = "de::id")]
    id: String,
    /// 0 for channels; others track things like server events.
    #[serde(default, deserialize_with = "de::or_default")]
    read_state_type: u32,
    #[serde(default, deserialize_with = "de::text")]
    last_message_id: Option<String>,
    #[serde(default, deserialize_with = "de::or_default")]
    mention_count: u32,
}

impl RawReady {
    fn into_ready(self) -> Ready {
        let Self { user, users, .. } = self;
        let mut memberships = self.merged_members.into_iter();
        let guilds = self
            .guilds
            .into_iter()
            .filter_map(|guild| {
                let members = memberships.next().flatten().unwrap_or_default();
                let mut guild = guild?.into_guild(Some(&user.id));
                if guild.me.is_none() {
                    guild.me = members.into_iter().find(|member| member.user_id == user.id);
                }
                Some(guild)
            })
            .collect();
        let mut presences = self.presences;
        presences.extend(self.merged_presences.into_list());
        let ignored = self
            .relationships
            .into_iter()
            .filter(|relationship| relationship.is_ignored() == Some(true))
            .map(|relationship| relationship.id)
            .collect();
        Ready {
            session_id: self.session_id,
            presences,
            preferences: Preferences {
                places: self.user_guild_settings,
                flags: self.notification_settings.flags,
                ignored,
                do_not_disturb: self.user_settings.status.as_deref() == Some(DO_NOT_DISTURB),
            },
            guilds,
            private_channels: self
                .private_channels
                .into_iter()
                .map(|channel| channel.resolve(None, &users))
                .collect(),
            read_states: self
                .read_state
                .into_iter()
                .filter(|state| state.read_state_type == 0)
                .map(|state| ReadState {
                    channel_id: state.id,
                    last_message_id: state.last_message_id,
                    mention_count: state.mention_count,
                })
                .collect(),
            user,
            users,
        }
    }
}

/// Read a READY payload.
pub fn parse_ready(value: &Value) -> Result<Ready> {
    RawReady::deserialize(value)
        .map(RawReady::into_ready)
        .map_err(|_| EngineError::Protocol("unreadable READY".into()))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::model::Level;

    fn decoded(kind: &str, data: &Value) -> Vec<GatewayEvent> {
        let text = data.to_string();
        decode(kind, serde_json::from_str(&text).unwrap(), Some("1"))
    }

    fn reaction(user_id: &str, name: &str, added: bool) -> GatewayEvent {
        GatewayEvent::Reaction {
            channel_id: "10".into(),
            message_id: "5".into(),
            user_id: user_id.into(),
            emoji: Emoji {
                id: None,
                name: name.into(),
                animated: false,
            },
            added,
        }
    }

    #[test]
    fn reactions_come_one_by_one_or_many_at_once() {
        let one = json!({"channel_id": "10", "message_id": "5", "user_id": "2",
            "emoji": {"id": null, "name": "👍"}, "type": 0});
        assert_eq!(
            decoded("MESSAGE_REACTION_ADD", &one),
            [reaction("2", "👍", true)]
        );
        assert_eq!(
            decoded("MESSAGE_REACTION_REMOVE", &one),
            [reaction("2", "👍", false)]
        );
        let many = json!({"channel_id": "10", "message_id": "5", "reactions": [
            {"users": ["2", "3"], "emoji": {"name": "👍"}}, {"users": ["4"]},
            {"users": ["2"], "emoji": {"name": "🎉"}},
        ]});
        assert_eq!(
            decoded("MESSAGE_REACTION_ADD_MANY", &many),
            [
                reaction("2", "👍", true),
                reaction("3", "👍", true),
                reaction("2", "🎉", true)
            ]
        );
    }

    #[test]
    fn preferences_come_with_ready_in_both_shapes() {
        let settings = json!([{"guild_id": null, "muted": false}, {"guild_id": 7, "muted": true,
            "mute_config": {"end_time": null}, "message_notifications": 1, "channel_overrides": [
                {"channel_id": "8", "muted": true, "message_notifications": 3}, "odd"]}]);
        let mut payload = json!({"user": {"id": "1", "username": "me"},
            "user_guild_settings": settings, "notification_settings": {"flags": 16},
            "user_settings": {"status": "dnd"},
            "relationships": [{"id": "3", "type": 2}, {"id": "4", "type": 1, "user_ignored": true},
                {"id": "5", "type": 1, "user_ignored": false}]});
        let plain = parse_ready(&payload).unwrap().preferences;
        assert_eq!((plain.flags, plain.ignored.len()), (16, 2));
        assert!(plain.do_not_disturb);
        let guild = &plain.places[1];
        assert_eq!(
            (guild.guild_id.as_deref(), guild.level),
            (Some("7"), Some(Level::Mentions))
        );
        assert!(guild.mute.is_some() && plain.places[0].mute.is_none());
        assert_eq!(guild.overrides["8"].level, None);
        payload["user_guild_settings"] = json!({"entries": settings, "partial": false});
        assert_eq!(parse_ready(&payload).unwrap().preferences, plain);
    }

    #[test]
    fn blocking_and_unblocking_is_noticed() {
        let ignored = |kind: &str, data: Value| match decoded(kind, &data).pop() {
            Some(GatewayEvent::Ignored { ignored, .. }) => Some(ignored),
            _ => None,
        };
        let block = json!({"id": "2", "type": 2, "user_ignored": false});
        assert_eq!(ignored("RELATIONSHIP_ADD", block.clone()), Some(true));
        assert_eq!(ignored("RELATIONSHIP_REMOVE", block), Some(false));
        let nickname = json!({"id": "2", "nickname": "Al"});
        assert_eq!(ignored("RELATIONSHIP_UPDATE", nickname), None);
        let ignore = json!({"id": "2", "type": 1, "user_ignored": true});
        assert_eq!(ignored("RELATIONSHIP_UPDATE", ignore), Some(true));
    }

    #[test]
    fn an_unreadable_removal_does_not_clear_everything() {
        let broken = json!({"channel_id": "10", "message_id": "5", "emoji": 7});
        assert!(decoded("MESSAGE_REACTION_REMOVE_EMOJI", &broken).is_empty());
        assert!(decoded("MESSAGE_REACTION_ADD", &broken).is_empty());
        assert!(decoded("MESSAGE_POLL_VOTE_ADD", &broken).is_empty());
        assert_eq!(decoded("MESSAGE_REACTION_REMOVE_ALL", &broken).len(), 1);
    }
}
