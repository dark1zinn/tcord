//! Logging in with a password, a second factor or a QR code.

use reqwest::Method;
use secrecy::SecretString;
use serde_json::{Value, json};

use super::controller::{AuthController, Op};
use super::qr::{self, QrEvent};
use super::state::{AuthFailure, AuthKind, AuthSnapshot, MfaMethod, set_kind};
use crate::error::{EngineError, Result};
use crate::rest::client::RawResponse;

impl AuthController {
    /// Log in with email (or phone) and password.
    pub async fn login_password(&self, login: &str, password: &str) -> Result<AuthSnapshot> {
        if login.trim().is_empty() || password.is_empty() {
            return Err(EngineError::InvalidInput(
                "login and password are required".into(),
            ));
        }
        let op = self.begin_op();
        self.publish(&op, AuthKind::WaitingForCredentials, None);
        let body = json!({"login": login, "password": password, "undelete": false});
        let response = tokio::select! {
            _ = op.cancel.cancelled() => return Ok(self.snapshot()),
            response = self.http.send_raw(Method::POST, "/auth/login", None, &[], Some(&body)) => response,
        };
        self.handle_login_response(&op, response, AuthKind::WaitingForCredentials)
            .await;
        Ok(self.snapshot())
    }

    /// Complete a pending MFA challenge.
    pub async fn submit_mfa(&self, method: MfaMethod, code: &str) -> Result<AuthSnapshot> {
        if code.trim().is_empty() {
            return Err(EngineError::InvalidInput(
                "authentication code is required".into(),
            ));
        }
        let (ticket, instance) = {
            let inner = self.lock();
            (inner.mfa_ticket.clone(), inner.login_instance_id.clone())
        };
        let Some(ticket) = ticket else {
            return Err(EngineError::InvalidInput(
                "no MFA challenge is pending".into(),
            ));
        };
        let snapshot = self.snapshot();
        if snapshot.kind != AuthKind::WaitingForMfa {
            return Err(EngineError::InvalidInput(
                "no MFA challenge is pending".into(),
            ));
        }
        if !snapshot.mfa_methods.contains(&method) {
            return Err(EngineError::InvalidInput(format!(
                "MFA method {} is not available for this account",
                method.as_str()
            )));
        }
        let op = self.begin_op();
        let body = json!({"ticket": ticket, "code": code.trim(), "login_instance_id": instance});
        let path = format!("/auth/mfa/{}", method.as_str());
        let response = tokio::select! {
            _ = op.cancel.cancelled() => return Ok(self.snapshot()),
            response = self.http.send_raw(Method::POST, &path, None, &[], Some(&body)) => response,
        };
        self.handle_login_response(&op, response, AuthKind::WaitingForMfa)
            .await;
        Ok(self.snapshot())
    }

    /// Ask Discord to text an MFA code. Returns the redacted phone number it was sent to.
    pub async fn send_mfa_sms(&self) -> Result<Option<String>> {
        let snapshot = self.snapshot();
        if snapshot.kind != AuthKind::WaitingForMfa
            || !snapshot.mfa_methods.contains(&MfaMethod::Sms)
        {
            return Err(EngineError::InvalidInput(
                "SMS verification is not available".into(),
            ));
        }
        let ticket = self
            .lock()
            .mfa_ticket
            .clone()
            .ok_or_else(|| EngineError::InvalidInput("no MFA challenge is pending".into()))?;
        let body = json!({"ticket": ticket});
        let response = self
            .http
            .send(Method::POST, "/auth/mfa/sms/send", None, &[], Some(&body))
            .await?;
        Ok(response
            .get("phone")
            .and_then(Value::as_str)
            .map(str::to_owned))
    }

    async fn handle_login_response(
        &self,
        op: &Op,
        response: Result<RawResponse>,
        retry_kind: AuthKind,
    ) {
        let response = match response {
            Ok(response) => response,
            Err(_) => {
                self.publish(op, retry_kind, Some(AuthFailure::Network));
                return;
            }
        };
        let body = &response.body;
        if (200..300).contains(&response.status) {
            if let Some(token) = body.get("token").and_then(Value::as_str) {
                self.accept(op, SecretString::from(token.to_owned()), true)
                    .await;
                return;
            }
            if let Some(ticket) = body.get("ticket").and_then(Value::as_str) {
                let methods = mfa_methods(body);
                let instance = body
                    .get("login_instance_id")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let ticket = ticket.to_owned();
                if methods.is_empty() {
                    self.publish(op, AuthKind::Failed, Some(AuthFailure::WebauthnUnsupported));
                    return;
                }
                self.commit(op, |inner, snapshot| {
                    inner.mfa_ticket = Some(ticket);
                    inner.login_instance_id = instance;
                    set_kind(snapshot, AuthKind::WaitingForMfa, None);
                    snapshot.mfa_methods = methods;
                });
                return;
            }
            self.publish(op, retry_kind, Some(AuthFailure::InvalidCredentials));
            return;
        }
        let failure = login_failure(response.status, body, retry_kind);
        let retry_after = body.get("retry_after").and_then(Value::as_f64);
        let methods = self.snapshot().mfa_methods;
        let kind = if failure == AuthFailure::AccountDisabled
            || failure == AuthFailure::PhoneVerificationRequired
        {
            AuthKind::Failed
        } else {
            retry_kind
        };
        self.commit(op, |_, snapshot| {
            set_kind(snapshot, kind, Some(failure));
            snapshot.retry_after = retry_after;
            if kind == AuthKind::WaitingForMfa {
                snapshot.mfa_methods = methods;
            }
        });
    }

    /// Start QR (remote-auth) login. Progress is published through snapshots.
    pub async fn start_qr(&self) -> AuthSnapshot {
        let op = self.begin_op();
        self.publish(&op, AuthKind::WaitingForQr, None);
        let on_event = |event: QrEvent| {
            self.commit(&op, |_, snapshot| match event {
                QrEvent::Ready { url, expires_at } => {
                    snapshot.qr_url = Some(url);
                    snapshot.qr_expires_at = expires_at;
                    snapshot.qr_user = None;
                }
                QrEvent::Scanned(user) => snapshot.qr_user = Some(user),
            });
        };
        let result = tokio::select! {
            _ = op.cancel.cancelled() => return self.snapshot(),
            result = qr::authenticate(&self.remote_auth_url, &self.http, &on_event) => result,
        };
        match result {
            Ok(token) => self.accept(&op, token, true).await,
            Err(EngineError::Cancelled) => {
                self.publish(&op, AuthKind::Failed, Some(AuthFailure::QrCancelled));
            }
            Err(EngineError::Protocol(reason)) if reason == "expired" => {
                self.publish(&op, AuthKind::Failed, Some(AuthFailure::QrExpired));
            }
            Err(_) => {
                self.publish(&op, AuthKind::Failed, Some(AuthFailure::Network));
            }
        }
        self.snapshot()
    }

    /// Abort a running QR login and go back to the credential form.
    pub fn cancel_qr(&self) {
        if self.snapshot().kind == AuthKind::WaitingForQr {
            let op = self.begin_op();
            self.publish(&op, AuthKind::WaitingForCredentials, None);
        }
    }
}

fn mfa_methods(body: &Value) -> Vec<MfaMethod> {
    [
        ("totp", MfaMethod::Totp),
        ("sms", MfaMethod::Sms),
        ("backup", MfaMethod::Backup),
    ]
    .into_iter()
    .filter(|(flag, _)| body.get(flag).and_then(Value::as_bool).unwrap_or(false))
    .map(|(_, method)| method)
    .collect()
}

fn login_failure(status: u16, body: &Value, retry_kind: AuthKind) -> AuthFailure {
    let code = body.get("code").and_then(Value::as_u64);
    if status == 400 && body.get("captcha_key").is_some() {
        return AuthFailure::CaptchaRequired;
    }
    match (status, code) {
        (429, _) => AuthFailure::RateLimited,
        // Not an answer about the credentials: a redirect or a server failure.
        (300..400 | 500.., _) => AuthFailure::Network,
        (_, Some(70007)) => AuthFailure::PhoneVerificationRequired,
        (_, Some(20011 | 20013)) => AuthFailure::AccountDisabled,
        _ if retry_kind == AuthKind::WaitingForMfa => AuthFailure::InvalidCode,
        _ => AuthFailure::InvalidCredentials,
    }
}
