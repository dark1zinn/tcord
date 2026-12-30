use serde::{Deserialize, Deserializer, Serialize};

use super::{Emoji, de};

/// How often people reacted to a message with one emoji.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Reaction {
    pub emoji: Emoji,
    pub count: u32,
    /// Whether the signed-in user is one of them.
    pub me: bool,
}

impl<'de> Deserialize<'de> for Reaction {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Raw {
            emoji: Emoji,
            #[serde(default, deserialize_with = "de::or_default")]
            count: u32,
            #[serde(default, deserialize_with = "de::or_default")]
            me: bool,
            /// Paid reactions are counted together with the ordinary ones.
            #[serde(default, deserialize_with = "de::or_default")]
            me_burst: bool,
        }
        let raw = Raw::deserialize(deserializer)?;
        Ok(Self {
            emoji: raw.emoji,
            count: raw.count,
            me: raw.me || raw.me_burst,
        })
    }
}

/// Add a reaction to a message's list, or take one away. What the user did themselves counts once,
/// however often it is reported.
pub(crate) fn react(reactions: &mut Vec<Reaction>, emoji: Emoji, added: bool, own: bool) {
    let known = reactions.iter().position(|other| other.emoji.is(&emoji));
    if own && known.is_some_and(|at| reactions[at].me) == added {
        return;
    }
    match (known, added) {
        (Some(at), true) => {
            reactions[at].count = reactions[at].count.saturating_add(1);
            reactions[at].me |= own;
        }
        (None, true) => reactions.push(Reaction {
            emoji,
            count: 1,
            me: own,
        }),
        (Some(at), false) => {
            reactions[at].count = reactions[at].count.saturating_sub(1);
            reactions[at].me &= !own;
            if reactions[at].count == 0 {
                reactions.remove(at);
            }
        }
        (None, false) => {}
    }
}
