#![allow(clippy::unwrap_used, reason = "a failed unwrap is a failed test")]

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::permissions::{
    ADMINISTRATOR, ALL, MANAGE_MESSAGES, MANAGE_THREADS, MENTION_EVERYONE, SEND_MESSAGES,
    USE_EXTERNAL_EMOJIS, VIEW_CHANNEL, in_channel,
};
use super::store::{ChatStore, Limits};
use super::view::{NameKind, NameRef, Refusal, SendState};
use super::{Change, ChatMessage, HistoryPage};
use crate::gateway::{GatewayEvent, Preferences, ReadState, Ready};
use crate::model::{
    Channel, Guild, Member, Message, PlaceSettings, Presence, PresenceOf, Role, Status,
    ThreadMember, Timestamp, User,
};
use crate::rest::SearchPage;

const ME: &str = "1";
const GUILD: &str = "100";
const MODS: &str = "7";
const VIP: &str = "8";

// ----- builders --------------------------------------------------------------------------------

fn user(id: &str) -> User {
    let name = if id == ME { "me" } else { "friend" };
    User::from_value(&json!({"id": id, "username": name})).unwrap()
}

fn member(id: &str, roles: &[&str]) -> Member {
    Member::from_value(&json!({"user": {"id": id}, "roles": roles})).unwrap()
}

fn role(id: &str, color: u32, position: i64, permissions: u64) -> Role {
    Role::from_value(&json!({
        "id": id, "name": format!("r{id}"), "color": color, "position": position,
        "permissions": permissions.to_string(),
    }))
    .unwrap()
}

fn channel(id: &str, kind: u8, more: Value) -> Channel {
    let mut value = json!({"id": id, "type": kind, "name": format!("c{id}")});
    let fields = value.as_object_mut().unwrap();
    fields.extend(more.as_object().unwrap().clone());
    Channel::from_value(&value, Some(GUILD), &[]).unwrap()
}

fn text(id: &str, overwrites: Value) -> Channel {
    channel(id, 0, json!({"permission_overwrites": overwrites}))
}

fn thread(id: &str, kind: u8) -> Channel {
    channel(id, kind, json!({"parent_id": "10"}))
}

fn archived(id: &str, last_message_id: &str) -> Channel {
    channel(
        id,
        11,
        json!({
            "parent_id": "10", "last_message_id": last_message_id,
            "thread_metadata": {"archived": true},
        }),
    )
}

fn joined(mut thread: Channel) -> Channel {
    thread.joined = true;
    thread
}

fn overwrite(id: &str, kind: u8, allow: u64, deny: u64) -> Value {
    json!({"id": id, "type": kind, "allow": allow.to_string(), "deny": deny.to_string()})
}

fn hidden() -> Value {
    overwrite(GUILD, 0, 0, VIEW_CHANNEL)
}

fn guild(channels: Vec<Channel>, everyone: u64) -> Guild {
    let mut guild =
        Guild::from_value(&json!({"id": GUILD, "name": "Guild", "owner_id": "9"})).unwrap();
    guild.roles = vec![
        role(GUILD, 0, 0, everyone),
        role(MODS, 0x00_ff00, 5, 0),
        role(VIP, 0xff_0000, 2, 0),
    ];
    guild.me = Some(member(ME, &[MODS]));
    guild.channels = Some(channels);
    guild
}

fn ready_with(guild: Guild) -> Ready {
    Ready {
        user: user(ME),
        guilds: vec![guild],
        private_channels: Vec::new(),
        read_states: Vec::new(),
        users: Vec::new(),
        session_id: None,
        presences: Vec::new(),
        preferences: Preferences::default(),
    }
}

fn store_with(channels: Vec<Channel>, threads: Vec<Channel>) -> ChatStore {
    let mut chat = ChatStore::default();
    let mut guild = guild(channels, VIEW_CHANNEL | SEND_MESSAGES);
    guild.threads = Some(threads);
    chat.load_ready(ready_with(guild));
    chat
}

fn ready() -> Ready {
    let last = |id: &str| json!({"last_message_id": id});
    let mut ready = ready_with(guild(
        vec![channel("10", 0, last("5")), channel("11", 0, last("3"))],
        VIEW_CHANNEL | SEND_MESSAGES,
    ));
    let dm = json!({"id": "20", "type": 1, "last_message_id": "7",
        "recipients": [{"id": "2", "username": "friend"}]});
    ready.private_channels = vec![Channel::from_value(&dm, None, &[]).unwrap()];
    ready.users = vec![user("2")];
    ready.read_states = [("10", "5"), ("11", "1"), ("20", "7")]
        .map(|(channel_id, message_id)| ReadState {
            channel_id: channel_id.into(),
            last_message_id: Some(message_id.into()),
            mention_count: 0,
        })
        .into();
    ready
}

fn store_limited(limits: Limits) -> ChatStore {
    let mut chat = ChatStore::new(limits);
    chat.load_ready(ready());
    chat
}

fn store() -> ChatStore {
    store_limited(Limits::default())
}

fn message_with(id: &str, more: Value) -> Message {
    let mut value = json!({
        "id": id, "channel_id": "10", "author": {"id": "2", "username": "friend"},
        "content": "hi", "timestamp": "2026-01-01T00:00:00+00:00",
    });
    let fields = value.as_object_mut().unwrap();
    fields.extend(more.as_object().unwrap().clone());
    Message::from_value(&value).unwrap()
}

fn message(id: &str) -> Message {
    message_with(id, json!({}))
}

fn page(ids: &[&str]) -> Vec<Message> {
    ids.iter().map(|id| message(id)).collect()
}

fn own(id: &str, nonce: &str) -> Message {
    message_with(
        id,
        json!({"author": {"id": ME, "username": "me"}, "nonce": nonce}),
    )
}

fn create(chat: &mut ChatStore, message: Message) -> Vec<Change> {
    apply(chat, GatewayEvent::MessageCreate(Box::new(message)))
}

fn apply(chat: &mut ChatStore, event: GatewayEvent) -> Vec<Change> {
    chat.apply(event, Instant::now())
}

fn members(members: Vec<Member>) -> GatewayEvent {
    GatewayEvent::Members {
        guild_id: GUILD.into(),
        members,
        users: Vec::new(),
        presences: Vec::new(),
    }
}

fn typing(user_id: &str) -> GatewayEvent {
    GatewayEvent::TypingStart {
        channel_id: "10".into(),
        guild_id: Some(GUILD.into()),
        user_id: user_id.into(),
        timestamp: 0,
    }
}

fn membership(id: &str, joined: bool) -> GatewayEvent {
    GatewayEvent::ThreadMembership {
        thread_id: id.into(),
        guild_id: Some(GUILD.into()),
        joined,
        member: None,
    }
}

fn ids(chat: &ChatStore, channel_id: &str) -> Vec<String> {
    let history = chat.history(channel_id);
    history.messages.into_iter().map(|m| m.message.id).collect()
}

fn listed(chat: &ChatStore) -> Vec<String> {
    let items = chat.guild_channels(GUILD);
    items.into_iter().map(|item| item.channel.id).collect()
}

fn channels_changed() -> Change {
    Change::Channels {
        guild_id: Some(GUILD.into()),
    }
}

fn typing_changed() -> Change {
    Change::Typing {
        channel_id: "10".into(),
    }
}

fn upserted(changes: &[Change]) -> (&ChatMessage, Option<&str>) {
    changes
        .iter()
        .find_map(|change| match change {
            Change::MessageUpserted {
                message, after_id, ..
            } => Some((&**message, after_id.as_deref())),
            _ => None,
        })
        .unwrap()
}

// ----- unread state ----------------------------------------------------------------------------

#[test]
fn ready_computes_unread_from_read_states() {
    let chat = store();
    assert!(!chat.is_unread("10"));
    assert!(chat.is_unread("11"));
    assert_eq!(chat.guild_badge(GUILD), (true, 0));
    assert_eq!(chat.private_badge(), (false, 0));
}

#[test]
fn incoming_messages_mark_unread_and_count_mentions() {
    let mut chat = store();
    create(&mut chat, message("6"));
    assert!(chat.is_unread("10"));
    assert_eq!(chat.mention_count("10"), 0);

    let me = json!({"mentions": [{"id": ME, "username": "me"}]});
    create(&mut chat, message_with("8", me));
    create(
        &mut chat,
        message_with("9", json!({"mention_everyone": true})),
    );
    assert_eq!(chat.mention_count("10"), 2);
}

#[test]
fn a_mention_of_an_own_role_counts() {
    let mut chat = store();
    create(
        &mut chat,
        message_with("8", json!({"mention_roles": [VIP]})),
    );
    assert_eq!(chat.mention_count("10"), 0);
    chat.begin_history("10", &HistoryPage::Newest);
    let changes = create(
        &mut chat,
        message_with("9", json!({"mention_roles": [VIP, MODS]})),
    );
    assert_eq!(chat.mention_count("10"), 1);
    assert!(upserted(&changes).0.mentions_me);
}

#[test]
fn every_direct_message_counts_as_a_mention() {
    let mut chat = store();
    create(&mut chat, message_with("8", json!({"channel_id": "20"})));
    assert_eq!(chat.private_badge(), (true, 1));
}

#[test]
fn unread_channels_leave_out_what_does_not_concern_the_user() {
    let news = |id: &str, more: Value| {
        let mut channel = channel(id, 0, json!({"last_message_id": "5"}));
        channel.permission_overwrites = text(id, more).permission_overwrites;
        channel
    };
    let mut followed = joined(thread("13", 11));
    followed.last_message_id = Some("6".into());
    let mut other = thread("14", 11);
    other.last_message_id = Some("6".into());
    let mut chat = ChatStore::default();
    let mut guild = guild(
        vec![news("10", json!([])), news("11", json!([hidden()]))],
        VIEW_CHANNEL,
    );
    guild.threads = Some(vec![followed, other]);
    let mut ready = ready_with(guild);
    ready.private_channels = self::ready().private_channels;
    chat.load_ready(ready);
    let mut ids: Vec<_> = chat
        .unread_channels()
        .into_iter()
        .map(|item| item.channel.id)
        .collect();
    assert!(chat.channel("14").unwrap().quiet && !chat.channel("13").unwrap().quiet);
    assert_eq!(ids.remove(0), "20");
    ids.sort();
    assert_eq!(ids, ["10", "13"]);
}

/// The settings of a server, or of the direct messages (`null`).
fn settings(guild_id: Value, more: Value) -> GatewayEvent {
    let mut value = json!({"guild_id": guild_id, "message_notifications": 3});
    let fields = value.as_object_mut().unwrap();
    fields.extend(more.as_object().unwrap().clone());
    GatewayEvent::PlaceSettings(Box::new(PlaceSettings::from_value(&value).unwrap()))
}

fn mute_of(channel_id: &str) -> Value {
    json!({"channel_overrides": [{"channel_id": channel_id, "muted": true}]})
}

fn news(chat: &ChatStore) -> Vec<String> {
    let items = chat.unread_channels();
    let mut ids: Vec<_> = items.into_iter().map(|item| item.channel.id).collect();
    ids.sort();
    ids
}

fn to_me(id: &str, channel_id: &str) -> Message {
    let mentions = json!([{"id": ME, "username": "me"}]);
    message_with(id, json!({"channel_id": channel_id, "mentions": mentions}))
}

#[test]
fn a_muted_channel_is_news_only_when_it_mentions_the_user() {
    let mut chat = store();
    assert_eq!(news(&chat), ["11"]);
    let changes = apply(&mut chat, settings(json!(GUILD), mute_of("11")));
    assert_eq!(changes, [channels_changed()]);
    assert!(news(&chat).is_empty());
    assert_eq!(chat.guild_badge(GUILD), (false, 0));
    let item = chat.channel("11").unwrap();
    // It can still be marked as read.
    assert!(item.unread && item.quiet && item.muted && item.muted_here);
    create(&mut chat, message_with("8", json!({"channel_id": "11"})));
    assert!(news(&chat).is_empty());
    create(&mut chat, to_me("9", "11"));
    assert_eq!(news(&chat), ["11"]);
    assert_eq!(chat.guild_badge(GUILD), (false, 1));
}

#[test]
fn mutes_reach_down_from_server_and_category_to_threads() {
    let last = json!({"last_message_id": "5", "parent_id": "9"});
    let mut post = joined(thread("12", 11));
    post.last_message_id = Some("6".into());
    let mut chat = store_with(
        vec![channel("9", 4, json!({})), channel("10", 0, last)],
        vec![post],
    );
    assert_eq!(news(&chat), ["10", "12"]);
    for muted in [json!({"muted": true}), mute_of("9"), mute_of("10")] {
        apply(&mut chat, settings(json!(GUILD), muted));
        assert!(news(&chat).is_empty());
        assert!(chat.channel("12").unwrap().muted);
        assert!(!chat.channel("12").unwrap().muted_here);
    }
    apply(&mut chat, settings(json!(GUILD), json!({"muted": true})));
    assert!(chat.guilds()[0].muted);
    // What was chosen for direct messages is about nothing else.
    apply(&mut chat, settings(json!(GUILD), json!({})));
    apply(&mut chat, settings(Value::Null, json!({"muted": true})));
    assert_eq!(news(&chat), ["10", "12"]);
}

#[test]
fn a_thread_has_a_mute_of_its_own() {
    let mut post = joined(thread("12", 11));
    post.last_message_id = Some("6".into());
    let mut chat = store_with(vec![text("10", json!([]))], vec![post.clone()]);
    let muted = json!({"muted": true, "flags": 1});
    let member = Some(ThreadMember::from_value(&muted).unwrap());
    let change = GatewayEvent::ThreadMembership {
        thread_id: "12".into(),
        guild_id: Some(GUILD.into()),
        joined: true,
        member,
    };
    assert_eq!(apply(&mut chat, change), [channels_changed()]);
    assert!(chat.channel("12").unwrap().muted_here);
    // Updates leave the membership out.
    apply(&mut chat, GatewayEvent::ThreadUpsert(Box::new(post)));
    assert!(news(&chat).is_empty());
}

#[test]
fn a_mute_ends_when_its_time_is_over() {
    let mut chat = store();
    let config = json!({"end_time": "2026-01-01T01:00:00+00:00", "selected_time_window": 3600});
    let until = json!({"channel_overrides": [
        {"channel_id": "11", "muted": true, "mute_config": config}]});
    apply(&mut chat, settings(json!(GUILD), until));
    let end: Timestamp = "2026-01-01T01:00:00Z".parse().unwrap();
    assert_eq!(chat.channel("11").unwrap().muted_until, Some(end));
    let before = Timestamp::from_second(end.as_second() - 1).unwrap();
    assert!(chat.expire_mutes(before).is_empty());
    assert!(news(&chat).is_empty());
    assert_eq!(chat.expire_mutes(end), [channels_changed()]);
    assert_eq!(news(&chat), ["11"]);
    assert!(chat.expire_mutes(end).is_empty());
}

#[test]
fn a_muted_conversation_counts_only_mentions() {
    let mut chat = store();
    apply(&mut chat, settings(Value::Null, mute_of("20")));
    create(&mut chat, message_with("8", json!({"channel_id": "20"})));
    assert_eq!(chat.private_badge(), (false, 0));
    create(&mut chat, to_me("9", "20"));
    assert_eq!(chat.private_badge(), (false, 1));
}

#[test]
fn suppressed_mentions_neither_count_nor_stand_out() {
    let mut chat = store();
    chat.begin_history("10", &HistoryPage::Newest);
    apply(
        &mut chat,
        settings(json!(GUILD), json!({"suppress_everyone": true})),
    );
    let changes = create(
        &mut chat,
        message_with("6", json!({"mention_everyone": true})),
    );
    assert!(!upserted(&changes).0.mentions_me);
    create(
        &mut chat,
        message_with("7", json!({"mention_roles": [MODS]})),
    );
    assert_eq!(chat.mention_count("10"), 1);
    apply(
        &mut chat,
        settings(json!(GUILD), json!({"suppress_roles": true})),
    );
    create(
        &mut chat,
        message_with("8", json!({"mention_roles": [MODS]})),
    );
    create(&mut chat, to_me("9", "10"));
    assert_eq!(chat.mention_count("10"), 2);
}

#[test]
fn people_the_user_ignores_do_not_count() {
    let mut chat = store();
    let ignore = |ignored| GatewayEvent::Ignored {
        user_id: "2".into(),
        ignored,
    };
    apply(&mut chat, ignore(true));
    create(&mut chat, to_me("8", "20"));
    assert_eq!(chat.private_badge().1, 0);
    apply(&mut chat, ignore(false));
    create(&mut chat, to_me("9", "20"));
    assert_eq!(chat.private_badge().1, 1);
}

#[test]
fn being_unread_can_be_chosen_apart_from_notifications() {
    let mut chat = store();
    let only_mentions = json!({"flags": 1 << 12, "channel_overrides": [
        {"channel_id": "10", "flags": 1 << 10}]});
    apply(&mut chat, settings(json!(GUILD), only_mentions));
    create(&mut chat, message("8"));
    // Accounts that never made this choice see everything.
    assert_eq!(news(&chat), ["10", "11"]);
    apply(&mut chat, GatewayEvent::NotificationFlags(1 << 4));
    assert_eq!(news(&chat), ["10"]);
    assert!(!chat.channel("11").unwrap().muted);
}

#[test]
fn every_message_counts_if_the_account_wants_that() {
    let mut chat = store();
    apply(&mut chat, GatewayEvent::NotificationFlags(1 << 5));
    create(&mut chat, message("8"));
    assert_eq!(chat.mention_count("10"), 1);
    apply(
        &mut chat,
        settings(json!(GUILD), json!({"message_notifications": 1})),
    );
    create(&mut chat, message("9"));
    assert_eq!(chat.mention_count("10"), 1);
}

#[test]
fn mentions_are_listed_across_channels() {
    let mut chat = store();
    let ids = |chat: &ChatStore| -> Vec<String> {
        let mentions = chat.mentions().messages.into_iter();
        mentions.map(|mention| mention.message.id).collect()
    };
    // One arrives before the page does.
    assert!(create(&mut chat, to_me("9", "11")).contains(&Change::Mentions));
    assert!(!chat.mentions().loaded);
    chat.set_mentions(vec![to_me("4", "10"), to_me("6", "11")], false, true);
    assert_eq!(ids(&chat), ["4", "6", "9"]);
    chat.set_mentions(vec![to_me("2", "10")], true, false);
    let mentions = chat.mentions();
    assert!(mentions.loaded && !mentions.has_more_before);
    assert!(mentions.messages.iter().all(|mention| mention.mentions_me));
    assert_eq!(
        mentions.messages[0].message.guild_id.as_deref(),
        Some(GUILD)
    );
    // A conversation is listed as a whole.
    create(&mut chat, to_me("10", "20"));
    assert_eq!(ids(&chat), ["2", "4", "6", "9"]);

    let mut edited = to_me("4", "10");
    edited.content = "changed".into();
    let update = GatewayEvent::MessageUpdate(Box::new(edited));
    assert_eq!(apply(&mut chat, update), [Change::Mentions]);
    assert_eq!(chat.mentions().messages[1].message.content, "changed");
    let delete = GatewayEvent::MessageDelete {
        id: "4".into(),
        channel_id: "10".into(),
        guild_id: None,
    };
    assert_eq!(apply(&mut chat, delete), [Change::Mentions]);
    let forget = GatewayEvent::MentionForgotten {
        message_id: "6".into(),
    };
    apply(&mut chat, forget);
    assert_eq!(ids(&chat), ["2", "9"]);
}

#[test]
fn a_message_and_what_follows_can_be_unread_again() {
    let mut chat = store();
    chat.set_history("10", &HistoryPage::Newest, page(&["3", "4", "5"]), false);
    create(&mut chat, to_me("6", "10"));
    create(&mut chat, own("7", "n"));
    assert!(!chat.is_unread("10"));
    let (changes, read, mentions) = chat.mark_unread("10", "5");
    assert_eq!((read.as_str(), mentions), ("4", 1));
    assert_eq!(changes.len(), 1);
    assert!(chat.is_unread("10"));
    // Discord repeats it without the count.
    let ack = GatewayEvent::MessageAck {
        channel_id: "10".into(),
        message_id: "4".into(),
        mention_count: None,
    };
    apply(&mut chat, ack);
    assert_eq!(chat.mention_count("10"), 1);
}

#[test]
fn many_channels_can_be_read_at_once() {
    let mut chat = store();
    create(&mut chat, to_me("8", "20"));
    let all = ["10", "11", "20", "404"].map(str::to_owned);
    let (changes, read) = chat.mark_all_read(&all);
    let newest = [("11", "3"), ("20", "8")].map(|(id, last)| (id.to_owned(), last.to_owned()));
    assert_eq!(read, newest);
    let channel_ids = vec!["11".to_owned(), "20".to_owned()];
    assert_eq!(changes, [Change::Unread { channel_ids }]);
    assert!(news(&chat).is_empty());
    assert!(chat.mark_all_read(&all).0.is_empty());
}

fn alerted(changes: &[Change]) -> bool {
    let is_alert = |change: &Change| matches!(change, Change::Alert { .. });
    changes.iter().any(is_alert)
}

#[test]
fn only_messages_to_the_user_raise_an_alert() {
    let direct = |id: &str, more: Value| {
        let mut fields = json!({"channel_id": "20"});
        fields
            .as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        message_with(id, fields)
    };
    let mut chat = store();
    assert!(!alerted(&create(&mut chat, message("30"))));
    assert!(alerted(&create(&mut chat, to_me("31", "10"))));
    assert!(alerted(&create(&mut chat, direct("32", json!({})))));
    // Sent with @silent, or somebody left the group.
    assert!(!alerted(&create(
        &mut chat,
        direct("33", json!({"flags": 1 << 12}))
    )));
    assert!(!alerted(&create(
        &mut chat,
        direct("34", json!({"type": 2}))
    )));
    let mut mine = own("35", "n");
    mine.channel_id = "20".into();
    assert!(!alerted(&create(&mut chat, mine)));

    // A mention in a muted place counts, but nobody hears it. The same goes for "nothing".
    for quiet in [
        json!({"muted": true}),
        mute_of("10"),
        json!({"message_notifications": 2}),
        json!({"channel_overrides": [{"channel_id": "10", "message_notifications": 2}]}),
    ] {
        apply(&mut chat, settings(json!(GUILD), quiet));
        assert!(!alerted(&create(&mut chat, to_me("40", "10"))));
    }
    assert_eq!(chat.mention_count("10"), 5);
    let loud = json!({"message_notifications": 2, "channel_overrides": [
        {"channel_id": "10", "message_notifications": 1}]});
    apply(&mut chat, settings(json!(GUILD), loud));
    assert!(alerted(&create(&mut chat, to_me("41", "10"))));

    apply(&mut chat, GatewayEvent::DoNotDisturb(true));
    assert!(!alerted(&create(&mut chat, to_me("42", "20"))));
    apply(&mut chat, GatewayEvent::DoNotDisturb(false));
    let ignored = GatewayEvent::Ignored {
        user_id: "2".into(),
        ignored: true,
    };
    apply(&mut chat, ignored);
    assert!(!alerted(&create(&mut chat, to_me("43", "20"))));
}

#[test]
fn an_own_reaction_counts_once() {
    let mut chat = store();
    chat.set_history("10", &HistoryPage::Newest, page(&["5"]), false);
    let own = |added| GatewayEvent::Reaction {
        channel_id: "10".into(),
        message_id: "5".into(),
        user_id: ME.into(),
        emoji: serde_json::from_value(json!({"name": "👍"})).unwrap(),
        added,
    };
    let counted = |chat: &ChatStore| {
        let message = chat.history("10").messages.remove(0).message;
        let reactions = message.reactions.unwrap_or_default().into_iter();
        reactions
            .map(|other| (other.count, other.me))
            .collect::<Vec<_>>()
    };
    // Shown at once, and reported by Discord afterwards.
    apply(&mut chat, own(true));
    apply(&mut chat, own(true));
    assert_eq!(counted(&chat), [(1, true)]);
    apply(&mut chat, own(false));
    apply(&mut chat, own(false));
    assert!(counted(&chat).is_empty());
}

#[test]
fn emoji_are_offered_as_far_as_they_can_be_used() {
    let emojis = |ids: &[&str]| {
        ids.iter()
            .map(|id| {
                serde_json::from_value(json!({
                    "id": id, "name": format!("e{id}"),
                    "animated": id.ends_with('9'),
                    "available": !id.ends_with('8'),
                    "roles": if id.ends_with('7') { vec![VIP] } else { vec![] },
                }))
                .unwrap()
            })
            .collect::<Vec<_>>()
    };
    let start = |premium: u8| {
        let mut ready = ready();
        ready.user.premium_type = premium;
        ready.guilds[0].emojis = Some(emojis(&["11", "17", "18", "19"]));
        let mut other = Guild::from_value(&json!({"id": "200", "name": "Other"})).unwrap();
        other.emojis = Some(emojis(&["21"]));
        ready.guilds.push(other);
        let mut chat = ChatStore::default();
        chat.load_ready(ready);
        chat
    };
    let names = |chat: &ChatStore, channel_id: &str| -> Vec<String> {
        let groups = chat.emojis(channel_id).into_iter();
        groups
            .flat_map(|group| group.emojis)
            .map(|emoji| emoji.name)
            .collect()
    };
    let mut plain = start(0);
    assert_eq!(names(&plain, "10"), ["e11"]);
    assert!(names(&plain, "20").is_empty());
    let update = GatewayEvent::Emojis {
        guild_id: GUILD.into(),
        emojis: emojis(&["12"]),
    };
    apply(&mut plain, update);
    assert_eq!(names(&plain, "10"), ["e12"]);

    // With Nitro also those of other servers, unless the server forbids it.
    let mut nitro = start(2);
    assert_eq!(names(&nitro, "20"), ["e11", "e19", "e21"]);
    assert_eq!(names(&nitro, "10"), ["e11", "e19"]);
    let everyone = role(GUILD, 0, 0, VIEW_CHANNEL | USE_EXTERNAL_EMOJIS);
    let allow = GatewayEvent::RoleUpsert {
        guild_id: GUILD.into(),
        role: everyone,
    };
    apply(&mut nitro, allow);
    assert_eq!(names(&nitro, "10"), ["e11", "e19", "e21"]);
    assert!(!nitro.channel("10").unwrap().reactable);
    assert!(nitro.channel("20").unwrap().reactable);
}

#[test]
fn an_own_message_clears_unread() {
    let mut chat = store();
    create(
        &mut chat,
        message_with("8", json!({"mention_everyone": true})),
    );
    create(&mut chat, own("9", "n"));
    assert!(!chat.is_unread("10"));
    assert_eq!(chat.mention_count("10"), 0);
}

#[test]
fn ack_and_mark_read_clear_badges() {
    let mut chat = store();
    create(
        &mut chat,
        message_with("8", json!({"mention_everyone": true})),
    );
    let ack = GatewayEvent::MessageAck {
        channel_id: "10".into(),
        message_id: "8".into(),
        mention_count: Some(0),
    };
    apply(&mut chat, ack);
    assert!(!chat.is_unread("10"));
    assert_eq!(chat.mention_count("10"), 0);

    create(&mut chat, message("9"));
    assert!(!chat.mark_read("10", "9").is_empty());
    assert!(!chat.is_unread("10"));
    // Nothing new to tell Discord.
    assert!(chat.mark_read("10", "9").is_empty());
    assert!(chat.mark_read("10", "8").is_empty());
}

#[test]
fn unread_in_a_hidden_channel_does_not_badge_the_server() {
    let secret = channel(
        "10",
        0,
        json!({"permission_overwrites": [hidden()], "last_message_id": "5"}),
    );
    let chat = store_with(vec![secret], vec![]);
    assert!(chat.is_unread("10"));
    assert_eq!(chat.guild_badge(GUILD), (false, 0));
}

// ----- histories -------------------------------------------------------------------------------

#[test]
fn an_outgoing_message_resolves_once_whoever_answers_first() {
    for gateway_first in [false, true] {
        let mut chat = store();
        chat.set_history("10", &HistoryPage::Newest, page(&["5"]), false);
        chat.add_outgoing(own("n1", "n1"));
        assert_eq!(chat.history("10").messages[1].state, SendState::Pending);

        let sent = own("12", "n1");
        if gateway_first {
            create(&mut chat, sent.clone());
            chat.confirm_outgoing("n1", sent);
        } else {
            chat.confirm_outgoing("n1", sent.clone());
            create(&mut chat, sent);
        }
        assert_eq!(ids(&chat, "10"), ["5", "12"]);
        assert_eq!(chat.history("10").messages[1].state, SendState::Sent);
        // A late failure of the request changes nothing.
        assert!(chat.fail_outgoing("n1").is_empty());
    }
}

#[test]
fn a_failed_message_is_flagged_and_can_be_discarded() {
    let mut chat = store();
    chat.set_history("10", &HistoryPage::Newest, vec![], false);
    chat.add_outgoing(own("n1", "n1"));
    chat.fail_outgoing("n1");
    assert_eq!(chat.history("10").messages[0].state, SendState::Failed);
    chat.discard_outgoing("n1");
    assert!(chat.history("10").messages.is_empty());
}

#[test]
fn unsent_messages_survive_a_new_session_but_not_another_account() {
    let mut chat = store();
    chat.set_history("10", &HistoryPage::Newest, page(&["5"]), false);
    chat.add_outgoing(own("n1", "n1"));
    chat.add_outgoing(own("n2", "n2"));
    chat.fail_outgoing("n1");

    assert_eq!(chat.load_ready(ready()), [Change::Reset]);
    assert!(!chat.history("10").loaded);
    chat.set_history("10", &HistoryPage::Newest, page(&["5", "6"]), false);
    assert_eq!(ids(&chat, "10"), ["5", "6", "n1", "n2"]);
    let history = chat.history("10");
    assert_eq!(history.messages[2].state, SendState::Failed);
    assert_eq!(history.messages[3].state, SendState::Pending);

    // Still confirmed by its nonce.
    create(&mut chat, own("12", "n2"));
    assert_eq!(ids(&chat, "10"), ["5", "6", "12", "n1"]);

    let mut other = ready();
    other.user = user("2");
    chat.load_ready(other);
    assert!(chat.history("10").messages.is_empty());
}

#[test]
fn messages_arriving_while_a_history_loads_are_kept() {
    let mut chat = store();
    chat.begin_history("10", &HistoryPage::Newest);
    create(&mut chat, message("9"));
    // The page was made before 9 was posted.
    chat.set_history("10", &HistoryPage::Newest, page(&["4", "5"]), true);
    assert_eq!(ids(&chat, "10"), ["4", "5", "9"]);

    // A new session starts while a page is on its way.
    chat.begin_history("10", &HistoryPage::Newest);
    chat.load_ready(ready());
    create(&mut chat, message("11"));
    chat.set_history("10", &HistoryPage::Newest, page(&["9"]), true);
    assert_eq!(ids(&chat, "10"), ["9", "11"]);
}

#[test]
fn a_reloaded_history_has_no_gap() {
    let mut chat = store();
    chat.set_history("10", &HistoryPage::Newest, page(&["1", "2"]), false);
    // Messages 3 to 6 were missed, so 1 and 2 cannot stay next to 7.
    chat.set_history("10", &HistoryPage::Newest, page(&["7", "8"]), true);
    assert_eq!(ids(&chat, "10"), ["7", "8"]);
    assert!(chat.history("10").has_more_before);
}

#[test]
fn a_late_message_goes_where_it_belongs() {
    let mut chat = store();
    chat.set_history("10", &HistoryPage::Newest, page(&["5"]), false);
    chat.add_outgoing(own("n1", "n1"));
    let changes = create(&mut chat, message("9"));
    assert_eq!(upserted(&changes).1, Some("5"));
    let changes = chat.confirm_outgoing("n1", own("8", "n1"));
    assert_eq!(upserted(&changes).1, Some("5"));
    assert_eq!(ids(&chat, "10"), ["5", "8", "9"]);
}

#[test]
fn updates_and_deletes_touch_only_known_messages() {
    let mut chat = store();
    chat.set_history("10", &HistoryPage::Newest, page(&["5", "6"]), false);

    let edited = message_with("6", json!({"content": "edited"}));
    let changes = apply(&mut chat, GatewayEvent::MessageUpdate(Box::new(edited)));
    let (message_view, after) = upserted(&changes);
    assert_eq!(
        (message_view.message.content.as_str(), after),
        ("edited", Some("5"))
    );
    assert_eq!(chat.history("10").messages[1].message.content, "edited");

    let delete = |id: &str| GatewayEvent::MessageDelete {
        id: id.into(),
        channel_id: "10".into(),
        guild_id: None,
    };
    let removed = Change::MessageRemoved {
        channel_id: "10".into(),
        message_id: "5".into(),
    };
    assert_eq!(apply(&mut chat, delete("5")), [removed]);
    assert_eq!(ids(&chat, "10"), ["6"]);
    assert!(apply(&mut chat, delete("5")).is_empty());
    let unknown = GatewayEvent::MessageUpdate(Box::new(message("99")));
    assert!(apply(&mut chat, unknown).is_empty());
}

#[test]
fn reactions_and_votes_change_a_message_in_place() {
    let mut chat = store();
    let poll = json!({
        "poll": {"question": {"text": "?"}, "answers": [{"answer_id": 1}, {"answer_id": 2}],
            "results": {"answer_counts": [{"id": 1, "count": 1}]}},
        "reactions": [{"emoji": {"name": "👍"}, "count": 1}],
    });
    chat.set_history(
        "10",
        &HistoryPage::Newest,
        vec![message("5"), message_with("6", poll)],
        false,
    );
    let react = |user: &str, name: &str, added| GatewayEvent::Reaction {
        channel_id: "10".into(),
        message_id: "6".into(),
        user_id: user.into(),
        emoji: serde_json::from_value(json!({"name": name})).unwrap(),
        added,
    };
    let vote = |user: &str, answer_id, added| GatewayEvent::PollVote {
        channel_id: "10".into(),
        message_id: "6".into(),
        user_id: user.into(),
        answer_id,
        added,
    };
    let shown = |chat: &ChatStore| {
        let message = chat.history("10").messages[1].message.clone();
        let reactions: Vec<_> = message
            .reactions
            .unwrap()
            .into_iter()
            .map(|reaction| (reaction.emoji.name, reaction.count, reaction.me))
            .collect();
        let answers = message.poll.unwrap().answers;
        let votes: Vec<_> = answers
            .iter()
            .map(|answer| (answer.votes, answer.voted))
            .collect();
        (reactions, votes)
    };

    let changes = apply(&mut chat, react(ME, "👍", true));
    assert_eq!(upserted(&changes).1, Some("5"));
    apply(&mut chat, react("2", "🎉", true));
    apply(&mut chat, vote(ME, 2, true));
    let (up, party) = (("👍".to_owned(), 2, true), ("🎉".to_owned(), 1, false));
    assert_eq!(
        shown(&chat),
        (vec![up.clone(), party], vec![(1, false), (1, true)])
    );

    // An edit does not repeat them.
    let edited = json!({"content": "edited", "poll": {"question": {"text": "?"},
        "answers": [{"answer_id": 1}, {"answer_id": 2}]}});
    let edited = GatewayEvent::MessageUpdate(Box::new(message_with("6", edited)));
    apply(&mut chat, edited);
    apply(&mut chat, react("2", "🎉", false));
    apply(&mut chat, vote("2", 1, false));
    assert_eq!(shown(&chat), (vec![up], vec![(0, false), (1, true)]));

    apply(&mut chat, react(ME, "👍", false));
    assert_eq!(shown(&chat).0, [("👍".to_owned(), 1, false)]);
    let cleared = GatewayEvent::ReactionsCleared {
        channel_id: "10".into(),
        message_id: "6".into(),
        emoji: None,
    };
    apply(&mut chat, cleared);
    assert!(shown(&chat).0.is_empty());
    let elsewhere = GatewayEvent::ReactionsCleared {
        channel_id: "11".into(),
        message_id: "6".into(),
        emoji: None,
    };
    assert!(apply(&mut chat, elsewhere).is_empty());
}

#[test]
fn a_full_history_drops_the_oldest_and_allows_paging() {
    let limits = Limits {
        messages_per_channel: 3,
        ..Limits::default()
    };
    let mut chat = store_limited(limits);
    chat.set_history("10", &HistoryPage::Newest, page(&["1", "2"]), false);
    create(&mut chat, message("3"));
    create(&mut chat, message("4"));
    assert_eq!(ids(&chat, "10"), ["2", "3", "4"]);
    assert!(chat.history("10").has_more_before);

    // On screen it may grow, so the user can read on.
    chat.set_active(vec!["10".into()]);
    create(&mut chat, message("6"));
    assert_eq!(ids(&chat, "10"), ["2", "3", "4", "6"]);
}

#[test]
fn an_older_page_goes_first_without_duplicates() {
    let mut chat = store();
    chat.set_history("10", &HistoryPage::Newest, page(&["5", "6"]), true);
    chat.set_history("10", &HistoryPage::Older, page(&["4", "5"]), false);
    assert_eq!(ids(&chat, "10"), ["4", "5", "6"]);
    assert!(!chat.history("10").has_more_before);
}

#[test]
fn the_history_on_screen_is_never_evicted() {
    let limits = Limits {
        channels_with_history: 2,
        ..Limits::default()
    };
    let mut chat = store_limited(limits);
    chat.set_active(vec!["10".into()]);
    for (channel_id, id) in [("10", "5"), ("11", "2"), ("20", "7")] {
        let message = message_with(id, json!({"channel_id": channel_id}));
        chat.set_history(channel_id, &HistoryPage::Newest, vec![message], false);
    }
    assert!(chat.history("10").loaded);
    assert!(!chat.history("11").loaded);
    assert!(chat.history("20").loaded);
}

#[test]
fn typing_expires_and_ends_with_a_message() {
    let mut chat = store();
    let now = Instant::now();
    assert_eq!(chat.apply(typing("2"), now), [typing_changed()]);
    assert!(chat.apply(typing(ME), now).is_empty());
    let names = |chat: &ChatStore, at| {
        let users = chat.typing_users("10", at);
        users.into_iter().map(|user| user.name).collect::<Vec<_>>()
    };
    assert_eq!(names(&chat, now), ["friend"]);
    let later = now + Duration::from_secs(11);
    assert!(names(&chat, later).is_empty());
    assert!(chat.expire_typing(now).is_empty());
    assert_eq!(chat.expire_typing(later), [typing_changed()]);
    assert_eq!(chat.typing_ends(), None);

    chat.apply(typing("2"), now);
    assert!(create(&mut chat, message("8")).contains(&typing_changed()));
    assert!(names(&chat, now).is_empty());
}

#[test]
fn a_message_carries_the_names_it_mentions() {
    let mut chat = store();
    chat.begin_history("10", &HistoryPage::Newest);
    apply(&mut chat, members(vec![member("2", &[MODS])]));
    let content = "<@1> <@&7> <#11> <@404>";
    let mentions = json!([{"id": ME, "username": "me", "global_name": "Me Myself"}]);
    let changes = create(
        &mut chat,
        message_with("8", json!({"content": content, "mentions": mentions})),
    );
    let name = |kind, id: &str, name: &str, color| NameRef {
        kind,
        id: id.into(),
        name: name.into(),
        color,
    };
    let (view, _) = upserted(&changes);
    assert_eq!(
        view.names,
        [
            name(NameKind::User, ME, "Me Myself", None),
            name(NameKind::Role, MODS, "r7", Some(0x00_ff00)),
            name(NameKind::Channel, "11", "c11", None),
        ]
    );
    assert_eq!(view.author_color, Some(0x00_ff00));
}

#[test]
fn names_come_from_embeds_and_forwards_too() {
    let mut chat = store();
    chat.begin_history("10", &HistoryPage::Newest);
    let changes = create(
        &mut chat,
        message_with(
            "8",
            json!({
                "message_reference": {"type": 1, "message_id": "3", "channel_id": "11"},
                "message_snapshots": [{"message": {
                    "content": "<@5>", "mentions": [{"id": "5", "username": "eva"}],
                }}],
                "embeds": [{"description": "<@&7>", "fields": [{"name": "a", "value": "<#10>"}]}],
            }),
        ),
    );
    let (view, _) = upserted(&changes);
    let names: Vec<&str> = view.names.iter().map(|name| name.name.as_str()).collect();
    assert_eq!(names, ["r7", "c10", "eva", "c11"]);
}

#[test]
fn clearing_forgets_everything() {
    let mut chat = store();
    chat.set_history("10", &HistoryPage::Newest, page(&["5"]), false);
    chat.add_outgoing(own("n1", "n1"));
    let changes = apply(&mut chat, GatewayEvent::SessionInvalidated);
    assert_eq!(changes, [Change::SessionEnded]);
    assert!(chat.me().is_none());
    assert!(chat.guilds().is_empty());
    assert!(chat.history("10").messages.is_empty());
}

// ----- permissions -----------------------------------------------------------------------------

#[test]
fn overwrites_apply_in_discords_order() {
    let mods = |allow, deny| overwrite(MODS, 0, allow, deny);
    let cases = [
        (json!([]), &[MODS][..], true),
        (json!([hidden()]), &[MODS], false),
        (json!([hidden(), mods(VIEW_CHANNEL, 0)]), &[MODS], true),
        // One role's allow beats another role's deny.
        (
            json!([mods(0, VIEW_CHANNEL), overwrite(VIP, 0, VIEW_CHANNEL, 0)]),
            &[MODS, VIP],
            true,
        ),
        // The member's own overwrite beats the roles.
        (
            json!([mods(VIEW_CHANNEL, 0), overwrite(ME, 1, 0, VIEW_CHANNEL)]),
            &[MODS],
            false,
        ),
    ];
    for (overwrites, roles, visible) in cases {
        let channel = text("10", overwrites.clone());
        let guild = guild(vec![], VIEW_CHANNEL | SEND_MESSAGES);
        let roles: Vec<String> = roles.iter().map(ToString::to_string).collect();
        let permissions = in_channel(&guild, &channel, ME, &roles);
        assert_eq!(permissions & VIEW_CHANNEL != 0, visible, "{overwrites}");
        // Without VIEW_CHANNEL nothing else is granted.
        assert!(visible || permissions == 0);
    }
}

#[test]
fn owners_and_administrators_see_everything() {
    let channel = text("10", json!([hidden()]));
    let mut owned = guild(vec![], VIEW_CHANNEL);
    owned.owner_id = Some(ME.into());
    assert_eq!(in_channel(&owned, &channel, ME, &[]), ALL);
    let administered = guild(vec![], ADMINISTRATOR);
    assert_eq!(in_channel(&administered, &channel, ME, &[]), ALL);
}

#[test]
fn threads_follow_their_channel() {
    let mut chat = store_with(
        vec![text("10", json!([hidden()])), text("11", json!([]))],
        vec![thread("30", 11)],
    );
    assert!(!chat.can_view("10"));
    assert!(!chat.can_view("30"));
    assert!(chat.can_view("11"));
    assert!(chat.can_view("unknown"));

    let opened = Box::new(text("10", json!([])));
    apply(&mut chat, GatewayEvent::ChannelUpsert(opened));
    assert!(chat.can_view("30"));
}

#[test]
fn an_own_role_change_reveals_channels() {
    let secret = text("10", json!([hidden(), overwrite(VIP, 0, VIEW_CHANNEL, 0)]));
    let mut chat = store_with(vec![secret], vec![thread("30", 11)]);
    assert!(!chat.can_view("30"));
    let changes = apply(&mut chat, members(vec![member(ME, &[MODS, VIP])]));
    assert!(changes.contains(&channels_changed()));
    assert!(chat.can_view("10"));
    assert!(chat.can_view("30"));
    // Someone else's roles do not touch the channel list.
    let changes = apply(&mut chat, members(vec![member("2", &[VIP])]));
    assert!(!changes.contains(&channels_changed()));
}

#[test]
fn private_threads_need_membership_or_manage_threads() {
    let mut chat = store_with(vec![text("10", json!([]))], vec![thread("31", 12)]);
    assert!(!chat.can_view("31"));
    apply(&mut chat, membership("31", true));
    assert!(chat.can_view("31"));
    apply(&mut chat, membership("31", false));
    assert!(!chat.can_view("31"));

    let managers = GatewayEvent::RoleUpsert {
        guild_id: GUILD.into(),
        role: role(MODS, 0x00_ff00, 5, MANAGE_THREADS),
    };
    apply(&mut chat, managers);
    assert!(chat.can_view("31"));
}

#[test]
fn a_channel_says_whether_it_is_writable() {
    let read_only = overwrite(GUILD, 0, 0, SEND_MESSAGES);
    let chat = store_with(
        vec![text("10", json!([read_only])), text("11", json!([]))],
        vec![],
    );
    assert!(!chat.channel("10").unwrap().writable);
    assert!(chat.channel("11").unwrap().writable);
}

#[test]
fn the_highest_coloured_role_colours_the_author() {
    let mut chat = store_with(vec![text("10", json!([]))], vec![]);
    chat.set_history("10", &HistoryPage::Newest, page(&["5"]), false);
    let color = |chat: &ChatStore| chat.history("10").messages[0].author_color;
    assert_eq!(color(&chat), None);
    apply(&mut chat, members(vec![member("2", &[VIP, MODS])]));
    assert_eq!(color(&chat), Some(0x00_ff00));
    let promoted = GatewayEvent::RoleUpsert {
        guild_id: GUILD.into(),
        role: role(VIP, 0xff_0000, 9, 0),
    };
    let changes = apply(&mut chat, promoted);
    let guild_id = GUILD.to_owned();
    assert!(changes.contains(&Change::Members { guild_id }));
    assert_eq!(color(&chat), Some(0xff_0000));
}

#[test]
fn message_members_are_cached_and_asked_for_once() {
    let mut chat = store_with(vec![text("10", json!([]))], vec![]);
    let with_member = json!({"guild_id": GUILD, "member": {"nick": "Pal", "roles": [VIP]}});
    create(&mut chat, message_with("50", with_member));
    chat.set_history("10", &HistoryPage::Newest, page(&["50"]), false);
    assert_eq!(chat.history("10").messages[0].author_name, "Pal");
    assert_eq!(chat.missing_members(GUILD, ["2", "3", "3"]), ["3"]);
    assert!(chat.missing_members(GUILD, ["3"]).is_empty());
}

// ----- servers, channels and threads -----------------------------------------------------------

#[test]
fn channels_are_listed_in_display_order() {
    let at = |id: &str, kind: u8, parent: Option<&str>, position: i64| {
        channel(id, kind, json!({"parent_id": parent, "position": position}))
    };
    let chat = store_with(
        vec![
            at("50", 4, None, 1),
            at("40", 4, None, 0),
            at("51", 0, Some("50"), 0),
            at("41", 2, Some("40"), 0),
            at("42", 0, Some("40"), 1),
            at("10", 0, None, 9),
            at("12", 0, Some("999"), 3),
        ],
        vec![thread("30", 11), thread("31", 11)],
    );
    assert_eq!(
        listed(&chat),
        // Voice below text; a channel of an unknown category at the top; new threads first.
        ["12", "10", "31", "30", "40", "42", "41", "50", "51"]
    );
}

#[test]
fn active_and_joined_threads_are_listed() {
    let mut chat = store_with(vec![text("10", json!([]))], vec![]);
    let active = channel("30", 11, json!({"parent_id": "10", "last_message_id": "9"}));
    for thread in [active, archived("31", "8"), joined(archived("32", "7"))] {
        apply(&mut chat, GatewayEvent::ThreadUpsert(Box::new(thread)));
    }
    assert_eq!(listed(&chat), ["10", "30", "32"]);

    let sync = GatewayEvent::ThreadListSync {
        guild_id: GUILD.into(),
        channel_ids: Some(vec!["10".into()]),
        threads: vec![],
    };
    apply(&mut chat, sync);
    assert_eq!(listed(&chat), ["10", "32"]);
}

#[test]
fn thread_membership_survives_updates() {
    let mut chat = store_with(vec![text("10", json!([]))], vec![]);
    let upsert = |thread| GatewayEvent::ThreadUpsert(Box::new(thread));
    apply(&mut chat, upsert(joined(thread("30", 11))));
    // Updates omit the membership: archiving keeps the joined thread listed.
    apply(&mut chat, upsert(archived("30", "1")));
    assert_eq!(listed(&chat), ["10", "30"]);
    let left = apply(&mut chat, membership("30", false));
    assert_eq!(left, [channels_changed()]);
    assert_eq!(listed(&chat), ["10"]);
    assert!(apply(&mut chat, membership("30", false)).is_empty());
}

#[test]
fn a_partial_server_update_keeps_channels_and_threads() {
    let mut chat = store_with(vec![text("10", json!([]))], vec![thread("30", 11)]);
    let mut renamed = text("10", json!([]));
    renamed.name = Some("renamed-later".into());
    apply(&mut chat, GatewayEvent::ChannelUpsert(Box::new(renamed)));
    let update = Guild::from_value(&json!({"id": GUILD, "name": "Renamed"})).unwrap();
    apply(&mut chat, GatewayEvent::GuildUpsert(Box::new(update)));
    assert_eq!(chat.guilds()[0].name, "Renamed");
    assert_eq!(chat.channel("10").unwrap().title, "renamed-later");
    assert_eq!(listed(&chat), ["10", "30"]);
    // Our roles are still known.
    let secret = Box::new(text("10", json!([hidden()])));
    apply(&mut chat, GatewayEvent::ChannelUpsert(secret));
    assert!(!chat.can_view("10"));
}

#[test]
fn a_full_server_update_replaces_channels_but_keeps_joined_threads() {
    let mut chat = store_with(
        vec![text("10", json!([])), text("11", json!([]))],
        vec![thread("30", 11), joined(archived("31", "1"))],
    );
    let mut update = guild(vec![text("11", json!([]))], VIEW_CHANNEL);
    update.threads = Some(vec![]);
    apply(&mut chat, GatewayEvent::GuildUpsert(Box::new(update)));
    let known = |id: &str| chat.channel(id).is_some();
    assert_eq!(
        ["10", "11", "30", "31"].map(known),
        [false, true, false, true]
    );
}

#[test]
fn a_server_goes_away_or_has_an_outage() {
    let mut chat = store();
    let delete = |unavailable| GatewayEvent::GuildDelete {
        id: GUILD.into(),
        unavailable,
    };
    apply(&mut chat, delete(true));
    assert!(chat.guilds()[0].unavailable);
    assert!(chat.channel("10").is_some());
    apply(&mut chat, delete(false));
    assert!(chat.guilds().is_empty());
    assert!(chat.channel("10").is_none());
    assert!(chat.channel("20").is_some());
}

/// Ids of who can be mentioned in channel 10.
fn found(chat: &ChatStore, query: &str) -> Vec<String> {
    let all = chat.mentionables("10", query);
    all.into_iter().map(|one| one.id).collect()
}

#[test]
fn people_are_found_by_every_name_and_whoever_wrote_last_comes_first() {
    let mut chat = store_with(
        vec![text(
            "10",
            json!([hidden(), overwrite(MODS, 0, VIEW_CHANNEL, 0)]),
        )],
        vec![],
    );
    let people = [
        ("2", "joao", "João Silva", &[MODS][..]),
        ("3", "mj", "Maria João", &[MODS]),
        ("4", "joana", "𝓙𝓸𝓪𝓷𝓪", &[MODS]),
        ("5", "jo", "Outsider", &[]),
    ];
    let users = people.map(|(id, username, name, _)| {
        let value = json!({"id": id, "username": username, "global_name": name});
        User::from_value(&value).unwrap()
    });
    let members = people.map(|(id, _, _, roles)| member(id, roles));
    let chunk = GatewayEvent::Members {
        guild_id: GUILD.into(),
        members: members.into(),
        users: users.into(),
        presences: Vec::new(),
    };
    apply(&mut chat, chunk);
    // The outsider cannot see the channel, and a later word counts less than the first.
    assert_eq!(found(&chat, "joa"), ["2", "4", "3"]);
    assert_eq!(found(&chat, "JOÃO"), ["2", "3"]);
    assert_eq!(found(&chat, "silva"), ["2"]);
    let mut late = message("50");
    late.author = User::from_value(&json!({"id": "4", "username": "joana"})).unwrap();
    chat.begin_history("10", &HistoryPage::Newest);
    create(&mut chat, late);
    assert_eq!(found(&chat, "joa")[0], "4");
}

#[test]
fn roles_and_everyone_are_offered_to_those_who_may_mention_them() {
    let mut chat = store_with(vec![text("10", json!([]))], vec![]);
    assert!(found(&chat, "r").is_empty());
    assert!(found(&chat, "every").is_empty());
    let mut open = role(VIP, 0, 2, 0);
    open.mentionable = true;
    let upsert = |role| GatewayEvent::RoleUpsert {
        guild_id: GUILD.into(),
        role,
    };
    apply(&mut chat, upsert(open));
    assert_eq!(found(&chat, "r"), [VIP]);
    apply(&mut chat, upsert(role(MODS, 0, 5, MENTION_EVERYONE)));
    assert_eq!(found(&chat, "r7"), [MODS]);
    assert_eq!(found(&chat, "every"), ["everyone"]);
    assert_eq!(found(&chat, "here"), ["here"]);
}

fn slow(extra: Value) -> Channel {
    let mut fields = json!({"rate_limit_per_user": 3600});
    let all = fields.as_object_mut().unwrap();
    all.extend(extra.as_object().unwrap().clone());
    channel("10", 0, fields)
}

fn just_written(id: &str) -> Message {
    let now = Timestamp::now().to_string();
    message_with(
        id,
        json!({"author": {"id": ME, "username": "me"}, "timestamp": now}),
    )
}

#[test]
fn slow_mode_counts_from_the_last_message_of_the_user() {
    let mut chat = store_with(vec![slow(json!({}))], vec![]);
    let item = |chat: &ChatStore| chat.channel("10").unwrap();
    assert_eq!(item(&chat).slowmode, 3600);
    create(&mut chat, message("50"));
    // Neither others nor old messages count.
    create(&mut chat, own("51", "9"));
    assert_eq!(item(&chat).next_message_at, None);
    let changes = create(&mut chat, just_written("52"));
    let changed = Change::Unread {
        channel_ids: vec!["10".into()],
    };
    assert!(changes.contains(&changed));
    let left = |chat: &ChatStore| {
        let next = item(chat).next_message_at.unwrap();
        next.duration_since(Timestamp::now()).as_secs()
    };
    assert!((3500..=3600).contains(&left(&chat)));

    // Discord knows better, for example after a message from another device.
    chat.slowed("10", Duration::from_secs(60));
    assert!((50..=60).contains(&left(&chat)));
}

#[test]
fn slow_mode_does_not_hold_up_moderators() {
    let allowed = overwrite(MODS, 0, MANAGE_MESSAGES, 0);
    let place = slow(json!({"permission_overwrites": [allowed]}));
    let mut chat = store_with(vec![place], vec![]);
    create(&mut chat, just_written("52"));
    let item = chat.channel("10").unwrap();
    assert_eq!((item.slowmode, item.next_message_at), (0, None));
}

#[test]
fn a_timeout_leaves_only_reading_until_it_ends() {
    let mut chat = store_with(vec![text("10", json!([]))], vec![]);
    let time_out = |chat: &mut ChatStore, until: &str| {
        let me = json!({"user": {"id": ME}, "communication_disabled_until": until});
        apply(chat, members(vec![Member::from_value(&me).unwrap()]));
        chat.channel("10").unwrap()
    };
    let item = time_out(&mut chat, "2999-01-01T00:00:00+00:00");
    assert!(item.accessible && !item.writable && !item.attachable && !item.reactable);
    assert_eq!(item.refusal, Some(Refusal::TimedOut));
    assert_eq!(
        item.refused_until,
        Some("2999-01-01T00:00:00Z".parse().unwrap())
    );
    let item = time_out(&mut chat, "2020-01-01T00:00:00+00:00");
    assert!(item.writable && item.refusal.is_none());
}

#[test]
fn a_locked_thread_is_for_moderators() {
    let locked = json!({"parent_id": "10", "thread_metadata": {"locked": true}});
    let place = |rights: u64| {
        let parent = text("10", json!([overwrite(MODS, 0, rights, 0)]));
        let chat = store_with(vec![parent], vec![channel("30", 11, locked.clone())]);
        chat.channel("30").unwrap().refusal
    };
    let write = super::permissions::SEND_MESSAGES_IN_THREADS;
    assert_eq!(place(0), Some(Refusal::Permission));
    assert_eq!(place(write), Some(Refusal::Locked));
    assert_eq!(place(write | MANAGE_THREADS), None);
}

#[test]
fn a_part_of_the_history_grows_in_both_directions() {
    let mut chat = store();
    let numbered = |range: std::ops::Range<u32>| -> Vec<Message> {
        range.map(|id| message(&id.to_string())).collect()
    };
    let around = HistoryPage::Around("150".into());
    chat.begin_history("10", &HistoryPage::Newest);
    chat.set_history("10", &around, numbered(125..175), false);
    let view = chat.history("10");
    assert!(view.loaded && view.has_more_before && view.has_more_after);

    // What arrives now is far below, and so is what arrives while the next page is fetched.
    assert!(
        !create(&mut chat, message("300"))
            .iter()
            .any(|change| matches!(change, Change::MessageUpserted { .. }))
    );
    chat.begin_history("10", &HistoryPage::Newest);
    create(&mut chat, message("301"));
    chat.set_history("10", &HistoryPage::Newer, numbered(175..180), false);
    let view = chat.history("10");
    assert_eq!(view.messages.last().unwrap().message.id, "179");
    assert!(view.has_more_after);

    chat.begin_history("10", &HistoryPage::Newest);
    chat.set_history(
        "10",
        &HistoryPage::Newer,
        vec![message("300"), message("301")],
        false,
    );
    assert!(!chat.history("10").has_more_after);
    create(&mut chat, message("302"));
    assert_eq!(ids(&chat, "10").last().unwrap(), "302");

    // The newest page takes the place of an old part.
    chat.set_history("10", &around, numbered(125..175), false);
    chat.set_history("10", &HistoryPage::Newest, page(&["301", "302"]), true);
    assert_eq!(ids(&chat, "10"), ["301", "302"]);
    assert!(!chat.history("10").has_more_after);
}

#[test]
fn the_beginning_and_the_end_are_noticed_around_a_message() {
    let mut chat = store();
    let around = HistoryPage::Around("5".into());
    chat.set_history("10", &around, page(&["4", "5", "6"]), false);
    let view = chat.history("10");
    assert!(!view.has_more_before && !view.has_more_after);
}

#[test]
fn pins_follow_what_happens_to_their_messages() {
    let mut chat = store();
    let time = |second| Timestamp::from_second(second).unwrap();
    let pinned = vec![(time(9), message("4")), (time(8), message("5"))];
    chat.set_pins("10", pinned, false, true);
    chat.set_pins("10", vec![(time(7), message("3"))], true, false);
    let ids = |chat: &ChatStore| -> Vec<String> {
        let items = chat.pins("10").items;
        items
            .into_iter()
            .map(|pin| pin.message.message.id)
            .collect()
    };
    assert_eq!(ids(&chat), ["4", "5", "3"]);
    assert!(!chat.pins("11").loaded);

    let changed = Change::Pins {
        channel_id: "10".into(),
    };
    let edited = message_with("5", json!({"content": "new"}));
    let changes = apply(&mut chat, GatewayEvent::MessageUpdate(Box::new(edited)));
    assert_eq!(changes, std::slice::from_ref(&changed));
    assert_eq!(chat.pins("10").items[1].message.message.content, "new");
    let changes = chat.set_pinned("10", "4", false);
    assert_eq!(changes, std::slice::from_ref(&changed));
    assert_eq!(ids(&chat), ["5", "3"]);

    // Somebody pinned something: the list has to be fetched again.
    let event = GatewayEvent::PinsChanged {
        channel_id: "10".into(),
    };
    assert_eq!(apply(&mut chat, event), [changed]);
    assert!(!chat.pins("10").loaded);
}

#[test]
fn results_come_page_by_page_and_belong_to_the_last_search() {
    let mut chat = store();
    let page_of = |ids: &[&str], total| SearchPage {
        messages: page(ids),
        threads: Vec::new(),
        total,
    };
    let shown = |chat: &ChatStore| -> Vec<String> {
        let found = chat.found().messages;
        found.into_iter().map(|one| one.message.id).collect()
    };
    let first = chat.begin_search();
    chat.set_found(first, page_of(&["9", "8"], 40));
    assert!(chat.found().has_more);
    // One message was written since, so the next page starts one earlier.
    chat.set_found(first, page_of(&["8", "7"], 41));
    assert_eq!(shown(&chat), ["9", "8", "7"]);
    assert!(!chat.found().has_more);

    let delete = GatewayEvent::MessageDelete {
        id: "8".into(),
        channel_id: "10".into(),
        guild_id: None,
    };
    assert!(apply(&mut chat, delete).contains(&Change::Found));
    assert_eq!(
        (shown(&chat), chat.found().total),
        (vec!["9".into(), "7".into()], 40)
    );

    let second = chat.begin_search();
    assert!(chat.set_found(first, page_of(&["1"], 1)).is_empty());
    chat.set_found(second, page_of(&["2"], 1));
    assert_eq!(shown(&chat), ["2"]);
}

#[test]
fn people_come_and_go() {
    let of = |status: &str, activities: Value| {
        serde_json::from_value::<PresenceOf>(json!({
            "user": {"id": "2"}, "status": status, "activities": activities,
        }))
        .unwrap()
    };
    let mut chat = ChatStore::default();
    let mut ready = ready();
    ready.presences = vec![of("idle", json!([]))];
    chat.load_ready(ready);
    assert_eq!(chat.presence("2").status, Status::Idle);
    assert_eq!(chat.presence("9"), Presence::default());

    let mut hear =
        |presence: PresenceOf| chat.apply(GatewayEvent::Presences(vec![presence]), Instant::now());
    let playing = of("online", json!([{"type": 0, "name": "Chess"}]));
    assert_eq!(hear(playing.clone()), [Change::Presences]);
    // Discord repeats it for every server both are in.
    assert_eq!(hear(playing), []);
    assert_eq!(hear(of("offline", json!([]))), [Change::Presences]);
    assert_eq!(chat.presence("2"), Presence::default());
}
