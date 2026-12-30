//! Discord's REST API: the client and the endpoints Tcord uses.

pub(crate) mod client;
mod interactions;
mod messages;
mod notifications;
mod profiles;
mod ratelimit;
mod search;
mod threads;
mod uploads;

use serde_json::Value;

pub use client::DiscordHttp;
pub use interactions::Interaction;
pub(crate) use messages::validate_message;
pub use messages::{MAX_MESSAGE_CHARS, generate_nonce};
pub(crate) use profiles::About;
pub use profiles::Profile;
pub(crate) use search::{MAX_OFFSET, RESULTS_PAGE};
pub use search::{SearchOrder, SearchPage, SearchRequest};
pub use threads::ThreadPage;
pub use uploads::{MAX_FILES, OutgoingFile, UploadedFile};
pub(crate) use uploads::{client as upload_client, size_of};

/// Read an answer; `what` names it in the error.
fn read<T: serde::de::DeserializeOwned>(value: &Value, what: &str) -> crate::error::Result<T> {
    T::deserialize(value)
        .map_err(|error| crate::error::EngineError::Protocol(format!("{what}: {error}")))
}

fn array(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}
