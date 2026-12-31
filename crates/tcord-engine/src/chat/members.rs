//! The list of members beside a channel, as far as Discord sent it. Discord keeps the list and tells
//! only about the parts that are on screen.

use std::collections::HashMap;

use super::permissions::VIEW_CHANNEL;
use crate::model::{Channel, ListOp, ListRow, MemberListUpdate};

/// Rows of the largest list that is kept. Beyond it nobody scrolls, and an odd index costs nothing.
const MAX_ROWS: usize = 500_000;
/// Discord sends the list in parts of this size.
const PART: u32 = 100;
/// Parts asked for beside the first one.
const MAX_PARTS: u32 = 2;

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct MemberList {
    /// `None` for what was not sent.
    pub(super) rows: Vec<Option<ListRow>>,
    /// Members by group.
    pub(super) counts: HashMap<String, u32>,
    pub(super) members: u32,
    pub(super) online: u32,
}

/// The lists of the server whose members are on screen.
#[derive(Debug, Default)]
pub(super) struct MemberLists {
    pub(super) guild_id: Option<String>,
    lists: HashMap<String, MemberList>,
    /// The list that came last.
    last: Option<String>,
}

impl MemberLists {
    /// Follow another server, or none. What is known of the old one gets out of date.
    pub(super) fn watch(&mut self, guild_id: Option<String>) {
        if self.guild_id != guild_id {
            *self = Self {
                guild_id,
                ..Self::default()
            };
        }
    }

    /// Returns whether the update is about something on screen.
    pub(super) fn apply(&mut self, update: MemberListUpdate) -> bool {
        if self.guild_id.as_ref() != Some(&update.guild_id) {
            return false;
        }
        let list = self.lists.entry(update.list_id.clone()).or_default();
        for op in update.ops {
            list.apply(op);
        }
        let groups = update.groups;
        if !groups.is_empty() {
            let size = groups.iter().map(|group| group.count as usize + 1).sum();
            list.rows.resize(MAX_ROWS.min(size), None);
            list.counts = groups
                .into_iter()
                .map(|group| (group.id, group.count))
                .collect();
        }
        list.members = update.members;
        list.online = update.online;
        self.last = Some(update.list_id);
        true
    }

    /// The list for a channel. Should Discord name them differently one day, the last one is most
    /// likely the right one.
    pub(super) fn of(&self, list_id: &str) -> Option<&MemberList> {
        self.lists
            .get(list_id)
            .or_else(|| self.lists.get(self.last.as_ref()?))
    }
}

impl MemberList {
    fn apply(&mut self, op: ListOp) {
        let rows = &mut self.rows;
        match op {
            ListOp::Sync { start, rows: new } => {
                let end = MAX_ROWS.min(start.saturating_add(new.len()));
                if rows.len() < end {
                    rows.resize(end, None);
                }
                for (row, new) in rows.iter_mut().skip(start).zip(new) {
                    *row = new;
                }
            }
            ListOp::Insert { index, row } => {
                if index <= rows.len() && rows.len() < MAX_ROWS {
                    rows.insert(index, Some(row));
                }
            }
            ListOp::Update { index, row } => {
                if let Some(known) = rows.get_mut(index) {
                    *known = Some(row);
                }
            }
            ListOp::Delete { index } => {
                if index < rows.len() {
                    rows.remove(index);
                }
            }
            ListOp::Invalidate { start, end } => {
                let count = end.saturating_add(1).saturating_sub(start);
                rows.iter_mut()
                    .skip(start)
                    .take(count)
                    .for_each(|row| *row = None);
            }
        }
    }
}

/// The parts to ask for so that the rows from `first` to `last` are there. The top is always one of
/// them, as in Discord's own apps.
pub(super) fn parts(first: u32, last: u32) -> Vec<(u32, u32)> {
    let from = first / PART;
    let to = (last.max(first) / PART).min(from.saturating_add(MAX_PARTS - 1));
    std::iter::once(0)
        .chain(from.max(1)..=to)
        .map(|part| (part * PART, part * PART + PART - 1))
        .collect()
}

/// Discord's name for the list of a channel: channels that the same people can see share one.
/// See <https://luna.gitlab.io/discord-unofficial-docs/docs/lazy_guilds#list-ids>.
pub(super) fn list_id(channel: &Channel, everybody_may_view: bool) -> String {
    let overwrites = &channel.permission_overwrites;
    let hides = overwrites.iter().any(|one| one.deny & VIEW_CHANNEL != 0);
    if everybody_may_view && !hides {
        return "everyone".into();
    }
    let mut rules: Vec<String> = overwrites
        .iter()
        .filter_map(|one| {
            if one.allow & VIEW_CHANNEL != 0 {
                Some(format!("allow:{}", one.id))
            } else if one.deny & VIEW_CHANNEL != 0 {
                Some(format!("deny:{}", one.id))
            } else {
                None
            }
        })
        .collect();
    rules.sort();
    murmur3(rules.join(",").as_bytes()).to_string()
}

/// `MurmurHash3_x86_32` with seed 0.
fn murmur3(data: &[u8]) -> u32 {
    let scramble = |word: u32| {
        word.wrapping_mul(0xcc9e_2d51)
            .rotate_left(15)
            .wrapping_mul(0x1b87_3593)
    };
    let mut hash = 0_u32;
    let (blocks, rest) = data.as_chunks::<4>();
    for block in blocks {
        hash = (hash ^ scramble(u32::from_le_bytes(*block)))
            .rotate_left(13)
            .wrapping_mul(5)
            .wrapping_add(0xe654_6b64);
    }
    let rest = rest.iter().rev();
    hash ^= scramble(rest.fold(0, |word, byte| (word << 8) | u32::from(*byte)));
    // The length counts modulo 2³².
    hash ^= data.len() as u32;
    hash = (hash ^ (hash >> 16)).wrapping_mul(0x85eb_ca6b);
    hash = (hash ^ (hash >> 13)).wrapping_mul(0xc2b2_ae35);
    hash ^ (hash >> 16)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::model::MemberGroup;

    fn member(id: &str) -> ListRow {
        ListRow::Member(id.into())
    }

    fn update(list_id: &str, counts: &[(&str, u32)], ops: Vec<ListOp>) -> MemberListUpdate {
        MemberListUpdate {
            guild_id: "100".into(),
            list_id: list_id.into(),
            groups: counts
                .iter()
                .map(|(id, count)| MemberGroup {
                    id: (*id).into(),
                    count: *count,
                })
                .collect(),
            ops,
            ..MemberListUpdate::default()
        }
    }

    fn shown(lists: &MemberLists, id: &str) -> Vec<String> {
        let rows = &lists.of(id).unwrap().rows;
        rows.iter()
            .map(|row| match row {
                Some(ListRow::Group(id)) => format!("[{id}]"),
                Some(ListRow::Member(id)) => id.clone(),
                None => "?".into(),
            })
            .collect()
    }

    #[test]
    fn operations_change_the_list_in_order() {
        let mut lists = MemberLists::default();
        assert!(!lists.apply(update("everyone", &[("online", 1)], vec![])));
        lists.watch(Some("100".into()));
        let all = vec![
            Some(ListRow::Group("online".into())),
            Some(member("1")),
            Some(member("2")),
        ];
        let sync = ListOp::Sync {
            start: 0,
            rows: all,
        };
        assert!(lists.apply(update("everyone", &[("online", 4)], vec![sync])));
        assert_eq!(shown(&lists, "everyone"), ["[online]", "1", "2", "?", "?"]);

        let ops = vec![
            ListOp::Delete { index: 1 },
            ListOp::Insert {
                index: 2,
                row: member("3"),
            },
            ListOp::Update {
                index: 1,
                row: member("4"),
            },
        ];
        lists.apply(update("everyone", &[("online", 4)], ops));
        assert_eq!(shown(&lists, "everyone"), ["[online]", "4", "3", "?", "?"]);
        let ops = vec![ListOp::Invalidate { start: 1, end: 1 }];
        lists.apply(update("everyone", &[("online", 2)], ops));
        assert_eq!(shown(&lists, "everyone"), ["[online]", "?", "3"]);

        // A list with an unexpected name is still the last one that came.
        assert_eq!(shown(&lists, "123"), ["[online]", "?", "3"]);
        lists.watch(Some("200".into()));
        assert!(lists.of("everyone").is_none());
    }

    #[test]
    fn odd_operations_do_no_harm() {
        let mut lists = MemberLists::default();
        lists.watch(Some("100".into()));
        let far = usize::MAX;
        let ops = vec![
            ListOp::Sync {
                start: far,
                rows: vec![Some(member("1")); 3],
            },
            ListOp::Insert {
                index: far,
                row: member("1"),
            },
            ListOp::Delete { index: far },
            ListOp::Invalidate { start: 3, end: 1 },
            ListOp::Invalidate { start: 0, end: far },
        ];
        lists.apply(update("x", &[("online", u32::MAX), ("offline", 9)], ops));
        assert_eq!(lists.of("x").unwrap().rows.len(), MAX_ROWS);
    }

    #[test]
    fn only_what_is_visible_is_asked_for() {
        assert_eq!(parts(0, 30), [(0, 99)]);
        assert_eq!(parts(90, 120), [(0, 99), (100, 199)]);
        assert_eq!(parts(450, 480), [(0, 99), (400, 499)]);
        assert_eq!(parts(290, 9000), [(0, 99), (200, 299), (300, 399)]);
        assert_eq!(parts(40, 3), [(0, 99)]);
    }

    #[test]
    fn channels_for_the_same_people_share_a_list() {
        assert_eq!(murmur3(b""), 0);
        assert_eq!(murmur3(b"hello"), 0x248b_fa47);
        assert_eq!(
            murmur3(b"The quick brown fox jumps over the lazy dog"),
            0x2e4f_f723
        );
        let channel = |overwrites| {
            let value = json!({"id": "1", "type": 0, "permission_overwrites": overwrites});
            Channel::from_value(&value, None, &[]).unwrap()
        };
        assert_eq!(list_id(&channel(json!([])), true), "everyone");
        let staff = json!([
            {"id": "9", "type": 0, "allow": "1024"},
            {"id": "100", "type": 0, "deny": "1024"},
        ]);
        let expected = murmur3(b"allow:9,deny:100").to_string();
        assert_eq!(list_id(&channel(staff), true), expected);
    }
}
