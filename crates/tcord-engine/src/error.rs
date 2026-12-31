use serde::Serialize;
use serde_json::Value;

/// Names an [`EngineError`] for the interface.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum ErrorCode {
    Network,
    Unauthorized,
    Forbidden,
    NotFound,
    RateLimited,
    /// Discord has not prepared the search yet; see `retry_after`.
    NotIndexed,
    CaptchaRequired,
    InvalidInput,
    Http,
    Protocol,
    CredentialStore,
    /// The desktop did not show a notification, or keeps its clipboard to itself.
    Desktop,
    /// A file on this computer cannot be read or written.
    File,
    Cancelled,
    /// An app did not do what a button or menu asks for.
    AppFailed,
    /// An app wants a form to be filled in, which cannot be shown.
    NeedsForm,
    /// A bug in the engine.
    Internal,
}

/// An [`EngineError`] the way the interface receives it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct ErrorReport {
    pub code: ErrorCode,
    /// In English, for the log. The interface words its own messages by `code`.
    pub message: String,
    /// Seconds until Discord accepts the request again.
    pub retry_after: Option<f64>,
    /// HTTP status of an `http` error.
    pub status: Option<u16>,
    /// Discord's own error code.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub discord_code: Option<u64>,
}

/// Every failure the engine can report.
#[derive(thiserror::Error, Debug, Clone, PartialEq)]
pub enum EngineError {
    #[error("network error: {0}")]
    Network(String),
    #[error("not authenticated")]
    Unauthorized,
    #[error("missing permissions")]
    Forbidden { code: Option<u64> },
    #[error("not found")]
    NotFound,
    #[error("rate limited; retry after {retry_after}s")]
    RateLimited { retry_after: f64, global: bool },
    #[error("the search index is not ready; retry after {retry_after}s")]
    NotIndexed { retry_after: f64 },
    #[error("Discord requires a CAPTCHA")]
    CaptchaRequired {
        service: Option<String>,
        sitekey: Option<String>,
    },
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("HTTP {status}: {message}")]
    Http {
        status: u16,
        code: Option<u64>,
        message: String,
    },
    #[error("protocol error: {0}")]
    Protocol(String),
    #[error("credential store error: {0}")]
    CredentialStore(String),
    #[error("file error: {0}")]
    File(String),
    #[error("the desktop refused: {0}")]
    Desktop(String),
    #[error("the app did not respond")]
    AppFailed,
    #[error("the app asks for a form")]
    NeedsForm,
    #[error("cancelled")]
    Cancelled,
}

pub type Result<T, E = EngineError> = std::result::Result<T, E>;

impl EngineError {
    pub fn report(&self) -> ErrorReport {
        let mut report = ErrorReport {
            code: ErrorCode::Internal,
            message: self.to_string(),
            retry_after: None,
            status: None,
            discord_code: None,
        };
        report.code = match self {
            Self::Network(_) => ErrorCode::Network,
            Self::Unauthorized => ErrorCode::Unauthorized,
            Self::Forbidden { code } => {
                report.discord_code = *code;
                ErrorCode::Forbidden
            }
            Self::NotFound => ErrorCode::NotFound,
            Self::RateLimited { retry_after, .. } => {
                report.retry_after = Some(*retry_after);
                ErrorCode::RateLimited
            }
            Self::NotIndexed { retry_after } => {
                report.retry_after = Some(*retry_after);
                ErrorCode::NotIndexed
            }
            Self::CaptchaRequired { .. } => ErrorCode::CaptchaRequired,
            Self::InvalidInput(_) => ErrorCode::InvalidInput,
            Self::Http { status, code, .. } => {
                report.status = Some(*status);
                report.discord_code = *code;
                ErrorCode::Http
            }
            Self::Protocol(_) => ErrorCode::Protocol,
            Self::CredentialStore(_) => ErrorCode::CredentialStore,
            Self::Desktop(_) => ErrorCode::Desktop,
            Self::File(_) => ErrorCode::File,
            Self::AppFailed => ErrorCode::AppFailed,
            Self::NeedsForm => ErrorCode::NeedsForm,
            Self::Cancelled => ErrorCode::Cancelled,
        };
        report
    }

    /// Map a non-success Discord HTTP response to an error.
    pub fn from_response(status: u16, body: &Value) -> Self {
        let code = body.get("code").and_then(Value::as_u64);
        let message = body
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("request failed")
            .to_owned();
        match status {
            400 if body.get("captcha_key").is_some() => Self::CaptchaRequired {
                service: string_field(body, "captcha_service"),
                sitekey: string_field(body, "captcha_sitekey"),
            },
            401 => Self::Unauthorized,
            403 => Self::Forbidden { code },
            404 => Self::NotFound,
            429 => Self::RateLimited {
                retry_after: body
                    .get("retry_after")
                    .and_then(Value::as_f64)
                    .unwrap_or(1.0),
                global: body.get("global").and_then(Value::as_bool).unwrap_or(false),
            },
            _ => Self::Http {
                status,
                code,
                message,
            },
        }
    }
}

fn string_field(body: &Value, key: &str) -> Option<String> {
    body.get(key).and_then(Value::as_str).map(str::to_owned)
}
