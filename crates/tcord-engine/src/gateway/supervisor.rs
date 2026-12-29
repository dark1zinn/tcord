//! Keeps a connection running: connects, waits, resumes or starts over.

use std::sync::Arc;
use std::time::Duration;

use secrecy::SecretString;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Instant, sleep};
use tokio_util::sync::CancellationToken;

use super::connection::{MemberRequests, Outcome};
use super::event::{ConnectionStatus, GatewayEvent, Ready};
use super::outbox::Outbox;
use super::{Command, GatewayConfig, Subscriptions};
use crate::auth::{AuthController, AuthKind};
use crate::error::{EngineError, Result};

const MAX_BACKOFF_STEPS: u32 = 6;

/// Everything one gateway connection needs, across reconnects.
pub(super) struct Runner {
    pub(super) config: GatewayConfig,
    pub(super) auth: Arc<AuthController>,
    pub(super) token: SecretString,
    pub(super) events: Arc<Outbox<GatewayEvent>>,
    pub(super) commands: mpsc::UnboundedReceiver<Command>,
    pub(super) cancel: CancellationToken,
    pub(super) ready: Option<oneshot::Sender<Result<Ready>>>,
    pub(super) session_id: Option<String>,
    /// The signed-in user, to pick our own entries out of membership updates.
    pub(super) user_id: Option<String>,
    pub(super) resume_url: Option<String>,
    pub(super) seq: Option<u64>,
    pub(super) subscriptions: Subscriptions,
    /// Discord accepted this connection (READY or RESUMED), so commands may be sent.
    pub(super) live: bool,
    pub(super) last_identify: Option<Instant>,
    pub(super) members: MemberRequests,
}

impl Drop for Runner {
    fn drop(&mut self) {
        self.events.close();
    }
}

impl Runner {
    pub(super) async fn run(mut self) {
        // The session ending stops the connection wherever it is, also while it waits to retry.
        let mut auth = self.auth.subscribe();
        let cancel = self.cancel.clone();
        let session_ended = async move {
            let _ = auth
                .wait_for(|snapshot| snapshot.kind != AuthKind::Authenticated)
                .await;
            cancel.cancel();
            std::future::pending::<()>().await;
        };
        tokio::select! {
            _ = self.run_until_cancelled() => {}
            _ = session_ended => {}
        }
    }

    async fn run_until_cancelled(&mut self) {
        let mut failures: u32 = 0;
        loop {
            let resuming = self.session_id.is_some();
            self.status(
                if resuming {
                    ConnectionStatus::Resuming
                } else {
                    ConnectionStatus::Connecting
                },
                None,
            );
            let outcome = match self.connect().await {
                Ok(socket) => self.drive(socket, &mut failures).await,
                Err(error) => {
                    tracing::warn!(%error, "gateway connection failed");
                    Outcome::Resume
                }
            };
            tracing::debug!(?outcome, "gateway connection ended");
            match outcome {
                Outcome::Stopped => break,
                Outcome::Fatal => {
                    self.fail_ready(EngineError::Network("gateway rejected the session".into()));
                    self.status(ConnectionStatus::Disconnected, None);
                    break;
                }
                Outcome::AuthFailed => {
                    self.fail_ready(EngineError::Unauthorized);
                    self.auth.invalidate_if_current(&self.token);
                    self.events.push_essential(GatewayEvent::SessionInvalidated);
                    break;
                }
                Outcome::Reidentify => {
                    self.session_id = None;
                    self.seq = None;
                    self.resume_url = None;
                }
                Outcome::Resume => {}
            }
            if self.cancel.is_cancelled() {
                break;
            }
            failures += 1;
            let delay = self.backoff(failures);
            self.status(ConnectionStatus::Reconnecting, Some(delay.as_secs_f64()));
            if self.pause(delay).await.is_err() {
                break;
            }
        }
        self.fail_ready(EngineError::Cancelled);
    }

    fn fail_ready(&mut self, error: EngineError) {
        if let Some(ready) = self.ready.take() {
            let _ = ready.send(Err(error));
        }
    }

    /// Sleep, unless the connection is cancelled first.
    pub(super) async fn pause(&self, duration: Duration) -> Result<()> {
        tokio::select! {
            _ = self.cancel.cancelled() => Err(EngineError::Cancelled),
            _ = sleep(duration) => Ok(()),
        }
    }

    fn backoff(&self, failures: u32) -> Duration {
        let steps = failures.saturating_sub(1).min(MAX_BACKOFF_STEPS);
        let delay = self.config.reconnect_base * 2u32.pow(steps);
        let cap = self.config.reconnect_base * 60;
        delay.min(cap) + self.config.reconnect_base.mul_f64(random_fraction())
    }

    pub(super) fn status(&self, status: ConnectionStatus, retry_in: Option<f64>) {
        tracing::info!(status = status.as_str(), retry_in, "gateway");
        let event = GatewayEvent::Status { status, retry_in };
        if status == ConnectionStatus::Disconnected {
            self.events.push_essential(event); // the last word; no fresh READY follows
        } else {
            self.events.push(event);
        }
    }
}

pub(super) fn random_fraction() -> f64 {
    let mut bytes = [0u8; 8];
    if getrandom::fill(&mut bytes).is_err() {
        return 0.5;
    }
    (u64::from_le_bytes(bytes) % 1_000_000) as f64 / 1_000_000.0
}
