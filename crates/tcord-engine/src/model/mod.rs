//! Discord's objects, read leniently from REST and gateway JSON and written as the JSON the
//! interface receives. The TypeScript types in `src/engine/generated` come from here.

mod channel;
pub(crate) mod de;
mod guild;
mod message;
mod user;

use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::error::{EngineError, Result};

pub use channel::{Channel, ChannelKind, PermissionOverwrite, ThreadMetadata};
pub(crate) use guild::RawGuild;
pub use guild::{Guild, Role};
pub use message::{
    Attachment, Call, Embed, EmbedAuthor, EmbedField, EmbedMedia, Message, MessageReference,
    Origin, Snapshot, Sticker, Subscription,
};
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
