//! Changes to the list of members beside a channel. Discord does not document them; see
//! <https://luna.gitlab.io/discord-unofficial-docs/docs/lazy_guilds>.

use serde::Deserialize;

use super::{Member, Presence, PresenceOf, User, de};

/// One line of the list.
#[derive(Clone, Debug, PartialEq)]
pub enum ListRow {
    /// A role, `online` or `offline`.
    Group(String),
    /// A user id.
    Member(String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum ListOp {
    Sync {
        start: usize,
        rows: Vec<Option<ListRow>>,
    },
    Insert {
        index: usize,
        row: ListRow,
    },
    Update {
        index: usize,
        row: ListRow,
    },
    Delete {
        index: usize,
    },
    /// `end` is part of it.
    Invalidate {
        start: usize,
        end: usize,
    },
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct MemberGroup {
    #[serde(deserialize_with = "de::id")]
    pub id: String,
    #[serde(default, deserialize_with = "de::or_default")]
    pub count: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(from = "RawUpdate")]
pub struct MemberListUpdate {
    pub guild_id: String,
    pub list_id: String,
    pub groups: Vec<MemberGroup>,
    /// In this order.
    pub ops: Vec<ListOp>,
    pub members: u32,
    pub online: u32,
    /// Who is in the rows.
    pub people: Vec<Person>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Person {
    pub user: User,
    pub member: Member,
    pub presence: PresenceOf,
}

#[derive(Deserialize)]
struct RawUpdate {
    #[serde(default, deserialize_with = "de::text_or_empty")]
    guild_id: String,
    #[serde(default, deserialize_with = "de::text_or_empty")]
    id: String,
    #[serde(default, deserialize_with = "de::list")]
    groups: Vec<MemberGroup>,
    #[serde(default, deserialize_with = "de::list")]
    ops: Vec<RawOp>,
    #[serde(default, deserialize_with = "de::or_default")]
    member_count: u32,
    #[serde(default, deserialize_with = "de::or_default")]
    online_count: u32,
}

#[derive(Deserialize)]
struct RawOp {
    op: String,
    #[serde(default, deserialize_with = "de::optional")]
    range: Option<(usize, usize)>,
    #[serde(default, deserialize_with = "de::optional")]
    index: Option<usize>,
    /// Broken ones keep their place.
    #[serde(default, deserialize_with = "de::sparse_list")]
    items: Vec<Option<RawRow>>,
    #[serde(default, deserialize_with = "de::optional")]
    item: Option<RawRow>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum RawRow {
    Group(MemberGroup),
    Member(Box<RawMember>),
}

#[derive(Deserialize)]
struct RawMember {
    user: User,
    #[serde(flatten)]
    member: Member,
    #[serde(default, deserialize_with = "de::optional")]
    presence: Option<Presence>,
}

impl From<RawUpdate> for MemberListUpdate {
    fn from(raw: RawUpdate) -> Self {
        let mut people = Vec::new();
        let mut read = |row: RawRow| match row {
            RawRow::Group(group) => ListRow::Group(group.id),
            RawRow::Member(raw) => {
                let id = raw.user.id.clone();
                people.push(Person {
                    user: raw.user,
                    presence: PresenceOf {
                        user_id: id.clone(),
                        presence: raw.presence.unwrap_or_default(),
                    },
                    member: Member {
                        user_id: id.clone(),
                        ..raw.member
                    },
                });
                ListRow::Member(id)
            }
        };
        let ops = raw
            .ops
            .into_iter()
            .filter_map(|op| {
                Some(match op.op.as_str() {
                    "SYNC" => ListOp::Sync {
                        start: op.range?.0,
                        rows: op.items.into_iter().map(|row| row.map(&mut read)).collect(),
                    },
                    "INSERT" => ListOp::Insert {
                        index: op.index?,
                        row: read(op.item?),
                    },
                    "UPDATE" => ListOp::Update {
                        index: op.index?,
                        row: read(op.item?),
                    },
                    "DELETE" => ListOp::Delete { index: op.index? },
                    "INVALIDATE" => {
                        let (start, end) = op.range?;
                        ListOp::Invalidate { start, end }
                    }
                    _ => return None,
                })
            })
            .collect();
        Self {
            guild_id: raw.guild_id,
            list_id: raw.id,
            groups: raw.groups,
            ops,
            members: raw.member_count,
            online: raw.online_count,
            people,
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::model::Status;

    #[test]
    fn an_update_tells_rows_and_people() {
        let update: MemberListUpdate = serde_json::from_value(json!({
            "guild_id": "100", "id": "everyone", "member_count": 9, "online_count": 2,
            "groups": [{"id": "online", "count": 2}, "odd"],
            "ops": [
                {"op": "SYNC", "range": [0, 99], "items": [
                    {"group": {"id": "online"}}, {"new": 1},
                    {"member": {"user": {"id": "2", "username": "ana"}, "roles": ["7"],
                        "presence": {"user": {"id": "2"}, "status": "idle", "activities": []}}},
                ]},
                {"op": "DELETE", "index": 4}, {"op": "INSERT", "index": 1}, {"op": "NEW"},
            ],
        }))
        .unwrap();
        let rows = vec![
            Some(ListRow::Group("online".into())),
            None,
            Some(ListRow::Member("2".into())),
        ];
        assert_eq!(
            update.ops,
            [ListOp::Sync { start: 0, rows }, ListOp::Delete { index: 4 }]
        );
        let [ana] = update.people.as_slice() else {
            panic!("one person");
        };
        assert_eq!(ana.user.username, "ana");
        assert_eq!(
            (&ana.member.roles[..], ana.presence.presence.status),
            (&["7".to_owned()][..], Status::Idle)
        );
        assert_eq!((update.groups.len(), update.members), (1, 9));
    }
}
