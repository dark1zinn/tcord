//! Discord user gateway: zlib-stream transport, heartbeats, identify/resume and the
//! dispatch events needed for text chat.
//!
//! Reference: <https://docs.discord.food/gateway/using-gateway>.

mod codec;
mod connection;
mod dispatch;
mod event;
pub(crate) mod outbox;
mod supervisor;

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::auth::AuthController;
use crate::error::{EngineError, Result};
use crate::limits::checked_url;
use connection::MemberRequests;
use outbox::{Next, Outbox};
use supervisor::Runner;

pub use dispatch::parse_ready;
pub use event::{AppAnswer, ConnectionStatus, GatewayEvent, Preferences, ReadState, Ready};

pub const DEFAULT_GATEWAY_URL: &str =
    "wss://gateway.discord.gg/?v=9&encoding=json&compress=zlib-stream";

/// LAZY_USER_NOTES | NO_AFFINE_USER_IDS | VERSIONED_READ_STATES | DEDUPE_USER_OBJECTS |
/// CLIENT_STATE_V2.
const CAPABILITIES: u64 = 1 | 1 << 1 | 1 << 2 | 1 << 4 | 1 << 10;
/// Events kept for an interface that does not read them. See [`GatewayHandle::next_event`].
const EVENT_BUFFER: usize = 4096;

#[derive(Clone, Debug)]
pub struct GatewayConfig {
    pub url: String,
    pub locale: String,
    /// Base unit for reconnect backoff and identify pacing (1 s in production).
    pub reconnect_base: Duration,
    /// How long [`GatewayHandle::connect`] waits for the first READY, retries included.
    pub ready_timeout: Duration,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            url: DEFAULT_GATEWAY_URL.into(),
            locale: "en-US".into(),
            reconnect_base: Duration::from_secs(1),
            ready_timeout: Duration::from_secs(30),
        }
    }
}

/// What was asked for besides messages. Every new connection asks for it again.
#[derive(Debug, Default)]
pub struct Subscribed {
    /// Guilds whose live events are wanted.
    pub guilds: BTreeSet<String>,
    pub members: Option<MemberWatch>,
}

/// The part of a list of members that is on screen. Discord tells about changes in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MemberWatch {
    pub guild_id: String,
    pub channel_id: String,
    /// First and last rows.
    pub ranges: Vec<(u32, u32)>,
}

pub type Subscriptions = Arc<Mutex<Subscribed>>;

enum Command {
    Subscribe(String),
    /// [`Subscribed::members`] changed for this guild.
    WatchMembers(String),
    RequestMembers {
        guild_id: String,
        user_ids: Vec<String>,
    },
    SearchMembers {
        guild_id: String,
        query: String,
    },
    RequestPresence {
        guild_id: String,
        user_id: String,
    },
    /// Start a new session to get a fresh READY.
    Reidentify,
}

/// A running gateway connection owned by a session.
pub struct GatewayHandle {
    commands: mpsc::UnboundedSender<Command>,
    events: Arc<Outbox<GatewayEvent>>,
    cancel: CancellationToken,
}

impl GatewayHandle {
    /// Connect and wait for the first READY, retrying until [`GatewayConfig::ready_timeout`].
    ///
    /// Cancelling `cancel` ends the connection at any point, as does dropping this future.
    pub async fn connect(
        config: GatewayConfig,
        auth: Arc<AuthController>,
        subscriptions: Subscriptions,
        cancel: CancellationToken,
    ) -> Result<(Self, Ready)> {
        checked_url(&config.url)?;
        let token = auth.token().ok_or(EngineError::Unauthorized)?;
        let events = Arc::new(Outbox::new(EVENT_BUFFER));
        let (commands_tx, commands_rx) = mpsc::unbounded_channel();
        let (ready_tx, ready_rx) = oneshot::channel();
        let ready_timeout = config.ready_timeout;
        let runner = Runner {
            config,
            auth,
            token,
            events: Arc::clone(&events),
            commands: commands_rx,
            cancel: cancel.clone(),
            ready: Some(ready_tx),
            session_id: None,
            user_id: None,
            resume_url: None,
            seq: None,
            subscriptions,
            live: false,
            last_identify: None,
            members: MemberRequests::default(),
        };
        let stop_on_failure = cancel.clone().drop_guard();
        tokio::spawn(runner.run());
        let ready = timeout(ready_timeout, ready_rx)
            .await
            .map_err(|_| EngineError::Network("the gateway did not answer in time".into()))?
            .map_err(|_| EngineError::Network("gateway closed before READY".into()))??;
        stop_on_failure.disarm();
        Ok((
            Self {
                commands: commands_tx,
                events,
                cancel,
            },
            ready,
        ))
    }

    /// Next event, or `None` once the gateway has stopped.
    ///
    /// The connection never waits for its reader. When thousands of events pile up they are
    /// dropped, and the next call asks Discord for a fresh [`GatewayEvent::Ready`] instead.
    pub async fn next_event(&self) -> Option<GatewayEvent> {
        loop {
            match self.events.next().await {
                Next::Item(event) => return Some(event),
                Next::Lagged => drop(self.commands.send(Command::Reidentify)),
                Next::Closed => return None,
            }
        }
    }

    pub fn subscribe_guild(&self, guild_id: String) {
        let _ = self.commands.send(Command::Subscribe(guild_id));
    }

    /// Tell Discord which members of a guild are on screen now, or that none are.
    pub fn watch_members(&self, guild_id: String) {
        let _ = self.commands.send(Command::WatchMembers(guild_id));
    }

    /// Ask for the members of `user_ids` (op 8); they arrive as [`GatewayEvent::Members`].
    pub fn request_members(&self, guild_id: String, user_ids: Vec<String>) {
        if !user_ids.is_empty() {
            let _ = self
                .commands
                .send(Command::RequestMembers { guild_id, user_ids });
        }
    }

    /// Ask for one member with their presence (op 8); they arrive as [`GatewayEvent::Members`].
    pub fn request_presence(&self, guild_id: String, user_id: String) {
        let _ = self
            .commands
            .send(Command::RequestPresence { guild_id, user_id });
    }

    /// Ask for the members whose name starts with `query` (op 8); they arrive as
    /// [`GatewayEvent::Members`].
    pub fn search_members(&self, guild_id: String, query: String) {
        let _ = self
            .commands
            .send(Command::SearchMembers { guild_id, query });
    }

    pub fn disconnect(&self) {
        self.cancel.cancel();
    }
}

impl Drop for GatewayHandle {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}
