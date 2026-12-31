//! The in-memory chat model, built from READY plus gateway events. It does no I/O: every
//! mutation returns the [`Change`]s the interface has to know about.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use jiff::SignedDuration;

use super::attention::{Attention, Rules, end_mute};
use super::changes::Change;
use super::clean::plain;
use super::history::{Entry, History, HistoryPage};
use super::members::{MemberLists, list_id};
use super::mentions::mentioned;
use super::people::{fit, fold, last_authors};
use super::permissions::{
    self, ADD_REACTIONS, ATTACH_FILES, BYPASS_SLOWMODE, MANAGE_CHANNELS, MANAGE_MESSAGES,
    MANAGE_THREADS, MENTION_EVERYONE, PIN_MESSAGES, READ_MESSAGE_HISTORY, SEND_MESSAGES,
    SEND_MESSAGES_IN_THREADS, USE_EXTERNAL_EMOJIS, VIEW_CHANNEL,
};
use super::pins::Pins;
use super::snowflake;
use super::view::{
    ChannelItem, ChatMessage, EmojiGroup, FoundView, GuildItem, HistoryView, MemberListView,
    MemberRow, Mentionable, MentionableKind, NameKind, NameRef, PinnedMessage, PinsView,
    ProfileRole, ProfileView, Refusal, SendState, TypingUser,
};
use crate::copy::Note;
use crate::error::{EngineError, Result};
use crate::gateway::{ConnectionStatus, GatewayEvent, Ready};
use crate::model::{
    Channel, ChannelKind, Component, Emoji, Guild, Level, ListRow, Member, MemberListUpdate,
    Message, Presence, PresenceOf, Role, Status, Timestamp, User, react,
};
use crate::rest::{
    About, Interaction, MAX_OFFSET, Profile, RESULTS_PAGE, SearchPage, generate_nonce,
};

/// Most people and roles offered at once.
const MENTIONABLES: usize = 25;
/// Discord's number for buttons among the components.
const BUTTON: u32 = 2;
/// Discord's number for the message "… left the group".
const LEFT_GROUP: u8 = 2;
/// Flag of messages sent with `@silent`.
const SILENT: u32 = 1 << 12;
/// Its number for the result of a poll, sent in the name of whoever asked.
const POLL_RESULT: u8 = 46;

/// Discord repeats a typing event at least this often while someone types.
const TYPING_FOR: Duration = Duration::from_secs(10);

/// How much [`ChatStore`] keeps.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub messages_per_channel: usize,
    pub channels_with_history: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            messages_per_channel: 500,
            channels_with_history: 30,
        }
    }
}

/// What the last search found.
#[derive(Debug, Default)]
struct Found {
    /// Another one for every search, to recognise late pages.
    number: u64,
    messages: Vec<Message>,
    total: u32,
    /// Where the next page begins.
    offset: u32,
    /// They are from the copy on this computer, until Discord answers.
    from_copy: bool,
}

impl Found {
    fn has_more(&self) -> bool {
        self.offset > 0 && self.offset < self.total.min(MAX_OFFSET)
    }
}

#[derive(Clone, Debug, Default)]
struct ReadMark {
    last_message_id: Option<String>,
    mentions: u32,
}

/// See the [module](self).
#[derive(Default)]
pub struct ChatStore {
    limits: Limits,
    me: Option<User>,
    /// Of the connection the model comes from.
    session_id: Option<String>,
    /// Without channel lists; [`Self::channels`] is the live record.
    guilds: HashMap<String, Guild>,
    guild_order: Vec<String>,
    channels: HashMap<String, Channel>,
    /// Channels and threads by server.
    guild_channels: HashMap<String, HashSet<String>>,
    private_channels: HashSet<String>,
    users: HashMap<String, User>,
    members: HashMap<String, HashMap<String, Member>>,
    /// Of everybody who is known to be there or to do something.
    presences: HashMap<String, Presence>,
    member_lists: MemberLists,
    /// Members already asked for, by server and user.
    requested_members: HashSet<(String, String)>,
    read_marks: HashMap<String, ReadMark>,
    attention: Attention,
    /// The messages of all channels that mention the user, as far as they are known.
    mentions: History,
    pins: Pins,
    found: Found,
    /// What the copy of messages has to know; null while there is none.
    notes: Option<Vec<Note>>,
    histories: HashMap<String, History>,
    /// Channels with a history, least recently used first.
    recent: Vec<String>,
    /// The channels on screen; their histories are never evicted.
    active: Vec<String>,
    /// Messages not confirmed by Discord, oldest first. They survive a new session.
    outgoing: Vec<Entry>,
    /// When the user last wrote, by channel, for slow mode.
    written: HashMap<String, Timestamp>,
    typing: HashMap<String, Vec<(String, Instant)>>,
    connection: Option<ConnectionStatus>,
}

impl ChatStore {
    pub fn new(limits: Limits) -> Self {
        Self {
            limits,
            ..Self::default()
        }
    }

    // ----- loading -------------------------------------------------------------------------

    /// Start over from a READY. Unsent messages of the same account are kept.
    pub fn load_ready(&mut self, ready: Ready) -> Vec<Change> {
        let same_account = self.me.as_ref().is_some_and(|me| me.id == ready.user.id);
        let kept = std::mem::take(self);
        self.limits = kept.limits;
        self.connection = Some(ConnectionStatus::Connected);
        self.users = ready
            .users
            .into_iter()
            .map(|user| (user.id.clone(), user))
            .collect();
        self.users.insert(ready.user.id.clone(), ready.user.clone());
        self.me = Some(ready.user);
        self.session_id = ready.session_id;
        self.attention = Attention::new(ready.preferences);
        self.put_presences(ready.presences);
        for guild in ready.guilds {
            self.put_guild(guild);
        }
        for channel in ready.private_channels {
            self.put_channel(channel);
        }
        self.read_marks = ready
            .read_states
            .into_iter()
            .map(|state| {
                let mark = ReadMark {
                    last_message_id: state.last_message_id,
                    mentions: state.mention_count,
                };
                (state.channel_id, mark)
            })
            .collect();
        if same_account {
            self.active = kept.active;
            self.active.retain(|id| self.channels.contains_key(id));
            self.outgoing = kept.outgoing;
            self.written = kept.written;
            self.found = kept.found;
            self.notes = kept.notes;
            // The new connection sends the list again.
            self.member_lists.watch(kept.member_lists.guild_id);
            // A page may be on its way for any of these, so keep collecting live messages.
            for id in &kept.recent {
                if self.channels.contains_key(id) {
                    self.open_history(id);
                }
            }
        }
        vec![Change::Reset]
    }

    /// Forget everything about the account.
    pub fn clear(&mut self) -> Vec<Change> {
        *self = Self::new(self.limits);
        vec![Change::SessionEnded]
    }

    fn put_guild(&mut self, mut guild: Guild) {
        let id = guild.id.clone();
        let previous = self.guilds.remove(&id);
        if guild.channels.is_some() || previous.is_none() {
            self.drop_channels(&id, |channel| !channel.kind.is_thread());
            for channel in guild.channels.take().unwrap_or_default() {
                self.put_channel(channel);
            }
        }
        if let Some(threads) = guild.threads.take() {
            // The list holds the active threads; joined (possibly archived) ones stay.
            self.drop_channels(&id, |channel| channel.kind.is_thread() && !channel.joined);
            for thread in threads {
                self.put_channel(thread);
            }
        }
        match previous {
            // GUILD_UPDATE omits roles and our membership when they did not change.
            Some(previous) => {
                if guild.roles.is_empty() {
                    guild.roles = previous.roles;
                }
                guild.me = guild.me.or(previous.me);
                guild.default_level = guild.default_level.or(previous.default_level);
                guild.emojis = guild.emojis.or(previous.emojis);
                guild.premium_tier = guild.premium_tier.or(previous.premium_tier);
            }
            None => self.guild_order.push(id.clone()),
        }
        if let Some(me) = &guild.me {
            self.members
                .entry(id.clone())
                .or_default()
                .insert(me.user_id.clone(), me.clone());
        }
        self.guilds.insert(id, guild);
    }

    fn drop_channels(&mut self, guild_id: &str, drop: impl Fn(&Channel) -> bool) {
        let Some(ids) = self.guild_channels.get_mut(guild_id) else {
            return;
        };
        let channels = &mut self.channels;
        ids.retain(|id| {
            let keep = channels.get(id).is_some_and(|channel| !drop(channel));
            if !keep {
                channels.remove(id);
            }
            keep
        });
    }

    fn put_channel(&mut self, mut channel: Channel) {
        if channel.joined && channel.membership.is_none() {
            // Most payloads leave it out.
            let previous = self.channels.get(&channel.id);
            channel.membership = previous.and_then(|previous| previous.membership.clone());
        }
        for user in &channel.recipients {
            self.users
                .entry(user.id.clone())
                .or_insert_with(|| user.clone());
        }
        if channel.kind.is_private() {
            self.private_channels.insert(channel.id.clone());
        }
        if let Some(guild_id) = &channel.guild_id {
            self.guild_channels
                .entry(guild_id.clone())
                .or_default()
                .insert(channel.id.clone());
        }
        self.channels.insert(channel.id.clone(), channel);
    }

    fn remove_channel(&mut self, id: &str) {
        self.private_channels.remove(id);
        self.histories.remove(id);
        self.recent.retain(|recent| recent != id);
        if let Some(guild_id) = self
            .channels
            .remove(id)
            .and_then(|channel| channel.guild_id)
            && let Some(ids) = self.guild_channels.get_mut(&guild_id)
        {
            ids.remove(id);
        }
    }

    /// Store a member; `true` when it changed the signed-in user's own membership.
    fn put_member(&mut self, guild_id: &str, member: Member) -> bool {
        let mut own = false;
        if self.is_me(&member.user_id)
            && let Some(guild) = self.guilds.get_mut(guild_id)
        {
            own = guild.me.as_ref() != Some(&member);
            guild.me = Some(member.clone());
        }
        self.members
            .entry(guild_id.to_owned())
            .or_default()
            .insert(member.user_id.clone(), member);
        own
    }

    fn put_presences(&mut self, presences: Vec<PresenceOf>) -> Vec<Change> {
        let mut changed = false;
        for PresenceOf { user_id, presence } in presences {
            changed |= if presence == Presence::default() {
                self.presences.remove(&user_id).is_some()
            } else if self.presences.get(&user_id) == Some(&presence) {
                false
            } else {
                self.presences.insert(user_id, presence);
                true
            };
        }
        changed.then_some(Change::Presences).into_iter().collect()
    }

    /// What a button or menu in a message sends to its app. `custom_id` and `values` are written the
    /// way the interface knows them.
    pub(super) fn interaction(
        &self,
        channel_id: &str,
        message_id: &str,
        custom_id: &str,
        values: Vec<String>,
    ) -> Result<Interaction> {
        let message = self
            .message(channel_id, message_id)
            .ok_or(EngineError::NotFound)?;
        let mut used = None;
        let mut visit = |component: &Component| match component {
            Component::Button {
                custom_id: Some(id),
                disabled: false,
                ..
            } if plain(id) == custom_id => used = Some((BUTTON, id.clone(), None)),
            Component::Menu {
                custom_id: id,
                kind,
                options,
                disabled: false,
                ..
            } if plain(id) == custom_id => {
                let original = |value: String| {
                    let option = options.iter().find(|option| plain(&option.value) == value);
                    option.map_or(value, |option| option.value.clone())
                };
                let values = values.iter().cloned().map(original).collect();
                used = Some((kind.number(), id.clone(), Some(values)));
            }
            _ => {}
        };
        for component in &message.components {
            component.walk(&mut visit);
        }
        let (kind, custom_id, values) = used.ok_or(EngineError::NotFound)?;
        Ok(Interaction {
            // Without it, the app has the id of its account.
            application_id: message
                .application_id
                .clone()
                .unwrap_or_else(|| message.author.id.clone()),
            guild_id: message.guild_id.clone(),
            channel_id: channel_id.to_owned(),
            message_id: message_id.to_owned(),
            message_flags: message.flags.into(),
            session_id: self.session_id.clone().ok_or(EngineError::Unauthorized)?,
            kind,
            custom_id,
            values,
            nonce: generate_nonce(),
        })
    }

    /// The answers of a poll the user chose.
    pub(super) fn votes(&self, channel_id: &str, message_id: &str) -> Option<Vec<u32>> {
        let poll = self.message(channel_id, message_id)?.poll.as_ref()?;
        let voted = poll.answers.iter().filter(|answer| answer.voted);
        Some(voted.map(|answer| answer.id).collect())
    }

    /// Offline, as far as one knows, when Discord said nothing.
    pub fn presence(&self, user_id: &str) -> Presence {
        self.presences.get(user_id).cloned().unwrap_or_default()
    }

    /// What is known about somebody without asking Discord.
    pub fn person(&self, user_id: &str, guild_id: Option<&str>) -> Option<ProfileView> {
        let user = self.users.get(user_id)?;
        Some(self.profile_view(user, guild_id, About::default()))
    }

    /// Learn from a profile. Returns it the way it is shown.
    pub(super) fn put_profile(
        &mut self,
        profile: Profile,
        guild_id: Option<&str>,
    ) -> (ProfileView, Vec<Change>) {
        let Profile {
            user,
            member,
            about,
        } = profile;
        let mut changes = Vec::new();
        if let (Some(guild_id), Some(member)) = (guild_id, member)
            && !self.is_me(&user.id)
            && self.member(Some(guild_id), &user.id) != Some(&member)
        {
            self.put_member(guild_id, member);
            changes.push(Change::Members {
                guild_id: guild_id.to_owned(),
            });
        }
        let view = self.profile_view(&user, guild_id, about);
        self.users.insert(user.id.clone(), user);
        (view, changes)
    }

    fn profile_view(&self, user: &User, guild_id: Option<&str>, about: About) -> ProfileView {
        let member = self.member(guild_id, &user.id);
        let ids = member
            .map(|member| member.roles.as_slice())
            .unwrap_or_default();
        let mut roles: Vec<&Role> = ids
            .iter()
            .filter_map(|id| self.role(guild_id, id))
            .collect();
        roles.sort_by_key(|role| Reverse((role.position, snowflake(&role.id))));
        let guilds = about.mutual_guilds.iter();
        ProfileView {
            name: display_name(user, member),
            color: self.color(guild_id, member),
            roles: roles
                .into_iter()
                .map(|role| ProfileRole {
                    name: role.name.clone(),
                    color: role.color,
                })
                .collect(),
            mutual_guilds: guilds
                .filter_map(|id| Some(self.guilds.get(id)?.name.clone()))
                .collect(),
            mutual_friends: about.mutual_friends,
            bio: about.bio,
            pronouns: about.pronouns,
            tag: about.tag,
            nameplate: about.nameplate,
            badges: about.badges,
            joined_at: about.joined_at,
            member: member.cloned(),
            user: user.clone(),
        }
    }

    fn change_member_list(&mut self, mut update: MemberListUpdate) -> Vec<Change> {
        let guild_id = update.guild_id.clone();
        let people = std::mem::take(&mut update.people);
        if !self.member_lists.apply(update) {
            return Vec::new();
        }
        let mut members = Vec::new();
        let mut users = Vec::new();
        let mut presences = Vec::new();
        for person in people {
            // Names in messages are drawn again only when one of them is different.
            if self.member(Some(&guild_id), &person.user.id) != Some(&person.member) {
                members.push(person.member);
            }
            users.push(person.user);
            presences.push(person.presence);
        }
        let mut changes = if members.is_empty() {
            self.put_presences(presences)
        } else {
            let known = GatewayEvent::Members {
                guild_id,
                members,
                users: std::mem::take(&mut users),
                presences,
            };
            self.apply(known, Instant::now())
        };
        for user in users {
            self.users.insert(user.id.clone(), user);
        }
        changes.push(Change::MemberList);
        changes
    }

    /// Say whose members are on screen. Returns the channel whose list Discord has to send.
    pub(super) fn watch_members(&mut self, channel_id: Option<&str>) -> Option<(String, String)> {
        let channel = channel_id.and_then(|id| self.listed_channel(id));
        let place =
            channel.and_then(|channel| Some((channel.guild_id.clone()?, channel.id.clone())));
        self.member_lists
            .watch(place.as_ref().map(|(guild_id, _)| guild_id.clone()));
        place
    }

    /// The channel itself, or the one a thread belongs to: they have the same list.
    fn listed_channel(&self, channel_id: &str) -> Option<&Channel> {
        let channel = self.channels.get(channel_id)?;
        if !channel.kind.is_thread() {
            return Some(channel);
        }
        self.channels.get(channel.parent_id.as_ref()?)
    }

    /// `count` rows of the list of members beside a channel, from `start`.
    pub fn member_list(&self, channel_id: &str, start: u32, count: u32) -> MemberListView {
        let Some(channel) = self.listed_channel(channel_id) else {
            return MemberListView::default();
        };
        let Some(guild) = channel.guild_id.as_ref().and_then(|id| self.guilds.get(id)) else {
            return self.conversation_members(channel, start, count);
        };
        let everybody_may_view = self
            .role(Some(&guild.id), &guild.id)
            .is_some_and(|role| role.permissions & VIEW_CHANNEL != 0);
        let Some(list) = self.member_lists.of(&list_id(channel, everybody_may_view)) else {
            return MemberListView::default();
        };
        let rows = list.rows.iter().skip(start as usize).take(count as usize);
        MemberListView {
            rows: rows
                .map(|row| match row {
                    Some(ListRow::Group(id)) => MemberRow::Group {
                        name: self
                            .role(Some(&guild.id), id)
                            .map(|role| role.name.clone())
                            .unwrap_or_default(),
                        count: list.counts.get(id).copied().unwrap_or(0),
                        id: id.clone(),
                    },
                    Some(ListRow::Member(id)) => self.member_row(Some(&guild.id), id),
                    None => MemberRow::Missing,
                })
                .collect(),
            total: list.rows.len() as u32,
            members: list.members,
            loaded: true,
        }
    }

    fn member_row(&self, guild_id: Option<&str>, user_id: &str) -> MemberRow {
        let Some(user) = self.users.get(user_id) else {
            return MemberRow::Missing;
        };
        let member = self.member(guild_id, user_id);
        MemberRow::Member {
            id: user.id.clone(),
            name: display_name(user, member),
            username: user.username.clone(),
            color: self.color(guild_id, member),
            bot: user.bot,
            presence: self.presence(user_id),
        }
    }

    /// The people of a direct message, who are all known.
    fn conversation_members(&self, channel: &Channel, start: u32, count: u32) -> MemberListView {
        let mut online = Vec::new();
        let mut offline = Vec::new();
        for user in self.me.iter().chain(&channel.recipients) {
            let is_away = self.presence(&user.id).status == Status::Offline;
            // Discord does not tell the user how others see them.
            let list = if is_away && !self.is_me(&user.id) {
                &mut offline
            } else {
                &mut online
            };
            list.push(self.member_row(None, &user.id));
        }
        let members = (online.len() + offline.len()) as u32;
        let mut rows = Vec::new();
        for (id, people) in [("online", online), ("offline", offline)] {
            if !people.is_empty() {
                rows.push(MemberRow::Group {
                    id: id.into(),
                    name: String::new(),
                    count: people.len() as u32,
                });
                rows.extend(people);
            }
        }
        MemberListView {
            total: rows.len() as u32,
            rows: rows
                .into_iter()
                .skip(start as usize)
                .take(count as usize)
                .collect(),
            members,
            loaded: true,
        }
    }

    /// Learn names and roles from a message. History pages omit the server id.
    fn learn(&mut self, message: &mut Message) {
        if message.guild_id.is_none() {
            message.guild_id = self
                .channels
                .get(&message.channel_id)
                .and_then(|channel| channel.guild_id.clone());
        }
        for user in std::iter::once(&message.author).chain(&message.mentions) {
            self.users.insert(user.id.clone(), user.clone());
        }
        if let (Some(guild_id), Some(member)) = (&message.guild_id, &message.member) {
            self.put_member(&guild_id.clone(), member.clone());
        }
    }

    // ----- queries -------------------------------------------------------------------------

    pub fn me(&self) -> Option<&User> {
        self.me.as_ref()
    }

    fn is_me(&self, user_id: &str) -> bool {
        self.me.as_ref().is_some_and(|me| me.id == user_id)
    }

    pub fn connection(&self) -> Option<ConnectionStatus> {
        self.connection
    }

    /// Servers in Discord's order.
    pub fn guilds(&self) -> Vec<GuildItem> {
        self.guild_order
            .iter()
            .filter_map(|id| self.guilds.get(id))
            .map(|guild| {
                let (unread, mentions) = self.guild_badge(&guild.id);
                let place = self.attention.place(Some(&guild.id));
                let mute = place.and_then(|place| place.mute.as_ref());
                GuildItem {
                    muted: mute.is_some(),
                    muted_until: mute.and_then(|mute| mute.until),
                    id: guild.id.clone(),
                    name: guild.name.clone(),
                    icon: guild.icon.clone(),
                    unavailable: guild.unavailable,
                    unread,
                    mentions,
                }
            })
            .collect()
    }

    /// Everything listed under a server, in display order: channels without a category, then
    /// each category with its channels. Threads follow their channel, most recent first.
    pub fn guild_channels(&self, guild_id: &str) -> Vec<ChannelItem> {
        let mut children: HashMap<Option<&str>, Vec<&Channel>> = HashMap::new();
        let known = self.guild_channel_refs(guild_id).collect::<Vec<_>>();
        for channel in &known {
            // A channel whose category is unknown is listed at the top.
            let parent = channel
                .parent_id
                .as_deref()
                .filter(|parent| self.channels.contains_key(*parent));
            if channel.kind.is_thread() && (parent.is_none() || !is_listed_thread(channel)) {
                continue;
            }
            children.entry(parent).or_default().push(channel);
        }
        for siblings in children.values_mut() {
            siblings.sort_by_key(|channel| {
                let recent = channel.last_message_id.as_ref().unwrap_or(&channel.id);
                (
                    channel.kind == ChannelKind::Category,
                    if channel.kind.is_thread() {
                        u64::MAX - snowflake(recent)
                    } else {
                        0
                    },
                    // Discord lists voice channels below the text channels of a category.
                    matches!(channel.kind, ChannelKind::Voice | ChannelKind::Stage),
                    channel.position,
                    snowflake(&channel.id),
                )
            });
        }
        let mut items = Vec::with_capacity(known.len());
        self.list_under(None, 3, &children, &mut items);
        items
    }

    /// Lists `parent`'s children, each followed by its own. Three levels are enough for
    /// category, channel and thread, and keep a loop in broken data finite.
    fn list_under(
        &self,
        parent: Option<&str>,
        levels: usize,
        children: &HashMap<Option<&str>, Vec<&Channel>>,
        items: &mut Vec<ChannelItem>,
    ) {
        for channel in children.get(&parent).into_iter().flatten() {
            items.push(self.channel_item(channel));
            if levels > 1 {
                self.list_under(Some(&channel.id), levels - 1, children, items);
            }
        }
    }

    /// Direct messages, most recent first.
    pub fn private_channels(&self) -> Vec<ChannelItem> {
        let mut channels: Vec<&Channel> = self
            .private_channels
            .iter()
            .filter_map(|id| self.channels.get(id))
            .collect();
        channels.sort_by_key(|channel| {
            let recent = channel.last_message_id.as_deref().map_or(0, snowflake);
            (std::cmp::Reverse(recent), snowflake(&channel.id))
        });
        channels
            .into_iter()
            .map(|channel| self.channel_item(channel))
            .collect()
    }

    pub fn channel(&self, id: &str) -> Option<ChannelItem> {
        self.channels
            .get(id)
            .map(|channel| self.channel_item(channel))
    }

    fn guild_channel_refs(&self, guild_id: &str) -> impl Iterator<Item = &Channel> {
        self.guild_channels
            .get(guild_id)
            .into_iter()
            .flatten()
            .filter_map(|id| self.channels.get(id))
    }

    fn channel_item(&self, channel: &Channel) -> ChannelItem {
        let permissions = self.permissions(channel);
        let send = if channel.kind.is_thread() {
            SEND_MESSAGES_IN_THREADS
        } else {
            SEND_MESSAGES
        };
        // Unknown permissions count as granted; Discord has the last word anyway.
        let allowed = |bit: u64| permissions.is_none_or(|permissions| permissions & bit != 0);
        let rules = self.rules(channel);
        let now = Timestamp::now();
        let thread = channel.thread_metadata.as_ref();
        let locked = thread.is_some_and(|thread| thread.locked) && !allowed(MANAGE_THREADS);
        let timed_out = permissions
            .filter(|permissions| *permissions != permissions::ALL)
            .and_then(|_| self.timed_out_until(channel, now));
        let refusal = if timed_out.is_some() {
            Some(Refusal::TimedOut)
        } else if !allowed(send) {
            Some(Refusal::Permission)
        } else {
            locked.then_some(Refusal::Locked)
        };
        let bypasses = allowed(BYPASS_SLOWMODE | MANAGE_MESSAGES | MANAGE_CHANNELS);
        let slowmode = if bypasses {
            0
        } else {
            channel.rate_limit_per_user
        };
        let next = self.written.get(&channel.id).and_then(|written| {
            let wait = SignedDuration::from_secs(slowmode.into());
            written.checked_add(wait).ok()
        });
        ChannelItem {
            refusal,
            refused_until: timed_out,
            slowmode,
            next_message_at: next.filter(|next| *next > now),
            quiet: rules.quiet,
            muted: rules.muted,
            muted_here: rules.own_mute.is_some(),
            muted_until: rules.own_mute.and_then(|mute| mute.until),
            title: self.title(channel),
            unread: self.is_unread(&channel.id),
            mentions: self.mention_count(&channel.id),
            last_read_id: self
                .read_marks
                .get(&channel.id)
                .and_then(|mark| mark.last_message_id.clone()),
            readable: channel.kind.is_readable(),
            accessible: allowed(VIEW_CHANNEL),
            writable: channel.kind.is_readable() && refusal.is_none(),
            reactable: allowed(ADD_REACTIONS) && allowed(READ_MESSAGE_HISTORY),
            pinnable: channel.kind.is_readable() && allowed(PIN_MESSAGES | MANAGE_MESSAGES),
            attachable: channel.kind.is_readable() && refusal.is_none() && allowed(ATTACH_FILES),
            max_file_size: self.max_file_size(channel.guild_id.as_deref()),
            channel: channel.clone(),
        }
    }

    /// The larger of what the user's Nitro and the server's boosts allow.
    fn max_file_size(&self, guild_id: Option<&str>) -> u64 {
        const MIB: u64 = 1024 * 1024;
        let own = match self.me.as_ref().map(|me| me.premium_type) {
            Some(1 | 3) => 50 * MIB,
            Some(2) => 500 * MIB,
            _ => 10 * MIB,
        };
        let guild = guild_id.and_then(|id| self.guilds.get(id));
        let boosted = match guild.and_then(|guild| guild.premium_tier) {
            Some(2) => 50 * MIB,
            Some(3) => 100 * MIB,
            _ => 0,
        };
        own.max(boosted)
    }

    fn title(&self, channel: &Channel) -> String {
        if let Some(name) = channel.name.as_ref().filter(|name| !name.is_empty()) {
            return name.clone();
        }
        channel
            .recipients
            .iter()
            .map(|user| display_name(user, None))
            .collect::<Vec<_>>()
            .join(", ")
    }

    /// When the timeout of the signed-in user in the channel's server ends, if there is one.
    fn timed_out_until(&self, channel: &Channel, now: Timestamp) -> Option<Timestamp> {
        let guild = self.guilds.get(channel.guild_id.as_deref()?)?;
        guild.me.as_ref()?.timed_out_until.filter(|end| *end > now)
    }

    /// The signed-in user's permissions in a server channel; `None` when unknown.
    fn permissions(&self, channel: &Channel) -> Option<u64> {
        let permissions = self.lasting_permissions(channel)?;
        let timed_out = self.timed_out_until(channel, Timestamp::now()).is_some();
        // Whoever may do everything cannot be timed out.
        Some(if timed_out && permissions != permissions::ALL {
            permissions & permissions::WHILE_TIMED_OUT
        } else {
            permissions
        })
    }

    /// [`Self::permissions`] without a timeout.
    fn lasting_permissions(&self, channel: &Channel) -> Option<u64> {
        let guild = self.guilds.get(channel.guild_id.as_deref()?)?;
        let me = guild.me.as_ref()?;
        if !channel.kind.is_thread() {
            return Some(permissions::in_channel(
                guild,
                channel,
                &me.user_id,
                &me.roles,
            ));
        }
        let parent = self.channels.get(channel.parent_id.as_deref()?)?;
        let inherited = permissions::in_channel(guild, parent, &me.user_id, &me.roles);
        let private = channel.kind == ChannelKind::PrivateThread;
        if private && !channel.joined && inherited & MANAGE_THREADS == 0 {
            return Some(inherited & !VIEW_CHANNEL); // only members and thread managers see it
        }
        Some(inherited)
    }

    /// Whether the user may see the channel. Unknown permissions count as visible.
    pub fn can_view(&self, channel_id: &str) -> bool {
        self.channels
            .get(channel_id)
            .and_then(|channel| self.permissions(channel))
            .is_none_or(|permissions| permissions & VIEW_CHANNEL != 0)
    }

    pub fn is_unread(&self, channel_id: &str) -> bool {
        let Some(channel) = self.channels.get(channel_id) else {
            return false;
        };
        let newest = channel.last_message_id.as_deref().map_or(0, snowflake);
        let read = self
            .read_marks
            .get(channel_id)
            .and_then(|mark| mark.last_message_id.as_deref())
            .map_or(0, snowflake);
        channel.kind.is_readable() && newest > read
    }

    pub fn mention_count(&self, channel_id: &str) -> u32 {
        self.read_marks
            .get(channel_id)
            .map_or(0, |mark| mark.mentions)
    }

    /// Unread state and mentions of a server, leaving out what the user cannot see and threads
    /// they did not join.
    pub fn guild_badge(&self, guild_id: &str) -> (bool, u32) {
        self.badge(self.followed(guild_id))
    }

    /// Unread state and mentions of the direct messages.
    pub fn private_badge(&self) -> (bool, u32) {
        self.badge(self.private_refs())
    }

    /// The servers' emoji that the user may use in a channel, its own server first. Those of other
    /// servers and animated ones need Nitro.
    pub fn emojis(&self, channel_id: &str) -> Vec<EmojiGroup> {
        let Some(channel) = self.channels.get(channel_id) else {
            return Vec::new();
        };
        let premium = self.me.as_ref().is_some_and(|me| me.premium_type > 0);
        let external = premium
            && self
                .permissions(channel)
                .is_none_or(|permissions| permissions & USE_EXTERNAL_EMOJIS != 0);
        let here = channel.guild_id.as_ref();
        let others = self.guild_order.iter().filter(|id| Some(*id) != here);
        here.into_iter()
            .chain(others.filter(|_| external))
            .filter_map(|id| self.guilds.get(id))
            .filter_map(|guild| {
                let may_use = |roles: &[String]| {
                    let mine = guild.me.as_ref().map(|me| &me.roles);
                    roles.is_empty()
                        || mine.is_some_and(|mine| roles.iter().any(|role| mine.contains(role)))
                };
                let emojis: Vec<Emoji> = guild
                    .emojis
                    .iter()
                    .flatten()
                    .filter(|own| own.available != Some(false) && may_use(&own.roles))
                    .filter(|own| premium || !own.emoji.animated)
                    .map(|own| own.emoji.clone())
                    .collect();
                (!emojis.is_empty()).then(|| EmojiGroup {
                    guild_id: guild.id.clone(),
                    guild_name: guild.name.clone(),
                    emojis,
                })
            })
            .collect()
    }

    /// Whom a message in a channel can mention, by a part of the name. The best match comes first,
    /// and among equals who wrote there last. Of a server only the members known so far are found.
    pub fn mentionables(&self, channel_id: &str, query: &str) -> Vec<Mentionable> {
        let Some(channel) = self.channels.get(channel_id) else {
            return Vec::new();
        };
        let query = fold(query);
        let history = self.histories.get(channel_id);
        let authors = last_authors(
            history
                .into_iter()
                .flat_map(|history| history.entries.iter().rev())
                .map(|entry| entry.message.author.id.as_str()),
        );
        let guild_id = channel.guild_id.as_deref();
        let person = |user: &User, member: Option<&Member>| {
            let name = display_name(user, member);
            let own = user.global_name.as_deref().unwrap_or_default();
            let fits = [name.as_str(), own, user.username.as_str()];
            let fit = fits
                .into_iter()
                .filter_map(|name| fit(&query, name))
                .min()?;
            let last = authors.get(user.id.as_str()).copied().unwrap_or(usize::MAX);
            let found = Mentionable {
                kind: MentionableKind::User,
                id: user.id.clone(),
                name,
                username: Some(user.username.clone()),
                color: self.color(guild_id, member),
            };
            Some(((fit, 0, last), found))
        };
        let mut found: Vec<_> = if let Some(guild) = guild_id.and_then(|id| self.guilds.get(id)) {
            // Threads have the permissions of their channel.
            let place = channel
                .parent_id
                .as_deref()
                .filter(|_| channel.kind.is_thread())
                .and_then(|id| self.channels.get(id))
                .unwrap_or(channel);
            let sees = |member: &Member| {
                let id = &member.user_id;
                permissions::in_channel(guild, place, id, &member.roles) & VIEW_CHANNEL != 0
            };
            let people = self
                .members
                .get(&guild.id)
                .into_iter()
                .flat_map(HashMap::values)
                .filter(|member| !self.is_me(&member.user_id))
                .filter_map(|member| {
                    let user = self.users.get(&member.user_id)?;
                    person(user, Some(member)).filter(|_| sees(member))
                });
            let everyone = self
                .permissions(channel)
                .is_none_or(|permissions| permissions & MENTION_EVERYONE != 0);
            let roles = guild
                .roles
                .iter()
                .filter(|role| role.id != guild.id && (role.mentionable || everyone))
                .map(|role| Mentionable {
                    kind: MentionableKind::Role,
                    id: role.id.clone(),
                    name: role.name.clone(),
                    username: None,
                    color: (role.color != 0).then_some(role.color),
                });
            let all = ["everyone", "here"]
                .into_iter()
                .filter(|_| everyone)
                .map(|name| Mentionable {
                    kind: MentionableKind::Everyone,
                    id: name.to_owned(),
                    name: name.to_owned(),
                    username: None,
                    color: None,
                });
            let named = roles
                .chain(all)
                .filter_map(|one| Some(((fit(&query, &one.name)?, 1, usize::MAX), one)));
            people.chain(named).collect()
        } else {
            let people = channel.recipients.iter();
            people.filter_map(|user| person(user, None)).collect()
        };
        found.sort_by(|(one, a), (other, b)| {
            one.cmp(other)
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.id.cmp(&b.id))
        });
        found.truncate(MENTIONABLES);
        found.into_iter().map(|(_, one)| one).collect()
    }

    /// Everything unread or with mentions, direct messages first, then server by server.
    pub fn unread_channels(&self) -> Vec<ChannelItem> {
        let in_guilds = self
            .guild_order
            .iter()
            .flat_map(|guild_id| self.followed(guild_id));
        self.with_news(self.private_refs().chain(in_guilds))
            .map(|(channel, ..)| self.channel_item(channel))
            .collect()
    }

    fn private_refs(&self) -> impl Iterator<Item = &Channel> {
        self.private_channels
            .iter()
            .filter_map(|id| self.channels.get(id))
    }

    /// Channels of a server without the threads the user did not join.
    fn followed(&self, guild_id: &str) -> impl Iterator<Item = &Channel> {
        self.guild_channel_refs(guild_id)
            .filter(|channel| !channel.kind.is_thread() || channel.joined)
    }

    /// What the user wants to hear from a channel.
    fn rules(&self, channel: &Channel) -> Rules {
        let parent = |channel: &Channel| self.channels.get(channel.parent_id.as_deref()?);
        // A thread is in a channel, and that may be in a category.
        let above: Vec<&Channel> = parent(channel)
            .into_iter()
            .flat_map(|above| [Some(above), parent(above)])
            .flatten()
            .collect();
        let guild = channel
            .guild_id
            .as_ref()
            .and_then(|guild_id| self.guilds.get(guild_id));
        let default = guild.and_then(|guild| guild.default_level);
        self.attention.rules(channel, &above, default)
    }

    /// The channels that are news or have mentions and can be seen, with both.
    fn with_news<'a>(
        &'a self,
        channels: impl Iterator<Item = &'a Channel>,
    ) -> impl Iterator<Item = (&'a Channel, bool, u32)> {
        channels
            .map(|channel| {
                let unread = self.is_unread(&channel.id) && !self.rules(channel).quiet;
                (channel, unread, self.mention_count(&channel.id))
            })
            .filter(|(channel, unread, mentions)| {
                (*unread || *mentions > 0) && self.can_view(&channel.id)
            })
    }

    fn badge<'a>(&'a self, channels: impl Iterator<Item = &'a Channel>) -> (bool, u32) {
        self.with_news(channels)
            .fold((false, 0), |(any, sum), (_, unread, mentions)| {
                (any || unread, sum + mentions)
            })
    }

    /// A message by id, from the cached history or the outgoing ones.
    pub(super) fn message(&self, channel_id: &str, id: &str) -> Option<&Message> {
        let history = self.histories.get(channel_id)?;
        let position = history.position(id)?;
        Some(&history.entries[position].message)
    }

    /// The cached messages; empty and not loaded before [`Self::set_history`].
    pub fn history(&self, channel_id: &str) -> HistoryView {
        match self.histories.get(channel_id) {
            Some(history) => HistoryView {
                messages: history
                    .entries
                    .iter()
                    .map(|entry| self.message_view(entry))
                    .collect(),
                has_more_before: history.has_more_before,
                has_more_after: history.has_more_after,
                loaded: history.loaded,
            },
            None => HistoryView {
                messages: self
                    .outgoing_in(channel_id)
                    .map(|entry| self.message_view(entry))
                    .collect(),
                has_more_before: true,
                has_more_after: false,
                loaded: false,
            },
        }
    }

    /// What mentioned the user in the last days; not loaded before [`Self::set_mentions`].
    pub fn mentions(&self) -> HistoryView {
        let entries = self.mentions.entries.iter();
        HistoryView {
            messages: entries.map(|entry| self.message_view(entry)).collect(),
            has_more_before: self.mentions.has_more_before,
            has_more_after: false,
            loaded: self.mentions.loaded,
        }
    }

    pub(super) fn oldest_mention(&self) -> Option<&str> {
        self.mentions.oldest_sent()
    }

    /// Which part of the history is there; another one after every jump.
    pub(super) fn part(&self, channel_id: &str) -> Option<u64> {
        self.histories.get(channel_id).map(|history| history.part)
    }

    pub(super) fn newest_sent(&self, channel_id: &str) -> Option<&str> {
        self.histories.get(channel_id)?.newest_sent()
    }

    pub(super) fn oldest_sent(&self, channel_id: &str) -> Option<&str> {
        self.histories.get(channel_id)?.oldest_sent()
    }

    fn message_view(&self, entry: &Entry) -> ChatMessage {
        let message = &entry.message;
        let guild_id = message.guild_id.as_deref();
        let member = message
            .member
            .as_ref()
            .or_else(|| self.member(guild_id, &message.author.id));
        ChatMessage {
            state: entry.state,
            uploaded: entry.uploaded,
            author_name: display_name(&message.author, member),
            author_color: self.color(guild_id, member),
            mentions_me: self.mentions_me(message),
            names: self.names(message),
            message: message.clone(),
        }
    }

    fn names(&self, message: &Message) -> Vec<NameRef> {
        let guild_id = message.guild_id.as_deref();
        let mut wanted = mentioned(message.texts().into_iter());
        let origin = message.origin.as_ref();
        if let Some(channel_id) = origin.and_then(|origin| origin.channel_id.as_deref())
            && !wanted.contains(&(NameKind::Channel, channel_id))
        {
            wanted.push((NameKind::Channel, channel_id));
        }
        let snapshots = message.snapshots.iter();
        let referenced = message.referenced.iter().map(|message| &message.author);
        // Notices are about the people they mention without naming them in a text.
        let named = message.mentions.iter().chain(referenced);
        for user in named.clone() {
            if !wanted.contains(&(NameKind::User, &user.id)) {
                wanted.push((NameKind::User, &user.id));
            }
        }
        let users: Vec<&User> = named
            .chain(snapshots.flat_map(|snapshot| &snapshot.mentions))
            .collect();
        wanted
            .into_iter()
            .filter_map(|(kind, id)| {
                let (name, color) = match kind {
                    NameKind::User => {
                        let user = users
                            .iter()
                            .copied()
                            .find(|user| user.id == id)
                            .or_else(|| self.users.get(id))?;
                        (display_name(user, self.member(guild_id, id)), None)
                    }
                    NameKind::Role => {
                        let role = self.role(guild_id, id)?;
                        (role.name.clone(), (role.color != 0).then_some(role.color))
                    }
                    NameKind::Channel => (self.channels.get(id)?.name.clone()?, None),
                };
                Some(NameRef {
                    kind,
                    id: id.to_owned(),
                    name,
                    color,
                })
            })
            .collect()
    }

    fn member(&self, guild_id: Option<&str>, user_id: &str) -> Option<&Member> {
        self.members.get(guild_id?)?.get(user_id)
    }

    fn role(&self, guild_id: Option<&str>, role_id: &str) -> Option<&Role> {
        let roles = &self.guilds.get(guild_id?)?.roles;
        roles.iter().find(|role| role.id == role_id)
    }

    /// Colour of the member's highest coloured role, like Discord's name colour.
    fn color(&self, guild_id: Option<&str>, member: Option<&Member>) -> Option<u32> {
        member?
            .roles
            .iter()
            .filter_map(|id| self.role(guild_id, id))
            .filter(|role| role.color != 0)
            .max_by_key(|role| (role.position, snowflake(&role.id)))
            .map(|role| role.color)
    }

    fn mentions_me(&self, message: &Message) -> bool {
        let Some(me) = &self.me else {
            return false;
        };
        if message.author.id == me.id {
            return false;
        }
        let place = self.attention.place(message.guild_id.as_deref());
        let everyone = place.is_none_or(|place| !place.suppress_everyone);
        let by_role = place.is_none_or(|place| !place.suppress_roles);
        (message.mention_everyone && everyone)
            || message.mentions.iter().any(|user| user.id == me.id)
            || by_role
                && self
                    .member(message.guild_id.as_deref(), &me.id)
                    .is_some_and(|member| {
                        let roles = &message.mention_role_ids;
                        roles.iter().any(|role| member.roles.contains(role))
                    })
    }

    /// Whether a message of somebody else raises the count beside its channel. Discord counts by
    /// the same rules without telling its clients, so both have to agree.
    fn counts(&self, message: &Message) -> bool {
        if self.attention.ignores(&message.author.id) {
            return false;
        }
        if self.mentions_me(message) {
            return true;
        }
        let Some(channel) = self.channels.get(&message.channel_id) else {
            return false;
        };
        if channel.kind.is_private() {
            return message.kind != LEFT_GROUP && !self.rules(channel).muted;
        }
        let is_voice = matches!(channel.kind, ChannelKind::Voice | ChannelKind::Stage);
        self.attention.counts_everything() && !is_voice && {
            let rules = self.rules(channel);
            !rules.muted && rules.level == Level::All
        }
    }

    /// The alert for a new message, if the user should hear about it right away: it is to them, and
    /// neither they nor the sender asked for silence.
    fn alert(&self, message: &Message) -> Option<Change> {
        let channel = self.channels.get(&message.channel_id)?;
        let private = channel.kind.is_private() && message.kind != LEFT_GROUP;
        let wanted = (private || self.mentions_me(message))
            && !self.is_me(&message.author.id)
            && !self.attention.do_not_disturb
            && !self.attention.ignores(&message.author.id)
            && message.flags & SILENT == 0;
        if !wanted || !self.can_view(&channel.id) {
            return None;
        }
        let rules = self.rules(channel);
        if rules.muted || rules.level == Level::Nothing {
            return None;
        }
        let entry = Entry::sent(message.clone());
        Some(Change::Alert {
            message: Box::new(self.message_view(&entry)),
            channel: Box::new(self.channel_item(channel)),
        })
    }

    /// End the mutes whose time is over.
    pub fn expire_mutes(&mut self, now: Timestamp) -> Vec<Change> {
        let mut places = self.attention.expire(now);
        for channel in self.channels.values_mut() {
            if let Some(member) = &mut channel.membership
                && end_mute(&mut member.mute, now)
                && !places.contains(&channel.guild_id)
            {
                places.push(channel.guild_id.clone());
            }
        }
        places
            .into_iter()
            .map(|guild_id| Change::Channels { guild_id })
            .collect()
    }

    /// People whose nickname and roles are needed for `user_ids` but unknown. Each is returned
    /// only once.
    pub fn missing_members<'a>(
        &mut self,
        guild_id: &str,
        user_ids: impl IntoIterator<Item = &'a str>,
    ) -> Vec<String> {
        user_ids
            .into_iter()
            .filter(|id| self.member(Some(guild_id), id).is_none())
            .map(str::to_owned)
            .collect::<Vec<_>>()
            .into_iter()
            .filter(|id| {
                self.requested_members
                    .insert((guild_id.to_owned(), id.clone()))
            })
            .collect()
    }

    pub fn typing_users(&self, channel_id: &str, now: Instant) -> Vec<TypingUser> {
        let guild_id = self
            .channels
            .get(channel_id)
            .and_then(|channel| channel.guild_id.as_deref());
        self.typing
            .get(channel_id)
            .into_iter()
            .flatten()
            .filter(|(_, until)| *until > now)
            .filter_map(|(id, _)| self.users.get(id))
            .map(|user| TypingUser {
                id: user.id.clone(),
                name: display_name(user, self.member(guild_id, &user.id)),
            })
            .collect()
    }

    /// When the next typing notice runs out.
    pub(super) fn typing_ends(&self) -> Option<Instant> {
        self.typing
            .values()
            .flatten()
            .map(|(_, until)| *until)
            .min()
    }

    /// Drop typing notices that ran out.
    pub fn expire_typing(&mut self, now: Instant) -> Vec<Change> {
        let mut changes = Vec::new();
        self.typing.retain(|channel_id, typers| {
            let before = typers.len();
            typers.retain(|(_, until)| *until > now);
            if typers.len() != before {
                changes.push(Change::Typing {
                    channel_id: channel_id.clone(),
                });
            }
            !typers.is_empty()
        });
        changes
    }

    // ----- local actions -------------------------------------------------------------------

    pub fn set_active(&mut self, channel_ids: Vec<String>) {
        for id in &channel_ids {
            self.touch(id);
        }
        self.active = channel_ids;
    }

    /// Mark a history as just used.
    fn touch(&mut self, channel_id: &str) {
        if let Some(position) = self.recent.iter().position(|recent| recent == channel_id) {
            let id = self.recent.remove(position);
            self.recent.push(id);
        }
    }

    /// The history of a channel, created with its unsent messages when there is none.
    fn open_history(&mut self, channel_id: &str) -> &mut History {
        if !self.histories.contains_key(channel_id) {
            let history = History::starting_with(self.outgoing_in(channel_id).cloned());
            self.histories.insert(channel_id.to_owned(), history);
            self.recent.push(channel_id.to_owned());
            self.evict();
        }
        self.touch(channel_id);
        self.histories.entry(channel_id.to_owned()).or_default()
    }

    fn evict(&mut self) {
        while self.recent.len() > self.limits.channels_with_history {
            // The last one is in use right now, even when it is not the active channel.
            let evictable = self.recent.len() - 1;
            let oldest = self.recent[..evictable]
                .iter()
                .position(|id| !self.active.contains(id));
            let Some(oldest) = oldest else {
                return;
            };
            let id = self.recent.remove(oldest);
            self.histories.remove(&id);
        }
    }

    fn outgoing_in<'a>(&'a self, channel_id: &'a str) -> impl Iterator<Item = &'a Entry> {
        self.outgoing
            .iter()
            .filter(move |entry| entry.message.channel_id == channel_id)
    }

    /// A page is about to be fetched: keep live messages from now on.
    pub fn begin_history(&mut self, channel_id: &str, page: &HistoryPage) {
        self.open_history(channel_id).begin(page);
    }

    /// Store a fetched page, oldest first. `full` means there may be more before it.
    pub fn set_history(
        &mut self,
        channel_id: &str,
        page: &HistoryPage,
        mut messages: Vec<Message>,
        full: bool,
    ) -> Vec<Change> {
        let mut changes = Vec::new();
        for message in &mut messages {
            self.learn(message);
            changes = self.note_written(message).into_iter().collect();
        }
        self.note(|| Note::Page(messages.clone()));
        self.open_history(channel_id).set(page, messages, full);
        changes.push(Change::History {
            channel_id: channel_id.to_owned(),
        });
        changes
    }

    /// Store a fetched page of mentions, like [`Self::set_history`].
    pub fn set_mentions(&mut self, mut page: Vec<Message>, older: bool, full: bool) -> Vec<Change> {
        page.retain(|message| !self.attention.ignores(&message.author.id));
        for message in &mut page {
            self.learn(message);
        }
        if older {
            self.mentions.add_older(page, full);
        } else {
            self.mentions.set_newest(page, full);
        }
        vec![Change::Mentions]
    }

    /// Show a message that is being sent. Its id and nonce must be the same.
    pub fn add_outgoing(&mut self, mut message: Message) -> Vec<Change> {
        self.learn(&mut message);
        let entry = Entry {
            uploaded: (!message.attachments.is_empty()).then_some(0),
            message,
            state: SendState::Pending,
        };
        match self.outgoing_position(&entry.message.id) {
            Some(position) => self.outgoing[position] = entry.clone(),
            None => self.outgoing.push(entry.clone()),
        }
        self.upsert(entry)
    }

    pub(super) fn outgoing(&self, nonce: &str) -> Option<(&Message, SendState)> {
        let entry = &self.outgoing[self.outgoing_position(nonce)?];
        Some((&entry.message, entry.state))
    }

    fn outgoing_position(&self, nonce: &str) -> Option<usize> {
        self.outgoing
            .iter()
            .position(|entry| entry.message.id == nonce)
    }

    /// Discord confirmed `message`, sent with `nonce`. The REST answer and the gateway event
    /// may come in any order.
    pub fn confirm_outgoing(&mut self, nonce: &str, mut message: Message) -> Vec<Change> {
        self.learn(&mut message);
        let mut changes = self.discard_outgoing(nonce);
        self.note(|| Note::Keep(Box::new(message.clone())));
        changes.extend(self.note_written(&message));
        changes.extend(self.upsert(Entry::sent(message)));
        changes
    }

    pub fn fail_outgoing(&mut self, nonce: &str) -> Vec<Change> {
        let Some(position) = self.outgoing_position(nonce) else {
            return Vec::new(); // confirmed through the gateway meanwhile
        };
        self.outgoing[position].state = SendState::Failed;
        self.outgoing[position].uploaded = None;
        self.upsert(self.outgoing[position].clone())
    }

    /// How much of the files of an unsent message is on its way, in percent.
    pub(super) fn set_uploaded(&mut self, nonce: &str, percent: u8) -> Vec<Change> {
        let Some(position) = self.outgoing_position(nonce) else {
            return Vec::new();
        };
        self.outgoing[position].uploaded = Some(percent);
        self.upsert(self.outgoing[position].clone())
    }

    /// The messages Discord does not have, oldest first.
    pub(super) fn unsent(&self) -> Vec<ChatMessage> {
        self.outgoing
            .iter()
            .map(|entry| self.message_view(entry))
            .collect()
    }

    /// The user wrote there; slow mode counts from the last time.
    fn note_written(&mut self, message: &Message) -> Option<Change> {
        if !self.is_me(&message.author.id) {
            return None;
        }
        let written = self.written.entry(message.channel_id.clone());
        let last = written.or_insert(message.timestamp);
        *last = (*last).max(message.timestamp);
        self.slowmode_changed(&message.channel_id)
    }

    /// Discord refused a message: the next one is accepted after `wait`.
    pub(super) fn slowed(&mut self, channel_id: &str, wait: Duration) -> Vec<Change> {
        let Some(channel) = self.channels.get(channel_id) else {
            return Vec::new();
        };
        let slowmode = Duration::from_secs(channel.rate_limit_per_user.into());
        if slowmode.is_zero() {
            return Vec::new();
        }
        let since = SignedDuration::try_from(slowmode.saturating_sub(wait)).unwrap_or_default();
        if let Ok(written) = Timestamp::now().checked_sub(since) {
            self.written.insert(channel_id.to_owned(), written);
        }
        self.slowmode_changed(channel_id).into_iter().collect()
    }

    fn slowmode_changed(&self, channel_id: &str) -> Option<Change> {
        let channel = self.channels.get(channel_id)?;
        (channel.rate_limit_per_user > 0).then(|| Change::Unread {
            channel_ids: vec![channel_id.to_owned()],
        })
    }

    /// Forget an unsent message.
    pub fn discard_outgoing(&mut self, nonce: &str) -> Vec<Change> {
        let Some(position) = self.outgoing_position(nonce) else {
            return Vec::new();
        };
        let entry = self.outgoing.remove(position);
        self.remove_message(&entry.message.channel_id, nonce)
    }

    /// Everything up to `message_id` was read.
    pub fn mark_read(&mut self, channel_id: &str, message_id: &str) -> Vec<Change> {
        let mark = self.read_marks.entry(channel_id.to_owned()).or_default();
        let read = mark.last_message_id.as_deref().map_or(0, snowflake);
        if mark.mentions == 0 && read >= snowflake(message_id) {
            return Vec::new();
        }
        mark.last_message_id = Some(message_id.to_owned());
        mark.mentions = 0;
        vec![unread(channel_id)]
    }

    /// Everything in these channels was read. Returns the newest message of each that had news.
    pub fn mark_all_read(
        &mut self,
        channel_ids: &[String],
    ) -> (Vec<Change>, Vec<(String, String)>) {
        let read: Vec<(String, String)> = channel_ids
            .iter()
            .filter_map(|id| {
                let newest = self.channels.get(id)?.last_message_id.clone()?;
                (!self.mark_read(id, &newest).is_empty()).then(|| (id.clone(), newest))
            })
            .collect();
        if read.is_empty() {
            return (Vec::new(), read);
        }
        let channel_ids = read.iter().map(|(id, _)| id.clone()).collect();
        (vec![Change::Unread { channel_ids }], read)
    }

    /// The user wants to come back to `message_id` and what follows. Returns what is still read,
    /// and how many mentions come after it.
    pub fn mark_unread(
        &mut self,
        channel_id: &str,
        message_id: &str,
    ) -> (Vec<Change>, String, u32) {
        let first = snowflake(message_id);
        // No message has this id, but Discord only compares it with others.
        let read = first.saturating_sub(1).to_string();
        let mentions = self.histories.get(channel_id).map_or(0, |history| {
            let messages = history.entries.iter().filter(|entry| {
                entry.state == SendState::Sent && snowflake(&entry.message.id) >= first
            });
            messages.filter(|entry| self.counts(&entry.message)).count()
        });
        let mentions = u32::try_from(mentions).unwrap_or(u32::MAX);
        let mark = ReadMark {
            last_message_id: Some(read.clone()),
            mentions,
        };
        self.read_marks.insert(channel_id.to_owned(), mark);
        (vec![unread(channel_id)], read, mentions)
    }

    /// Add threads fetched over REST (forum posts, a channel's threads).
    pub fn set_threads(&mut self, threads: Vec<Channel>) -> Vec<Change> {
        let mut guilds: Vec<Option<String>> = Vec::new();
        for thread in threads {
            if !guilds.contains(&thread.guild_id) {
                guilds.push(thread.guild_id.clone());
            }
            self.put_channel(thread);
        }
        guilds
            .into_iter()
            .map(|guild_id| Change::Channels { guild_id })
            .collect()
    }

    // ----- gateway events ------------------------------------------------------------------

    pub fn apply(&mut self, event: GatewayEvent, now: Instant) -> Vec<Change> {
        match event {
            GatewayEvent::Ready(ready) => self.load_ready(*ready),
            GatewayEvent::MessageCreate(message) => self.message_created(*message),
            GatewayEvent::MessageUpdate(mut message) => {
                self.learn(&mut message);
                self.note(|| Note::Keep(message.clone()));
                let mut changes = self.replace_listed(&message);
                if self.mentions.position(&message.id).is_some() {
                    self.mentions.upsert(Entry::sent((*message).clone()));
                    changes.push(Change::Mentions);
                }
                let Some(known) = self.message(&message.channel_id, &message.id) else {
                    return changes;
                };
                // An update leaves out what did not change.
                if message.reactions.is_none() {
                    message.reactions.clone_from(&known.reactions);
                }
                if let (Some(poll), Some(known)) = (&mut message.poll, &known.poll) {
                    poll.keep_votes(known);
                }
                changes.extend(self.upsert(Entry::sent(*message)));
                changes
            }
            GatewayEvent::MessageDelete { id, channel_id, .. } => {
                self.note(|| Note::Forget(id.clone()));
                let mut changes = self.remove_message(&channel_id, &id);
                changes.extend(self.forget_mention(&id));
                changes.extend(self.forget_listed(&id));
                changes
            }
            GatewayEvent::MentionForgotten { message_id } => {
                self.forget_mention(&message_id).into_iter().collect()
            }
            GatewayEvent::Reaction {
                channel_id,
                message_id,
                user_id,
                emoji,
                added,
            } => {
                let own = self.is_me(&user_id);
                self.change_message(&channel_id, &message_id, |message| {
                    let reactions = message.reactions.get_or_insert_default();
                    react(reactions, emoji, added, own);
                })
            }
            GatewayEvent::ReactionsCleared {
                channel_id,
                message_id,
                emoji,
            } => self.change_message(&channel_id, &message_id, |message| {
                let reactions = message.reactions.get_or_insert_default();
                reactions
                    .retain(|other| emoji.as_ref().is_some_and(|emoji| !other.emoji.is(emoji)));
            }),
            GatewayEvent::PollVote {
                channel_id,
                message_id,
                user_id,
                answer_id,
                added,
            } => {
                let own = self.is_me(&user_id);
                self.change_message(&channel_id, &message_id, |message| {
                    if let Some(poll) = &mut message.poll {
                        poll.vote(answer_id, added, own);
                    }
                })
            }
            GatewayEvent::TypingStart {
                channel_id,
                user_id,
                ..
            } => {
                if self.is_me(&user_id) {
                    return Vec::new();
                }
                let typers = self.typing.entry(channel_id.clone()).or_default();
                typers.retain(|(id, _)| *id != user_id);
                typers.push((user_id, now + TYPING_FOR));
                vec![Change::Typing { channel_id }]
            }
            GatewayEvent::MessageAck {
                channel_id,
                message_id,
                mention_count,
            } => {
                let change = unread(&channel_id);
                // The answer to our own request may leave the count out.
                let known = self
                    .read_marks
                    .get(&channel_id)
                    .filter(|mark| mark.last_message_id.as_deref() == Some(message_id.as_str()));
                let mark = ReadMark {
                    mentions: mention_count
                        .or(known.map(|mark| mark.mentions))
                        .unwrap_or(0),
                    last_message_id: Some(message_id),
                };
                self.read_marks.insert(channel_id, mark);
                vec![change]
            }
            GatewayEvent::ChannelUpsert(channel) => {
                let guild_id = channel.guild_id.clone();
                self.put_channel(*channel);
                vec![Change::Channels { guild_id }]
            }
            GatewayEvent::ChannelDelete { id, guild_id } => {
                self.remove_channel(&id);
                self.note(|| Note::ForgetChannel(id));
                vec![Change::Channels { guild_id }]
            }
            GatewayEvent::GuildUpsert(guild) => {
                let guild_id = Some(guild.id.clone());
                self.put_guild(*guild);
                vec![Change::Guilds, Change::Channels { guild_id }]
            }
            GatewayEvent::GuildDelete { id, unavailable } => self.guild_deleted(id, unavailable),
            GatewayEvent::Status { status, retry_in } => {
                self.connection = Some(status);
                vec![Change::Connection { status, retry_in }]
            }
            GatewayEvent::SessionInvalidated => self.clear(),
            GatewayEvent::ThreadUpsert(mut thread) => {
                // Thread updates omit membership; it changes through ThreadMembership.
                thread.joined |= self
                    .channels
                    .get(&thread.id)
                    .is_some_and(|previous| previous.joined);
                let guild_id = thread.guild_id.clone();
                self.put_channel(*thread);
                vec![Change::Channels { guild_id }]
            }
            GatewayEvent::ThreadMembership {
                thread_id,
                joined,
                member,
                ..
            } => match self.channels.get_mut(&thread_id) {
                Some(thread) if thread.joined != joined || member.is_some() => {
                    thread.joined = joined;
                    thread.membership = member.or(thread.membership.take()).filter(|_| joined);
                    vec![Change::Channels {
                        guild_id: thread.guild_id.clone(),
                    }]
                }
                _ => Vec::new(),
            },
            GatewayEvent::ThreadDelete { id, guild_id, .. } => {
                self.remove_channel(&id);
                self.note(|| Note::ForgetChannel(id));
                vec![Change::Channels { guild_id }]
            }
            GatewayEvent::ThreadListSync {
                guild_id,
                channel_ids,
                threads,
            } => {
                self.drop_channels(&guild_id, |channel| {
                    let synced = channel_ids.as_ref().is_none_or(|parents| {
                        let parent = channel.parent_id.as_ref();
                        parent.is_some_and(|parent| parents.contains(parent))
                    });
                    channel.kind.is_thread() && !channel.joined && synced
                });
                for thread in threads {
                    self.put_channel(thread);
                }
                vec![Change::Channels {
                    guild_id: Some(guild_id),
                }]
            }
            GatewayEvent::Members {
                guild_id,
                members,
                users,
                presences,
            } => {
                for user in users {
                    self.users.insert(user.id.clone(), user);
                }
                let mut own_changed = false;
                for member in members {
                    own_changed |= self.put_member(&guild_id, member);
                }
                let mut changes = self.put_presences(presences);
                if own_changed {
                    // Our roles decide which channels are visible.
                    changes.push(Change::Channels {
                        guild_id: Some(guild_id.clone()),
                    });
                }
                changes.push(Change::Members { guild_id });
                changes
            }
            GatewayEvent::Presences(presences) => self.put_presences(presences),
            GatewayEvent::MemberList(update) => self.change_member_list(*update),
            // Whoever used the button waits for it.
            GatewayEvent::Interaction { .. } => Vec::new(),
            GatewayEvent::PinsChanged { channel_id } => {
                if self.pins.channel_id != channel_id {
                    return Vec::new();
                }
                self.pins.loaded = false;
                vec![Change::Pins { channel_id }]
            }
            GatewayEvent::Emojis { guild_id, emojis } => {
                if let Some(guild) = self.guilds.get_mut(&guild_id) {
                    guild.emojis = Some(emojis);
                }
                Vec::new()
            }
            GatewayEvent::RoleUpsert { guild_id, role } => self.change_roles(guild_id, |roles| {
                roles.retain(|other| other.id != role.id);
                roles.push(role);
            }),
            GatewayEvent::RoleDelete { guild_id, role_id } => {
                self.change_roles(guild_id, |roles| roles.retain(|role| role.id != role_id))
            }
            GatewayEvent::PlaceSettings(place) => {
                let guild_id = place.guild_id.clone();
                self.attention.set_place(*place);
                vec![Change::Channels { guild_id }]
            }
            GatewayEvent::NotificationFlags(flags) => {
                self.attention.set_flags(flags);
                let places = self.guild_order.iter().cloned().map(Some).chain([None]);
                places
                    .map(|guild_id| Change::Channels { guild_id })
                    .collect()
            }
            GatewayEvent::DoNotDisturb(silent) => {
                self.attention.do_not_disturb = silent;
                Vec::new()
            }
            GatewayEvent::Ignored { user_id, ignored } => {
                self.attention.set_ignored(user_id, ignored);
                Vec::new()
            }
        }
    }

    fn guild_deleted(&mut self, id: String, unavailable: bool) -> Vec<Change> {
        let Some(guild) = self.guilds.get_mut(&id) else {
            return Vec::new();
        };
        if unavailable {
            guild.unavailable = true;
        } else {
            self.guilds.remove(&id);
            self.guild_order.retain(|other| *other != id);
            self.members.remove(&id);
            for channel_id in self.guild_channels.remove(&id).unwrap_or_default() {
                self.remove_channel(&channel_id);
            }
            self.note(|| Note::ForgetGuild(id.clone()));
        }
        vec![Change::Guilds, Change::Channels { guild_id: Some(id) }]
    }

    fn change_roles(
        &mut self,
        guild_id: String,
        change: impl FnOnce(&mut Vec<Role>),
    ) -> Vec<Change> {
        let Some(guild) = self.guilds.get_mut(&guild_id) else {
            return Vec::new();
        };
        change(&mut guild.roles);
        vec![
            Change::Channels {
                guild_id: Some(guild_id.clone()),
            },
            Change::Members { guild_id },
        ]
    }

    fn message_created(&mut self, mut message: Message) -> Vec<Change> {
        self.learn(&mut message);
        self.note(|| Note::Keep(Box::new(message.clone())));
        let mut changes = Vec::new();
        let channel_id = message.channel_id.clone();
        if let Some(channel) = self.channels.get_mut(&channel_id) {
            let newest = channel.last_message_id.as_deref().map_or(0, snowflake);
            if snowflake(&message.id) > newest {
                channel.last_message_id = Some(message.id.clone());
            }
        }
        if let Some(typers) = self.typing.get_mut(&channel_id) {
            let before = typers.len();
            typers.retain(|(id, _)| *id != message.author.id);
            if typers.len() != before {
                changes.push(Change::Typing {
                    channel_id: channel_id.clone(),
                });
            }
        }
        if self.is_me(&message.author.id) {
            changes.extend(self.note_written(&message));
            if message.kind != POLL_RESULT {
                let mark = self.read_marks.entry(channel_id.clone()).or_default();
                mark.last_message_id = Some(message.id.clone());
                mark.mentions = 0;
            }
        } else if self.counts(&message) {
            let mark = self.read_marks.entry(channel_id.clone()).or_default();
            mark.mentions += 1;
        }
        // Conversations are listed as a whole, not message by message.
        if message.guild_id.is_some()
            && !self.attention.ignores(&message.author.id)
            && self.mentions_me(&message)
        {
            self.mentions.upsert(Entry::sent(message.clone()));
            self.mentions.trim(self.limits.messages_per_channel);
            changes.push(Change::Mentions);
        }
        let alert = self.alert(&message);
        let nonce = message.nonce.clone().unwrap_or_default();
        if self.outgoing_position(&nonce).is_some() {
            changes.extend(self.confirm_outgoing(&nonce, message));
        } else if self.histories.contains_key(&channel_id) {
            changes.extend(self.upsert(Entry::sent(message)));
        }
        changes.push(unread(&channel_id));
        changes.extend(alert);
        changes
    }

    fn upsert(&mut self, entry: Entry) -> Vec<Change> {
        let channel_id = entry.message.channel_id.clone();
        let id = entry.message.id.clone();
        // The channel on screen may grow further, so that messages do not vanish while the
        // user reads old ones.
        let on_screen = self.active.contains(&channel_id);
        let limit = self.limits.messages_per_channel * if on_screen { 4 } else { 1 };
        let history = self.open_history(&channel_id);
        if history.misses(&entry) {
            return Vec::new();
        }
        history.upsert(entry);
        history.trim(limit);
        let history = &self.histories[&channel_id];
        let Some(position) = history.position(&id) else {
            return Vec::new(); // older than everything kept
        };
        self.upserted(&channel_id, position)
    }

    fn upserted(&self, channel_id: &str, position: usize) -> Vec<Change> {
        let entries = &self.histories[channel_id].entries;
        let after_id = position
            .checked_sub(1)
            .map(|before| entries[before].message.id.clone());
        vec![Change::MessageUpserted {
            message: Box::new(self.message_view(&entries[position])),
            channel_id: channel_id.to_owned(),
            after_id,
        }]
    }

    /// Change a cached message in place.
    fn change_message(
        &mut self,
        channel_id: &str,
        message_id: &str,
        change: impl FnOnce(&mut Message),
    ) -> Vec<Change> {
        let Some(history) = self.histories.get_mut(channel_id) else {
            return Vec::new();
        };
        let Some(position) = history.position(message_id) else {
            return Vec::new();
        };
        change(&mut history.entries[position].message);
        self.upserted(channel_id, position)
    }

    fn remove_message(&mut self, channel_id: &str, message_id: &str) -> Vec<Change> {
        let removed = self
            .histories
            .get_mut(channel_id)
            .is_some_and(|history| history.remove(message_id));
        if !removed {
            return Vec::new();
        }
        vec![Change::MessageRemoved {
            channel_id: channel_id.to_owned(),
            message_id: message_id.to_owned(),
        }]
    }

    /// A message changed: the lists outside of its channel show it too.
    fn replace_listed(&mut self, message: &Message) -> Vec<Change> {
        let changed = self.pins.replace(message);
        let mut changes = self.pins_changed(changed);
        let mut found = self.found.messages.iter_mut();
        if let Some(known) = found.find(|known| known.id == message.id) {
            known.clone_from(message);
            changes.push(Change::Found);
        }
        changes
    }

    fn forget_listed(&mut self, message_id: &str) -> Vec<Change> {
        let changed = self.pins.remove(message_id);
        let mut changes = self.pins_changed(changed);
        let before = self.found.messages.len();
        self.found
            .messages
            .retain(|message| message.id != message_id);
        if self.found.messages.len() != before {
            self.found.total = self.found.total.saturating_sub(1);
            changes.push(Change::Found);
        }
        changes
    }

    /// Begin a search; what the last one found is forgotten. Returns its number.
    pub(super) fn begin_search(&mut self) -> u64 {
        self.found = Found {
            number: self.found.number + 1,
            ..Found::default()
        };
        self.found.number
    }

    /// The number of the search on screen, and where its next page begins.
    pub(super) fn next_found(&self) -> (u64, u32) {
        (self.found.number, self.found.offset)
    }

    /// Store a page of the search `number`.
    pub fn set_found(&mut self, number: u64, page: SearchPage) -> Vec<Change> {
        if self.found.number != number {
            return Vec::new(); // something else is searched by now
        }
        let changes = self.set_threads(page.threads);
        if std::mem::take(&mut self.found.from_copy) {
            self.found.messages.clear();
        }
        for mut message in page.messages {
            self.learn(&mut message);
            self.note(|| Note::Keep(Box::new(message.clone())));
            // Pages shift when messages arrive between them.
            let known = &mut self.found.messages;
            if known.iter().all(|other| other.id != message.id) {
                known.push(message);
            }
        }
        self.found.total = page.total;
        // Pages may be shorter than asked for, so their length says nothing.
        self.found.offset += RESULTS_PAGE;
        changes.into_iter().chain([Change::Found]).collect()
    }

    /// Show what the copy on this computer has, until Discord answers.
    pub(super) fn set_copied(&mut self, number: u64, mut messages: Vec<Message>) -> Vec<Change> {
        // The user may have lost access since.
        messages.retain(|message| self.can_view(&message.channel_id));
        if self.found.number != number || messages.is_empty() {
            return Vec::new();
        }
        self.found.total = u32::try_from(messages.len()).unwrap_or(u32::MAX);
        self.found.messages = messages;
        self.found.from_copy = true;
        vec![Change::Found]
    }

    /// Whether to collect notes for the copy of messages.
    pub(super) fn take_notes(&mut self, enabled: bool) {
        self.notes = enabled.then(|| vec![Note::OnlyGuilds(self.guild_order.clone())]);
    }

    pub(super) fn drain_notes(&mut self) -> Vec<Note> {
        self.notes.as_mut().map(std::mem::take).unwrap_or_default()
    }

    fn note(&mut self, note: impl FnOnce() -> Note) {
        if let Some(notes) = &mut self.notes {
            notes.push(note());
        }
    }

    pub fn found(&self) -> FoundView {
        let messages = self.found.messages.iter();
        FoundView {
            messages: messages
                .map(|message| self.message_view(&Entry::sent(message.clone())))
                .collect(),
            total: self.found.total,
            from_copy: self.found.from_copy,
            has_more: self.found.has_more(),
        }
    }

    fn pins_changed(&self, changed: bool) -> Vec<Change> {
        let channel_id = self.pins.channel_id.clone();
        changed
            .then_some(Change::Pins { channel_id })
            .into_iter()
            .collect()
    }

    /// The pinned messages of a channel, as far as they were fetched.
    pub fn pins(&self, channel_id: &str) -> PinsView {
        if self.pins.channel_id != channel_id {
            return PinsView::default();
        }
        let items = self.pins.items.iter();
        PinsView {
            items: items
                .map(|(pinned_at, message)| PinnedMessage {
                    pinned_at: *pinned_at,
                    message: self.message_view(&Entry::sent(message.clone())),
                })
                .collect(),
            has_more: self.pins.has_more,
            loaded: self.pins.loaded,
        }
    }

    /// When the last pin that is known was pinned.
    pub(super) fn oldest_pin(&self, channel_id: &str) -> Option<Timestamp> {
        let is_known = self.pins.channel_id == channel_id && self.pins.loaded;
        let last = self.pins.items.last().filter(|_| is_known)?;
        Some(last.0)
    }

    /// Store a fetched page of pins, the first one or with `older` the next.
    pub fn set_pins(
        &mut self,
        channel_id: &str,
        mut page: Vec<(Timestamp, Message)>,
        older: bool,
        has_more: bool,
    ) -> Vec<Change> {
        for (_, message) in &mut page {
            self.learn(message);
            self.note(|| Note::Keep(Box::new(message.clone())));
        }
        let mut items = if older && self.pins.channel_id == channel_id {
            std::mem::take(&mut self.pins.items)
        } else {
            Vec::new()
        };
        items.extend(page);
        self.pins = Pins {
            channel_id: channel_id.to_owned(),
            items,
            has_more,
            loaded: true,
        };
        self.pins_changed(true)
    }

    /// The user pinned a message, or took it off.
    pub(super) fn set_pinned(
        &mut self,
        channel_id: &str,
        message_id: &str,
        pinned: bool,
    ) -> Vec<Change> {
        let mut changes =
            self.change_message(channel_id, message_id, |message| message.pinned = pinned);
        if !pinned {
            changes.extend(self.forget_listed(message_id));
        }
        changes
    }

    fn forget_mention(&mut self, message_id: &str) -> Option<Change> {
        self.mentions.remove(message_id).then_some(Change::Mentions)
    }

    /// A delete the user asked for, confirmed by Discord.
    pub fn deleted(&mut self, channel_id: &str, message_id: &str) -> Vec<Change> {
        self.remove_message(channel_id, message_id)
    }
}

fn unread(channel_id: &str) -> Change {
    Change::Unread {
        channel_ids: vec![channel_id.to_owned()],
    }
}

/// Active threads and archived ones the user joined.
fn is_listed_thread(channel: &Channel) -> bool {
    let archived = channel
        .thread_metadata
        .as_ref()
        .is_some_and(|metadata| metadata.archived);
    !archived || channel.joined
}

fn display_name(user: &User, member: Option<&Member>) -> String {
    member
        .and_then(|member| member.nick.as_ref())
        .or(user.global_name.as_ref())
        .filter(|name| !name.is_empty())
        .unwrap_or(&user.username)
        .clone()
}
