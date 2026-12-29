//! The authentication state machine and the stored token.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::Method;
use secrecy::{ExposeSecret, SecretString};
use serde_json::json;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use super::state::{AuthFailure, AuthKind, AuthSnapshot, set_kind};
use super::store::CredentialStore;
use crate::error::{EngineError, Result};
use crate::model::User;
use crate::rest::DiscordHttp;

pub const DEFAULT_REMOTE_AUTH_URL: &str = "wss://remote-auth-gateway.discord.gg/?v=2";
/// How long logout waits for Discord to confirm that the token is revoked.
const REVOKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Removes other data of an account (cached media) when its session ends.
pub type Cleanup = Arc<dyn Fn() -> std::io::Result<()> + Send + Sync>;

pub(super) struct AuthInner {
    generation: u64,
    op_cancel: CancellationToken,
    token: Option<SecretString>,
    /// A token Discord could not be asked about. It only serves to be revoked.
    unchecked: Option<SecretString>,
    pub(super) mfa_ticket: Option<String>,
    pub(super) login_instance_id: Option<String>,
    remember: bool,
}

/// Owns the token and the authentication state machine.
///
/// Every operation starts a new *generation* that cancels the previous one; results of a stale
/// generation are discarded, so a late login response can never override a logout.
///
/// Credential store operations run one at a time and carry their generation. A save checks that
/// its operation is still current once it is its turn, and a logout's delete waits for a save
/// already running, so no timing leaves a token behind.
pub struct AuthController {
    pub(super) http: Arc<DiscordHttp>,
    store: Arc<dyn CredentialStore>,
    /// Serialises `store`; holds the generation of the last saved token.
    store_turn: Arc<tokio::sync::Mutex<u64>>,
    cleanup: Option<Cleanup>,
    pub(super) remote_auth_url: String,
    state: watch::Sender<AuthSnapshot>,
    inner: Mutex<AuthInner>,
}

/// Identifies the operation a result belongs to.
#[derive(Clone)]
pub struct Op {
    generation: u64,
    pub(super) cancel: CancellationToken,
}

impl AuthController {
    pub fn new(
        http: Arc<DiscordHttp>,
        store: Arc<dyn CredentialStore>,
        remote_auth_url: Option<String>,
    ) -> Self {
        let (state, _) = watch::channel(AuthSnapshot::default());
        Self {
            http,
            store,
            store_turn: Arc::default(),
            cleanup: None,
            remote_auth_url: remote_auth_url.unwrap_or_else(|| DEFAULT_REMOTE_AUTH_URL.into()),
            state,
            inner: Mutex::new(AuthInner {
                generation: 0,
                op_cancel: CancellationToken::new(),
                token: None,
                unchecked: None,
                mfa_ticket: None,
                login_instance_id: None,
                remember: true,
            }),
        }
    }

    /// Run `cleanup` whenever a session ends, together with deleting the stored token.
    pub fn with_cleanup(mut self, cleanup: Cleanup) -> Self {
        self.cleanup = Some(cleanup);
        self
    }

    pub fn snapshot(&self) -> AuthSnapshot {
        self.state.borrow().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<AuthSnapshot> {
        self.state.subscribe()
    }

    /// Wait until the snapshot version exceeds `after_version`, then return it.
    pub async fn wait_change(&self, after_version: u64) -> AuthSnapshot {
        let mut receiver = self.subscribe();
        let result = receiver
            .wait_for(|snapshot| snapshot.version > after_version)
            .await
            .map(|snapshot| snapshot.clone());
        result.unwrap_or_else(|_| self.snapshot())
    }

    pub fn token(&self) -> Option<SecretString> {
        self.lock().token.clone()
    }

    pub fn remember_session(&self) -> bool {
        self.lock().remember
    }

    pub(super) fn lock(&self) -> std::sync::MutexGuard<'_, AuthInner> {
        self.inner.lock().expect("auth state poisoned")
    }

    /// Cancel the running operation and start a new generation.
    pub fn begin_op(&self) -> Op {
        let mut inner = self.lock();
        inner.op_cancel.cancel();
        inner.generation += 1;
        inner.op_cancel = CancellationToken::new();
        Op {
            generation: inner.generation,
            cancel: inner.op_cancel.clone(),
        }
    }

    /// Apply `update` to the auth inner state and published snapshot if `op` is still current.
    pub(super) fn commit(
        &self,
        op: &Op,
        update: impl FnOnce(&mut AuthInner, &mut AuthSnapshot),
    ) -> bool {
        let mut inner = self.lock();
        if inner.generation != op.generation {
            return false;
        }
        self.state.send_modify(|snapshot| {
            let before = (snapshot.kind, snapshot.failure);
            update(&mut inner, snapshot);
            snapshot.version += 1;
            if (snapshot.kind, snapshot.failure) != before {
                let failure = snapshot.failure.map(AuthFailure::as_str);
                tracing::info!(state = snapshot.kind.as_str(), failure, "login");
            }
        });
        true
    }

    pub(super) fn publish(&self, op: &Op, kind: AuthKind, failure: Option<AuthFailure>) -> bool {
        self.commit(op, |_, snapshot| set_kind(snapshot, kind, failure))
    }

    /// Restore a persisted session, if any.
    pub async fn resume(&self) -> AuthSnapshot {
        let op = self.begin_op();
        self.publish(&op, AuthKind::Restoring, None);
        let store = Arc::clone(&self.store);
        let loaded = tokio::task::spawn_blocking(move || store.load())
            .await
            .unwrap_or_else(|error| Err(EngineError::CredentialStore(error.to_string())));
        match loaded {
            Ok(Some(token)) => self.accept(&op, token, false).await,
            Ok(None) => {
                self.publish(&op, AuthKind::WaitingForCredentials, None);
            }
            Err(_) => {
                self.publish(
                    &op,
                    AuthKind::WaitingForCredentials,
                    Some(AuthFailure::CredentialStore),
                );
            }
        }
        self.snapshot()
    }

    /// End the session: cancels running work, clears the token, deletes the stored copy and
    /// other local data, and asks Discord to revoke the token.
    ///
    /// The snapshot says logged out at once. A failed delete is reported as
    /// [`AuthFailure::CredentialStore`], a revocation Discord did not confirm as
    /// `snapshot.revoke_failed`.
    pub async fn logout(&self) -> AuthSnapshot {
        let op = self.begin_op();
        let mut token = None;
        self.commit(&op, |inner, snapshot| {
            let unchecked = inner.unchecked.take();
            token = inner.token.take().or(unchecked);
            inner.mfa_ticket = None;
            inner.login_instance_id = None;
            set_kind(snapshot, AuthKind::LoggedOut, None);
            snapshot.user = None;
            snapshot.session_persisted = false;
        });
        // Both run to completion even when the caller stops waiting for this logout.
        let forget = tokio::spawn(self.forget(op.generation, true));
        let http = Arc::clone(&self.http);
        let revoke = tokio::spawn(async move {
            match token {
                Some(token) => revoke(&http, &token).await,
                None => true,
            }
        });
        let (forgotten, revoked) = tokio::join!(forget, revoke);
        let forgotten = matches!(forgotten, Ok(Ok(())));
        let revoked = revoked.unwrap_or(false);
        if !forgotten || !revoked {
            self.commit(&op, |_, snapshot| {
                if !forgotten {
                    snapshot.failure = Some(AuthFailure::CredentialStore);
                }
                snapshot.revoke_failed = !revoked;
            });
        }
        self.snapshot()
    }

    /// [`Self::invalidate`] only if `token` is still the active one (a later login wins).
    pub fn invalidate_if_current(&self, token: &SecretString) {
        let current = self
            .lock()
            .token
            .as_ref()
            .is_some_and(|active| active.expose_secret() == token.expose_secret());
        if current {
            self.invalidate();
        }
    }

    /// Drop a session Discord rejected (HTTP 401 / gateway 4004).
    pub fn invalidate(&self) {
        let op = self.begin_op();
        self.commit(&op, |inner, snapshot| {
            inner.token = None;
            inner.mfa_ticket = None;
            set_kind(
                snapshot,
                AuthKind::LoggedOut,
                Some(AuthFailure::SessionExpired),
            );
            snapshot.user = None;
            snapshot.session_persisted = false;
        });
        // Discord already rejects this token, so a failed delete leaves nothing usable.
        tokio::spawn(self.forget(op.generation, true));
    }

    /// Choose whether future (and the current) sessions are kept in the credential store.
    pub async fn set_remember_session(&self, remember: bool) -> AuthSnapshot {
        let (generation, token) = {
            let mut inner = self.lock();
            inner.remember = remember;
            (inner.generation, inner.token.clone())
        };
        let (persisted, failed) = match (remember, token) {
            (true, Some(token)) => (self.save_stored(generation, token).await, false),
            (true, None) => (false, false),
            (false, _) => {
                let failed = self.forget(generation, false).await.is_err();
                (failed, failed) // the token is still stored when it cannot be deleted
            }
        };
        self.state.send_modify(|snapshot| {
            snapshot.session_persisted = persisted && snapshot.kind == AuthKind::Authenticated;
            if failed {
                snapshot.failure = Some(AuthFailure::CredentialStore);
            }
            snapshot.version += 1;
        });
        self.snapshot()
    }

    /// Check a new or stored token with Discord and enter the authenticated state.
    pub(super) async fn accept(&self, op: &Op, token: SecretString, save: bool) {
        let response = tokio::select! {
            _ = op.cancel.cancelled() => return,
            response = self.http.send(Method::GET, "/users/@me", Some(&token), &[], None) => response,
        };
        let user: User = match response.and_then(|body| {
            serde_json::from_value(body).map_err(|error| EngineError::Protocol(error.to_string()))
        }) {
            Ok(user) => user,
            Err(EngineError::Unauthorized) => {
                if !save {
                    // The rejected token is useless, so a failed delete is not reported.
                    let _ = self.forget(op.generation, true).await;
                }
                self.publish(
                    op,
                    AuthKind::WaitingForCredentials,
                    Some(AuthFailure::SessionExpired),
                );
                return;
            }
            Err(_) => {
                self.commit(op, |inner, snapshot| {
                    inner.unchecked = Some(token);
                    set_kind(snapshot, AuthKind::Failed, Some(AuthFailure::Network));
                });
                return;
            }
        };
        let persisted = !save || self.save_stored(op.generation, token.clone()).await;
        self.commit(op, |inner, snapshot| {
            inner.token = Some(token);
            inner.unchecked = None;
            inner.mfa_ticket = None;
            inner.login_instance_id = None;
            set_kind(snapshot, AuthKind::Authenticated, None);
            snapshot.user = Some(user);
            snapshot.session_persisted = persisted && inner.remember;
        });
    }

    /// Store `token` unless the session of `generation` ended or must not be remembered.
    /// Returns whether it was stored.
    async fn save_stored(&self, generation: u64, token: SecretString) -> bool {
        let mut turn = Arc::clone(&self.store_turn).lock_owned().await;
        {
            let inner = self.lock();
            if inner.generation != generation || !inner.remember {
                return false;
            }
        }
        let store = Arc::clone(&self.store);
        // The turn moves into the task: if this future is dropped, the save still finishes
        // before anything else touches the store.
        tokio::task::spawn_blocking(move || {
            *turn = generation;
            store.save(&token).is_ok()
        })
        .await
        .unwrap_or(false)
    }

    /// Delete the token stored by `generation` or earlier, keeping one a newer login saved.
    /// With `end_session` the account's other local data goes too.
    fn forget(
        &self,
        generation: u64,
        end_session: bool,
    ) -> impl Future<Output = Result<()>> + Send + use<> {
        let turn = Arc::clone(&self.store_turn);
        let store = Arc::clone(&self.store);
        let cleanup = self.cleanup.clone().filter(|_| end_session);
        async move {
            let turn = turn.lock_owned().await;
            tokio::task::spawn_blocking(move || {
                let deleted = if *turn > generation {
                    Ok(())
                } else {
                    store.delete()
                };
                let cleaned = cleanup.map_or(Ok(()), |cleanup| cleanup());
                deleted
                    .and(cleaned.map_err(|error| EngineError::CredentialStore(error.to_string())))
            })
            .await
            .unwrap_or_else(|error| Err(EngineError::CredentialStore(error.to_string())))
        }
    }
}

/// End the session on Discord's side, so a copy of the token stops working too.
async fn revoke(http: &DiscordHttp, token: &SecretString) -> bool {
    let body = json!({"provider": null, "voip_provider": null});
    let request = http.send(Method::POST, "/auth/logout", Some(token), &[], Some(&body));
    matches!(
        tokio::time::timeout(REVOKE_TIMEOUT, request).await,
        // 401: the token was revoked already.
        Ok(Ok(_) | Err(EngineError::Unauthorized))
    )
}
