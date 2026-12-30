//! Decides what deserves the user's attention, from the settings they made in any Discord app.

use std::collections::{HashMap, HashSet};

use crate::gateway::Preferences;
use crate::model::{Channel, ChannelOverride, Level, Mute, PlaceSettings, Timestamp};

/// Account flag: being unread is chosen apart from notifications.
const SEPARATE_UNREADS: u64 = 1 << 4;
/// Account flag: every message of a channel with [`Level::All`] counts like a mention.
const COUNT_EVERYTHING: u64 = 1 << 5;

#[derive(Default)]
pub(super) struct Attention {
    /// By server id, [`DIRECT`] for the direct messages.
    places: HashMap<String, PlaceSettings>,
    flags: u64,
    /// People the user blocked or ignores.
    ignored: HashSet<String>,
    /// The user's status asks for silence.
    pub do_not_disturb: bool,
}

const DIRECT: &str = "@me";

/// What applies to one channel.
#[derive(Debug, PartialEq)]
pub(super) struct Rules {
    /// Set for the channel itself.
    pub own_mute: Option<Mute>,
    /// The channel, or something it is in, is muted.
    pub muted: bool,
    /// New messages alone do not make it unread.
    pub quiet: bool,
    pub level: Level,
}

impl Attention {
    pub fn new(preferences: Preferences) -> Self {
        let mut attention = Self {
            flags: preferences.flags,
            ignored: preferences.ignored.into_iter().collect(),
            do_not_disturb: preferences.do_not_disturb,
            ..Self::default()
        };
        for place in preferences.places {
            attention.set_place(place);
        }
        attention
    }

    pub fn set_place(&mut self, place: PlaceSettings) {
        let key = place.guild_id.clone().unwrap_or_else(|| DIRECT.to_owned());
        self.places.insert(key, place);
    }

    pub fn set_flags(&mut self, flags: u64) {
        self.flags = flags;
    }

    pub fn set_ignored(&mut self, user_id: String, ignored: bool) {
        if ignored {
            self.ignored.insert(user_id);
        } else {
            self.ignored.remove(&user_id);
        }
    }

    pub fn ignores(&self, user_id: &str) -> bool {
        self.ignored.contains(user_id)
    }

    pub fn counts_everything(&self) -> bool {
        self.flags & COUNT_EVERYTHING != 0
    }

    /// The settings of a server, or of the direct messages (`None`).
    pub fn place(&self, guild_id: Option<&str>) -> Option<&PlaceSettings> {
        self.places.get(guild_id.unwrap_or(DIRECT))
    }

    /// What applies to `channel`, which is inside of `above`, nearest first. `default` is the
    /// level the server suggests.
    pub fn rules(&self, channel: &Channel, above: &[&Channel], default: Option<Level>) -> Rules {
        let place = self.place(channel.guild_id.as_deref());
        let chosen = |channel: &Channel| place?.overrides.get(&channel.id);
        let member = channel.membership.as_ref();
        let own = chosen(channel);
        let own_mute = match member {
            Some(member) => member.mute.clone(),
            None => own.and_then(|own| own.mute.clone()),
        };
        // Nearest first: whatever was chosen for the channel wins over its category.
        let nearest = || {
            own.into_iter()
                .chain(above.iter().filter_map(|channel| chosen(channel)))
        };
        let level = member
            .and_then(|member| member.level())
            .or_else(|| nearest().find_map(|channel| channel.level))
            .or_else(|| place?.level)
            .or(default)
            .unwrap_or(Level::All);
        let muted = own_mute.is_some()
            || nearest().any(|channel| channel.mute.is_some())
            || place.is_some_and(|place| place.mute.is_some());
        let only_mentions = || {
            nearest()
                .find_map(ChannelOverride::quiet)
                .or_else(|| place?.quiet())
                .unwrap_or(false)
        };
        Rules {
            own_mute,
            muted,
            // Nobody follows a thread they did not join.
            quiet: muted
                || (channel.kind.is_thread() && !channel.joined)
                || (self.flags & SEPARATE_UNREADS != 0 && only_mentions()),
            level,
        }
    }

    /// Forget mutes that ended. Returns where that changed something.
    pub fn expire(&mut self, now: Timestamp) -> Vec<Option<String>> {
        let mut changed = Vec::new();
        for place in self.places.values_mut() {
            let overrides = place.overrides.values_mut();
            let mutes = overrides
                .map(|channel| &mut channel.mute)
                .chain([&mut place.mute]);
            let mut ended = false;
            for mute in mutes {
                ended |= end_mute(mute, now);
            }
            if ended {
                changed.push(place.guild_id.clone());
            }
        }
        changed
    }
}

/// Drop a mute that is over, and say whether it was.
pub(super) fn end_mute(mute: &mut Option<Mute>, now: Timestamp) -> bool {
    mute.take_if(|mute| mute.is_over(now)).is_some()
}
