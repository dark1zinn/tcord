//! Discord's objects, read leniently from REST and gateway JSON and written as the JSON the
//! interface receives. The TypeScript types in `src/engine/generated` come from here.

mod channel;
mod component;
pub(crate) mod de;
mod emoji;
mod guild;
mod member_list;
mod message;
mod notify;
mod poll;
mod presence;
mod reaction;
mod user;

use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::error::{EngineError, Result};

pub use channel::{Channel, ChannelKind, PermissionOverwrite, ThreadMetadata};
pub use component::{Component, MenuKind, MenuOption};
pub use emoji::{Emoji, GuildEmoji};
pub(crate) use guild::RawGuild;
pub use guild::{Guild, Role};
pub use member_list::{ListOp, ListRow, MemberGroup, MemberListUpdate, Person};
pub use message::{
    Attachment, Call, Embed, EmbedAuthor, EmbedField, EmbedMedia, Message, MessageReference,
    Origin, Snapshot, Sticker, Subscription,
};
pub use notify::{ChannelOverride, Level, Mute, PlaceSettings, ThreadMember};
pub use poll::{Poll, PollAnswer};
pub use presence::{Activity, ActivityKind, Presence, PresenceOf, Status};
pub use reaction::Reaction;
pub(crate) use reaction::react;
pub use user::{Member, User};

pub type Timestamp = jiff::Timestamp;

/// Read a `kind` of object. The error names only the kind: a parser message could quote content.
fn read<T: DeserializeOwned>(value: &Value, kind: &str) -> Result<T> {
    T::deserialize(value).map_err(|_| EngineError::Protocol(format!("unreadable {kind}")))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_message_is_written_the_way_typescript_expects() {
        let message = Message::from_value(&json!({
            "id": 5, "channel_id": "10", "guild_id": "100", "type": 19,
            "author": {"id": "2", "username": "friend"},
            "member": {"nick": "Pal", "roles": ["7"]},
            "content": "look", "timestamp": "2026-01-01T00:00:00.250+00:00",
            "mentions": [{"id": "3", "username": "m"}],
            "sticker_items": [{"id": "8", "name": "wave", "format_type": 4}],
            "thread": {"id": "300", "type": 11, "member": {}}
        }))
        .unwrap();
        let written = serde_json::to_value(&message).unwrap();
        assert_eq!(written["id"], "5");
        assert_eq!(written["channelId"], "10");
        assert_eq!(written["timestamp"], 1_767_225_600_250_i64);
        assert_eq!(written["editedTimestamp"], Value::Null);
        assert_eq!(written["member"]["userId"], "2");
        assert_eq!(written["mentions"][0]["username"], "m");
        assert_eq!(written["stickers"][0]["format"], 4);
        assert_eq!(written["thread"]["kind"], "publicThread");
        assert_eq!(written["thread"]["guildId"], "100");
        assert_eq!(written["thread"]["joined"], true);
    }

    #[test]
    fn embeds_and_forwards_are_read_as_far_as_possible() {
        let message = Message::from_value(&json!({
            "id": "5", "channel_id": "10", "author": {"id": "2", "username": "friend"},
            "timestamp": "2026-01-01T00:00:00+00:00",
            "message_reference": {"type": 1, "message_id": "3", "channel_id": "11"},
            "message_snapshots": [
                {"message": {"content": "copy", "timestamp": "2025-12-31T00:00:00+00:00",
                    "attachments": [{"filename": "a.ogg", "url": "https://cdn.test/a.ogg",
                        "duration_secs": 1.5, "flags": 8}]}},
                {"message": "odd"},
            ],
            "embeds": [{"title": "T", "color": "red", "footer": {"text": "F"},
                "provider": {"name": "P"}, "author": {"url": "https://a.test"},
                "timestamp": "2026-01-01T00:00:00+00:00",
                "fields": [{"name": "n", "value": 1, "inline": true}, 7]}],
        }))
        .unwrap();
        let written = serde_json::to_value(&message).unwrap();
        assert_eq!(written["origin"]["channelId"], "11");
        assert_eq!(written["snapshots"].as_array().unwrap().len(), 1);
        assert_eq!(written["snapshots"][0]["content"], "copy");
        let voice = &written["snapshots"][0]["attachments"][0];
        assert_eq!(
            (&voice["seconds"], &voice["spoiler"]),
            (&json!(1.5), &json!(true))
        );
        let embed = &written["embeds"][0];
        assert_eq!(
            (&embed["footer"], &embed["provider"]),
            (&json!("F"), &json!("P"))
        );
        assert_eq!(
            (&embed["color"], &embed["author"]),
            (&Value::Null, &Value::Null)
        );
        assert_eq!(embed["timestamp"], 1_767_225_600_000_i64);
        assert_eq!(
            embed["fields"],
            json!([{"name": "n", "value": "1", "inline": true}])
        );
    }

    #[test]
    fn notices_keep_what_their_sentences_need() {
        let message = Message::from_value(&json!({
            "id": "5", "channel_id": "10", "author": {"id": "2", "username": "friend"},
            "timestamp": "2026-01-01T00:00:00+00:00", "type": 3, "flags": 64,
            "call": {"participants": ["1", 2], "ended_timestamp": "2026-01-01T00:01:00+00:00"},
            "role_subscription_data": {"tier_name": "Gold", "is_renewal": true},
            "purchase_notification": {"type": 0, "guild_product_purchase": {"product_name": "Mug"}},
            "application": {"id": "9", "name": "Bot"},
        }))
        .unwrap();
        let written = serde_json::to_value(&message).unwrap();
        assert_eq!(written["flags"], 64);
        assert_eq!(written["call"]["endedTimestamp"], 1_767_225_660_000_i64);
        assert_eq!(
            written["subscription"],
            json!({"tierName": "Gold", "isRenewal": true})
        );
        assert_eq!(
            (&written["productName"], &written["applicationName"]),
            (&json!("Mug"), &json!("Bot"))
        );
        // One odd id does not hide who took part.
        assert_eq!(written["call"]["participants"], json!(["1"]));
    }

    #[test]
    fn components_are_read_with_everything_in_them() {
        let message = Message::from_value(&json!({
            "id": "5", "channel_id": "10", "author": {"id": "2", "username": "bot"},
            "timestamp": "2026-01-01T00:00:00+00:00", "flags": 32768,
            "components": [
                {"type": 17, "accent_color": 255, "components": [
                    {"type": 9, "components": [{"type": 10, "content": "# Hi <@3>"}],
                        "accessory": {"type": 11, "description": "logo",
                            "media": {"url": "https://a.test/logo.png?x=1", "width": 9}}},
                    {"type": 14, "divider": false},
                    {"type": 12, "items": [{"media": {"url": "attachment://no"}, "spoiler": true}, 3]},
                    {"type": 13, "file": {"url": "https://a.test/f"}, "name": "game.zip", "size": 7},
                ]},
                {"type": 1, "components": [
                    {"type": 2, "label": "Go", "url": "javascript:x", "emoji": {"name": "🐜"}},
                    {"type": 6, "placeholder": "Role"},
                ]},
                {"type": 99, "content": 1}, "odd", {"no": "type"},
            ],
        }))
        .unwrap();
        let written = serde_json::to_value(&message.components).unwrap();
        assert_eq!(written.as_array().unwrap().len(), 3);
        let inside = &written[0]["components"];
        assert_eq!(
            (&written[0]["type"], &written[0]["color"]),
            (&json!("container"), &json!(255))
        );
        assert_eq!(inside[0]["components"][0]["content"], "# Hi <@3>");
        let logo = &inside[0]["accessory"]["items"][0];
        assert_eq!(
            (&logo["filename"], &logo["description"]),
            (&json!("logo.png"), &json!("logo"))
        );
        assert_eq!(inside[1], json!({"type": "separator", "divider": false}));
        let hidden = &inside[2]["items"];
        assert_eq!(hidden.as_array().unwrap().len(), 1);
        assert_eq!(
            (&hidden[0]["url"], &hidden[0]["spoiler"]),
            (&json!(""), &json!(true))
        );
        assert_eq!(
            (&inside[3]["file"]["filename"], &inside[3]["file"]["size"]),
            (&json!("game.zip"), &json!(7))
        );
        let button = &written[1]["components"][0];
        assert_eq!(
            (&button["label"], &button["url"]),
            (&json!("Go"), &Value::Null)
        );
        assert_eq!(written[1]["components"][1]["placeholder"], "Role");
        assert_eq!(written[2], json!({"type": "unknown", "kind": 99}));
        assert!(message.texts().contains(&"# Hi <@3>"));
    }

    #[test]
    fn polls_carry_their_votes_and_reactions_their_counts() {
        let message = Message::from_value(&json!({
            "id": "5", "channel_id": "10", "author": {"id": "2", "username": "friend"},
            "timestamp": "2026-01-01T00:00:00+00:00",
            "poll": {
                "question": {"text": "Aliens?"}, "expiry": "2026-01-02T00:00:00+00:00",
                "allow_multiselect": true,
                "answers": [
                    {"answer_id": 1, "poll_media": {"text": "Yes", "emoji": {"name": "👽"}}},
                    {"answer_id": 2, "poll_media": {"text": "No"}}, {"odd": 1},
                ],
                "results": {"answer_counts": [{"id": 1, "count": 3, "me_voted": true}]},
            },
            "reactions": [
                {"emoji": {"id": null, "name": "👍"}, "count": 2, "me": false, "me_burst": true},
                {"count": 1},
            ],
        }))
        .unwrap();
        let written = serde_json::to_value(&message).unwrap();
        let poll = &written["poll"];
        assert_eq!(
            (&poll["question"], &poll["counted"]),
            (&json!("Aliens?"), &json!(true))
        );
        assert_eq!(poll["ends"], 1_767_312_000_000_i64);
        assert_eq!(poll["answers"].as_array().unwrap().len(), 2);
        assert_eq!(
            (&poll["answers"][0]["votes"], &poll["answers"][0]["voted"]),
            (&json!(3), &json!(true))
        );
        assert_eq!(poll["answers"][1]["votes"], 0);
        assert_eq!(written["reactions"].as_array().unwrap().len(), 1);
        assert_eq!(written["reactions"][0]["me"], true);
    }

    #[test]
    fn one_odd_value_does_not_hide_the_rest() {
        let guild = Guild::from_value(&json!({
            "id": "1", "name": "G", "roles": "none",
            "channels": [
                {"id": "10", "type": 0, "name": 7, "position": "first", "topic": {}},
                {"type": 0, "name": "no id"},
                "not a channel",
                {"id": "11", "type": 99, "member": []},
            ]
        }))
        .unwrap();
        assert!(guild.roles.is_empty());
        let channels = guild.channels.unwrap();
        assert_eq!(channels.len(), 2);
        assert_eq!(channels[0].name.as_deref(), Some("7"));
        assert_eq!((channels[0].position, &channels[0].topic), (0, &None));
        assert_eq!(channels[1].kind, ChannelKind::Other);
        assert!(!channels[1].joined);
    }

    #[test]
    fn unreadable_objects_do_not_quote_their_content() {
        let error = Message::from_value(&json!({"id": "1", "content": "secret"})).unwrap_err();
        assert_eq!(error, EngineError::Protocol("unreadable message".into()));
    }
}
