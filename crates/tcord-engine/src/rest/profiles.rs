//! What people tell about themselves.

use reqwest::Method;
use serde::Deserialize;
use serde_json::Value;

use super::read;
use crate::error::Result;
use crate::model::{Member, Timestamp, User, de};
use crate::session::Session;

/// The answer to a request for
/// [a profile](https://docs.discord.food/resources/user#get-user-profile).
#[derive(Debug)]
pub struct Profile {
    pub user: User,
    /// In the server that was asked about.
    pub member: Option<Member>,
    pub about: About,
}

#[derive(Debug, Default, PartialEq)]
pub struct About {
    /// Markdown.
    pub bio: Option<String>,
    pub pronouns: Option<String>,
    /// Up to four letters of a server the person wears on their name.
    pub tag: Option<String>,
    /// Name of the colours of their nameplate.
    pub nameplate: Option<String>,
    /// What their badges are for.
    pub badges: Vec<String>,
    pub joined_at: Option<Timestamp>,
    /// Ids of the servers both are in.
    pub mutual_guilds: Vec<String>,
    pub mutual_friends: u32,
}

#[derive(Default, Deserialize)]
struct RawProfile {
    /// Read twice: as an account and as [`Worn`].
    #[serde(default)]
    user: Value,
    #[serde(default)]
    guild_member: Value,
    #[serde(default, deserialize_with = "de::or_default")]
    user_profile: Words,
    #[serde(default, deserialize_with = "de::or_default")]
    guild_member_profile: Words,
    #[serde(default, deserialize_with = "de::list")]
    badges: Vec<Badge>,
    #[serde(default, deserialize_with = "de::list")]
    mutual_guilds: Vec<MutualGuild>,
    #[serde(default, deserialize_with = "de::or_default")]
    mutual_friends_count: u32,
}

#[derive(Default, Deserialize)]
struct Words {
    #[serde(default, deserialize_with = "de::text")]
    bio: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    pronouns: Option<String>,
}

#[derive(Deserialize)]
struct Badge {
    #[serde(deserialize_with = "de::id")]
    description: String,
}

#[derive(Deserialize)]
struct MutualGuild {
    #[serde(deserialize_with = "de::id")]
    id: String,
}

/// The parts of an account or a membership that only profiles show.
#[derive(Default, Deserialize)]
struct Worn {
    #[serde(default, deserialize_with = "de::or_default")]
    collectibles: Collectibles,
    #[serde(default, deserialize_with = "de::or_default")]
    primary_guild: PrimaryGuild,
    #[serde(default, deserialize_with = "de::optional_time")]
    joined_at: Option<Timestamp>,
}

#[derive(Default, Deserialize)]
struct Collectibles {
    #[serde(default, deserialize_with = "de::or_default")]
    nameplate: Nameplate,
}

#[derive(Default, Deserialize)]
struct Nameplate {
    #[serde(default, deserialize_with = "de::text")]
    palette: Option<String>,
}

#[derive(Default, Deserialize)]
struct PrimaryGuild {
    #[serde(default, deserialize_with = "de::or_default")]
    identity_enabled: bool,
    #[serde(default, deserialize_with = "de::text")]
    tag: Option<String>,
}

impl Profile {
    fn from_value(value: &Value) -> Result<Self> {
        let raw: RawProfile = read(value, "profile")?;
        let user = User::from_value(&raw.user)?;
        let worn = |value: &Value| Worn::deserialize(value).unwrap_or_default();
        let (own, here) = (worn(&raw.user), worn(&raw.guild_member));
        let written = |one: Option<String>, other: Option<String>| {
            one.filter(|text| !text.is_empty())
                .or(other)
                .filter(|text| !text.is_empty())
        };
        let guild = own.primary_guild;
        Ok(Self {
            member: Member::from_value(&raw.guild_member).or_else(|| {
                // It is clear whose membership it is.
                let mut member = Member::deserialize(&raw.guild_member).ok()?;
                member.user_id.clone_from(&user.id);
                Some(member)
            }),
            about: About {
                bio: written(raw.guild_member_profile.bio, raw.user_profile.bio),
                pronouns: written(raw.guild_member_profile.pronouns, raw.user_profile.pronouns),
                tag: guild.tag.filter(|_| guild.identity_enabled),
                nameplate: here
                    .collectibles
                    .nameplate
                    .palette
                    .or(own.collectibles.nameplate.palette),
                badges: raw
                    .badges
                    .into_iter()
                    .map(|badge| badge.description)
                    .collect(),
                joined_at: here.joined_at,
                mutual_guilds: raw
                    .mutual_guilds
                    .into_iter()
                    .map(|guild| guild.id)
                    .collect(),
                mutual_friends: raw.mutual_friends_count,
            },
            user,
        })
    }
}

impl Session {
    pub async fn fetch_profile(&self, user_id: &str, guild_id: Option<&str>) -> Result<Profile> {
        let mut query = vec![
            ("type", "popout".to_owned()),
            ("with_mutual_guilds", "true".into()),
            ("with_mutual_friends", "false".into()),
            ("with_mutual_friends_count", "true".into()),
        ];
        query.extend(guild_id.map(|id| ("guild_id", id.to_owned())));
        let path = format!("/users/{user_id}/profile");
        let value = self.call(Method::GET, &path, &query, None).await?;
        Profile::from_value(&value)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_profile_for_a_server_wins_over_the_general_one() {
        let profile = Profile::from_value(&json!({
            "user": {"id": "2", "username": "carla",
                "primary_guild": {"identity_enabled": true, "tag": "TCRD"},
                "collectibles": {"nameplate": {"palette": "teal", "asset": "x"}}},
            "user_profile": {"bio": "Hi", "pronouns": "she/her"},
            "guild_member": {"roles": ["7"], "joined_at": "2024-03-12T00:00:00+00:00"},
            "guild_member_profile": {"bio": "Hi here", "pronouns": ""},
            "badges": [{"id": "x", "description": "Early Supporter"}, 7],
            "mutual_guilds": [{"id": "100", "nick": null}], "mutual_friends_count": 3,
        }))
        .unwrap();
        assert_eq!(profile.member.unwrap().user_id, "2");
        assert_eq!(
            profile.about,
            About {
                bio: Some("Hi here".into()),
                pronouns: Some("she/her".into()),
                tag: Some("TCRD".into()),
                nameplate: Some("teal".into()),
                badges: vec!["Early Supporter".into()],
                joined_at: Some("2024-03-12T00:00:00Z".parse().unwrap()),
                mutual_guilds: vec!["100".into()],
                mutual_friends: 3,
            }
        );
    }

    #[test]
    fn a_bare_or_odd_profile_is_still_one() {
        let profile = Profile::from_value(&json!({
            "user": {"id": "2", "username": "carla", "collectibles": [],
                "primary_guild": {"identity_enabled": false, "tag": "OLD"}},
            "user_profile": null, "guild_member": null, "badges": "none",
        }))
        .unwrap();
        assert!(profile.member.is_none());
        assert_eq!(profile.about, About::default());
    }
}
