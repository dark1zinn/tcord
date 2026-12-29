//! Turns failures, bugs included, into JavaScript errors whose message is an `ErrorReport`.

use std::panic::{AssertUnwindSafe, catch_unwind};

use futures_util::FutureExt;
use tcord_engine::chat::to_json;
use tcord_engine::{EngineError, ErrorCode, ErrorReport};
use tokio_util::sync::CancellationToken;

pub(crate) fn failure(error: &EngineError) -> ErrorReport {
    error.report()
}

/// The panic itself is written to the log by the hook in `log.rs`.
fn bug() -> ErrorReport {
    ErrorReport {
        code: ErrorCode::Internal,
        message: "internal error; see the log".into(),
        retry_after: None,
        status: None,
        discord_code: None,
    }
}

/// Do something that answers at once.
pub(crate) fn guard<T>(work: impl FnOnce() -> tcord_engine::Result<T>) -> Result<T, ErrorReport> {
    match catch_unwind(AssertUnwindSafe(work)) {
        Ok(result) => result.map_err(|error| failure(&error)),
        Err(_) => Err(bug()),
    }
}

/// Do something that takes time. It ends as soon as the engine is closed.
pub(crate) async fn guard_async<T>(
    closed: CancellationToken,
    work: impl Future<Output = tcord_engine::Result<T>>,
) -> Result<T, ErrorReport> {
    tokio::select! {
        biased;
        () = closed.cancelled() => Err(failure(&EngineError::Cancelled)),
        result = AssertUnwindSafe(work).catch_unwind() => match result {
            Ok(result) => result.map_err(|error| failure(&error)),
            Err(_) => Err(bug()),
        },
    }
}

pub(crate) fn thrown(failure: ErrorReport) -> napi::Error {
    napi::Error::from_reason(to_json(&failure).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    async fn a_panic_becomes_an_error() {
        let failed = guard(|| -> tcord_engine::Result<()> { panic!("a secret in a message") });
        assert_eq!(failed, Err(bug()));
        let work = async { panic!("a secret in a message") };
        let failed = guard_async::<()>(CancellationToken::new(), work).await;
        assert_eq!(failed, Err(bug()));
        assert!(!thrown(bug()).reason.contains("secret"));
    }

    #[tokio::test]
    async fn closing_ends_a_call_that_would_never_answer() {
        let closed = CancellationToken::new();
        let call = guard_async::<()>(closed.clone(), std::future::pending());
        closed.cancel();
        let ended = tokio::time::timeout(Duration::from_secs(5), call).await;
        assert_eq!(ended, Ok(Err(failure(&EngineError::Cancelled))));
    }

    #[test]
    fn an_error_says_what_the_interface_needs() {
        let error = EngineError::RateLimited {
            retry_after: 2.5,
            global: false,
        };
        assert_eq!(
            thrown(failure(&error)).reason,
            r#"{"code":"rateLimited","message":"rate limited; retry after 2.5s","retryAfter":2.5,"status":null,"discordCode":null}"#
        );
    }
}
