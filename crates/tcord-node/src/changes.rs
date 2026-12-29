//! Delivers the engine's changes to one JavaScript function.

use std::sync::Arc;

use napi::Status;
use napi::bindgen_prelude::Buffer;
use napi::threadsafe_function::ThreadsafeFunction;
use tcord_engine::Chat;
use tcord_engine::chat::to_json;

/// Receives a JSON array of changes. It does not keep the process running.
pub(crate) type Sink = ThreadsafeFunction<Buffer, (), Buffer, Status, false, true>;

/// Runs until the engine is closed. The next batch is taken only once the function has returned,
/// so changes gather into larger batches while the interface is busy.
pub(crate) async fn forward(chat: Arc<Chat>, sink: Sink) {
    while let Some(changes) = chat.next_changes().await {
        let Ok(json) = to_json(&changes) else {
            continue;
        };
        match sink.call_async_catch(json.into_bytes().into()).await {
            Err(error) if error.status == Status::Closing => return,
            Err(_) => tracing::error!("the interface failed to apply changes"),
            Ok(()) => {}
        }
    }
}
