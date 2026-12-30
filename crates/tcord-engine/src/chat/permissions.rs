//! Discord permission computation for the signed-in member.
//!
//! Follows Discord's documented order: owner and ADMINISTRATOR short-circuit; base permissions
//! are @everyone plus every member role; channel overwrites apply @everyone, then all role
//! overwrites combined, then the member overwrite.

use crate::model::{Channel, Guild};

pub(crate) const ADMINISTRATOR: u64 = 1 << 3;
pub(crate) const MANAGE_CHANNELS: u64 = 1 << 4;
pub(crate) const ADD_REACTIONS: u64 = 1 << 6;
pub(crate) const VIEW_CHANNEL: u64 = 1 << 10;
pub(crate) const SEND_MESSAGES: u64 = 1 << 11;
pub(crate) const MANAGE_MESSAGES: u64 = 1 << 13;
pub(crate) const ATTACH_FILES: u64 = 1 << 15;
pub(crate) const READ_MESSAGE_HISTORY: u64 = 1 << 16;
pub(crate) const MENTION_EVERYONE: u64 = 1 << 17;
pub(crate) const USE_EXTERNAL_EMOJIS: u64 = 1 << 18;
pub(crate) const MANAGE_THREADS: u64 = 1 << 34;
pub(crate) const SEND_MESSAGES_IN_THREADS: u64 = 1 << 38;
pub(crate) const PIN_MESSAGES: u64 = 1 << 51;
pub(crate) const BYPASS_SLOWMODE: u64 = 1 << 52;
pub(crate) const ALL: u64 = u64::MAX;
/// What is left to somebody who was timed out.
pub(crate) const WHILE_TIMED_OUT: u64 = VIEW_CHANNEL | READ_MESSAGE_HISTORY;

const ROLE_OVERWRITE: u8 = 0;
const MEMBER_OVERWRITE: u8 = 1;

fn base(guild: &Guild, user_id: &str, roles: &[String]) -> u64 {
    if guild.owner_id.as_deref() == Some(user_id) {
        return ALL;
    }
    let permissions = guild
        .roles
        .iter()
        // The @everyone role has the server's id.
        .filter(|role| role.id == guild.id || roles.contains(&role.id))
        .fold(0, |all, role| all | role.permissions);
    if permissions & ADMINISTRATOR == 0 {
        permissions
    } else {
        ALL
    }
}

/// What the member `user_id` with `roles` may do in a channel that is not a thread.
pub(crate) fn in_channel(guild: &Guild, channel: &Channel, user_id: &str, roles: &[String]) -> u64 {
    let mut permissions = base(guild, user_id, roles);
    if permissions == ALL {
        return ALL;
    }
    let overwrites = &channel.permission_overwrites;
    let single = |kind: u8, id: &str| {
        overwrites
            .iter()
            .find(|overwrite| overwrite.kind == kind && overwrite.id == id)
    };
    if let Some(everyone) = single(ROLE_OVERWRITE, &guild.id) {
        permissions = (permissions & !everyone.deny) | everyone.allow;
    }
    let (allow, deny) = overwrites
        .iter()
        .filter(|overwrite| overwrite.kind == ROLE_OVERWRITE && roles.contains(&overwrite.id))
        .fold((0, 0), |(allow, deny), overwrite| {
            (allow | overwrite.allow, deny | overwrite.deny)
        });
    permissions = (permissions & !deny) | allow;
    if let Some(member) = single(MEMBER_OVERWRITE, user_id) {
        permissions = (permissions & !member.deny) | member.allow;
    }
    if permissions & VIEW_CHANNEL == 0 {
        0 // an unviewable channel grants nothing else
    } else {
        permissions
    }
}
