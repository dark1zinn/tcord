//! The published authentication state.

use std::time::SystemTime;

use serde::{Deserialize, Serialize, Serializer};

use crate::model::User;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum AuthKind {
    LoggedOut,
    Restoring,
    WaitingForCredentials,
    WaitingForMfa,
    WaitingForQr,
    Authenticated,
    Failed,
}

impl AuthKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::LoggedOut => "logged_out",
            Self::Restoring => "restoring",
            Self::WaitingForCredentials => "waiting_for_credentials",
            Self::WaitingForMfa => "waiting_for_mfa",
            Self::WaitingForQr => "waiting_for_qr",
            Self::Authenticated => "authenticated",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum MfaMethod {
    Totp,
    Sms,
    Backup,
}

impl MfaMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Totp => "totp",
            Self::Sms => "sms",
            Self::Backup => "backup",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "totp" => Some(Self::Totp),
            "sms" => Some(Self::Sms),
            "backup" => Some(Self::Backup),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum AuthFailure {
    InvalidCredentials,
    InvalidCode,
    CaptchaRequired,
    RateLimited,
    Network,
    QrCancelled,
    QrExpired,
    PhoneVerificationRequired,
    AccountDisabled,
    WebauthnUnsupported,
    SessionExpired,
    CredentialStore,
}

impl AuthFailure {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidCredentials => "invalid_credentials",
            Self::InvalidCode => "invalid_code",
            Self::CaptchaRequired => "captcha_required",
            Self::RateLimited => "rate_limited",
            Self::Network => "network",
            Self::QrCancelled => "qr_cancelled",
            Self::QrExpired => "qr_expired",
            Self::PhoneVerificationRequired => "phone_verification_required",
            Self::AccountDisabled => "account_disabled",
            Self::WebauthnUnsupported => "webauthn_unsupported",
            Self::SessionExpired => "session_expired",
            Self::CredentialStore => "credential_store",
        }
    }
}

/// User shown while a scanned QR login awaits confirmation on the phone.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct QrUser {
    pub id: String,
    pub discriminator: String,
    pub avatar: Option<String>,
    pub username: String,
}

/// Immutable snapshot of the authentication state machine; `version` increases on every change.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct AuthSnapshot {
    #[cfg_attr(test, ts(type = "number"))]
    pub version: u64,
    pub kind: AuthKind,
    pub mfa_methods: Vec<MfaMethod>,
    pub qr_url: Option<String>,
    #[serde(serialize_with = "milliseconds")]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub qr_expires_at: Option<SystemTime>,
    pub qr_user: Option<QrUser>,
    pub user: Option<User>,
    pub failure: Option<AuthFailure>,
    pub retry_after: Option<f64>,
    pub session_persisted: bool,
    /// The last logout removed the session from this computer, but Discord did not confirm that
    /// it revoked the token.
    pub revoke_failed: bool,
}

/// Since 1970, like every other time the interface receives.
fn milliseconds<S: Serializer>(
    time: &Option<SystemTime>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    time.and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as u64)
        .serialize(serializer)
}

impl Default for AuthSnapshot {
    fn default() -> Self {
        Self {
            version: 0,
            kind: AuthKind::LoggedOut,
            mfa_methods: Vec::new(),
            qr_url: None,
            qr_expires_at: None,
            qr_user: None,
            user: None,
            failure: None,
            retry_after: None,
            session_persisted: false,
            revoke_failed: false,
        }
    }
}

/// Enter `kind` and forget what belonged to the previous one.
pub(super) fn set_kind(snapshot: &mut AuthSnapshot, kind: AuthKind, failure: Option<AuthFailure>) {
    snapshot.kind = kind;
    snapshot.failure = failure;
    snapshot.retry_after = None;
    snapshot.revoke_failed = false;
    if kind != AuthKind::WaitingForMfa {
        snapshot.mfa_methods.clear();
    }
    if kind != AuthKind::WaitingForQr {
        snapshot.qr_url = None;
        snapshot.qr_expires_at = None;
        snapshot.qr_user = None;
    }
}
