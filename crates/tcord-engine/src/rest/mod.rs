//! Discord's REST API: the client and the endpoints Tcord uses.

pub(crate) mod client;
mod messages;
mod notifications;
mod ratelimit;
mod threads;

use serde_json::Value;

pub use client::DiscordHttp;
pub(crate) use messages::validate_content;
pub use messages::{MAX_MESSAGE_CHARS, generate_nonce};
pub use threads::ThreadPage;

fn array(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}
