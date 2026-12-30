//! Whether people are there, and what they do.

use serde::{Deserialize, Serialize};

use super::{Emoji, Timestamp, de};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum Status {
    Online,
    Idle,
    /// Do not disturb.
    Dnd,
    /// Or invisible, which Discord does not tell.
    #[default]
    Offline,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum ActivityKind {
    Playing,
    Streaming,
    Listening,
    Watching,
    /// The person wrote it: `emoji` and `state`.
    Custom,
    Competing,
}

/// [One activity](https://docs.discord.food/resources/presence#activity-object).
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(try_from = "RawActivity", rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Activity {
    pub kind: ActivityKind,
    /// The game or service.
    pub name: String,
    /// Such as the song.
    pub details: Option<String>,
    /// Such as the artists.
    pub state: Option<String>,
    pub emoji: Option<Emoji>,
    #[serde(serialize_with = "de::write_optional_time")]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub started_at: Option<Timestamp>,
    #[serde(serialize_with = "de::write_optional_time")]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub ends_at: Option<Timestamp>,
}

#[derive(Deserialize)]
struct RawActivity {
    #[serde(rename = "type")]
    kind: u8,
    #[serde(default, deserialize_with = "de::text_or_empty")]
    name: String,
    #[serde(default, deserialize_with = "de::text")]
    details: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    state: Option<String>,
    #[serde(default, deserialize_with = "de::optional")]
    emoji: Option<Emoji>,
    #[serde(default, deserialize_with = "de::or_default")]
    timestamps: Times,
}

/// In milliseconds since 1970.
#[derive(Default, Deserialize)]
struct Times {
    #[serde(default, deserialize_with = "de::optional")]
    start: Option<i64>,
    #[serde(default, deserialize_with = "de::optional")]
    end: Option<i64>,
}

impl TryFrom<RawActivity> for Activity {
    type Error = String;

    fn try_from(raw: RawActivity) -> Result<Self, String> {
        let kind = match raw.kind {
            0 => ActivityKind::Playing,
            1 => ActivityKind::Streaming,
            2 => ActivityKind::Listening,
            3 => ActivityKind::Watching,
            4 => ActivityKind::Custom,
            5 => ActivityKind::Competing,
            other => return Err(format!("activity of type {other}")),
        };
        let time = |time: Option<i64>| Timestamp::from_millisecond(time?).ok();
        Ok(Self {
            kind,
            name: raw.name,
            details: raw.details.filter(|text| !text.is_empty()),
            state: raw.state.filter(|text| !text.is_empty()),
            emoji: raw.emoji.filter(|emoji| !emoji.name.is_empty()),
            started_at: time(raw.timestamps.start),
            ends_at: time(raw.timestamps.end),
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Presence {
    #[serde(default, deserialize_with = "de::or_default")]
    pub status: Status,
    #[serde(default, deserialize_with = "de::list")]
    pub activities: Vec<Activity>,
}

/// A presence with the person it is about.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(try_from = "RawPresence")]
pub struct PresenceOf {
    pub user_id: String,
    pub presence: Presence,
}

#[derive(Deserialize)]
struct RawPresence {
    /// Instead of `user` in payloads that are deduplicated.
    #[serde(default, deserialize_with = "de::text")]
    user_id: Option<String>,
    /// Often no more than an id.
    #[serde(default, deserialize_with = "de::optional")]
    user: Option<Person>,
    #[serde(flatten)]
    presence: Presence,
}

#[derive(Deserialize)]
struct Person {
    #[serde(deserialize_with = "de::id")]
    id: String,
}

impl TryFrom<RawPresence> for PresenceOf {
    type Error = &'static str;

    fn try_from(raw: RawPresence) -> Result<Self, Self::Error> {
        Ok(Self {
            user_id: raw
                .user_id
                .or(raw.user.map(|user| user.id))
                .ok_or("a presence of nobody")?,
            presence: raw.presence,
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn presences_are_read_as_far_as_possible() {
        let read = |value| serde_json::from_value::<PresenceOf>(value);
        let one = read(json!({
            "user": {"id": "2"}, "status": "dnd",
            "activities": [
                {"type": 2, "name": "Spotify", "details": "Song", "state": "",
                    "timestamps": {"start": 1000, "end": "never"}},
                {"type": 6, "name": "Hang Status"},
                "odd",
            ],
        }))
        .unwrap();
        assert_eq!(
            (one.user_id.as_str(), one.presence.status),
            ("2", Status::Dnd)
        );
        let [song] = one.presence.activities.as_slice() else {
            panic!("one activity");
        };
        assert_eq!(song.details.as_deref(), Some("Song"));
        assert_eq!((&song.state, song.ends_at), (&None, None));
        assert_eq!(song.started_at.unwrap().as_millisecond(), 1000);
        let odd = read(json!({"user_id": 3, "status": "new"})).unwrap();
        assert_eq!(
            (odd.user_id.as_str(), odd.presence),
            ("3", Presence::default())
        );
        assert!(read(json!({"status": "online"})).is_err());
    }
}
