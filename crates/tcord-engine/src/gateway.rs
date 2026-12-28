//! Discord user gateway: zlib-stream transport, heartbeats, identify/resume and the
//! dispatch events needed for text chat.
//!
//! Reference: <https://docs.discord.food/gateway/using-gateway>.

use std::collections::{BTreeSet, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use flate2::{Decompress, FlushDecompress, Status};
use futures_util::{SinkExt, StreamExt};
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Instant, MissedTickBehavior, interval_at, sleep, timeout};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};
use tokio_util::sync::CancellationToken;

use crate::auth::AuthController;
use crate::discord::{Channel, Guild, Member, Message, Role};
use crate::error::{EngineError, Result};
use crate::identity;
use crate::limits::{checked_url, heartbeat_interval, resume_allowed};
use crate::models::{AuthKind, User};
use crate::outbox::{Next, Outbox};

pub const DEFAULT_GATEWAY_URL: &str =
    "wss://gateway.discord.gg/?v=9&encoding=json&compress=zlib-stream";

/// LAZY_USER_NOTES | NO_AFFINE_USER_IDS | VERSIONED_READ_STATES | DEDUPE_USER_OBJECTS |
/// CLIENT_STATE_V2.
const CAPABILITIES: u64 = 1 | 1 << 1 | 1 << 2 | 1 << 4 | 1 << 10;
/// Events kept for an interface that does not read them. See [`GatewayHandle::next_event`].
const EVENT_BUFFER: usize = 4096;
const MAX_BACKOFF_STEPS: u32 = 6;
const ZLIB_SUFFIX: [u8; 4] = [0, 0, 0xff, 0xff];
/// Largest gateway message accepted, compressed and decompressed. READY for a very large
/// account is a few megabytes.
const MAX_COMPRESSED_BYTES: usize = 16 * 1024 * 1024;
const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
/// One attempt to open the socket.
const SOCKET_TIMEOUT: Duration = Duration::from_secs(15);
/// A write that takes longer means the connection is dead.
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Clone, Debug, PartialEq)]
pub struct ReadState {
    pub channel_id: String,
    pub last_message_id: Option<String>,
    pub mention_count: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Ready {
    pub user: User,
    pub guilds: Vec<Guild>,
    pub private_channels: Vec<Channel>,
    pub read_states: Vec<ReadState>,
    pub users: Vec<User>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectionStatus {
    Connecting,
    Connected,
    Resuming,
    Reconnecting,
    Disconnected,
}

impl ConnectionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Connecting => "connecting",
            Self::Connected => "connected",
            Self::Resuming => "resuming",
            Self::Reconnecting => "reconnecting",
            Self::Disconnected => "disconnected",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum GatewayEvent {
    Ready(Box<Ready>),
    MessageCreate(Box<Message>),
    MessageUpdate(Box<Message>),
    MessageDelete {
        id: String,
        channel_id: String,
        guild_id: Option<String>,
    },
    TypingStart {
        channel_id: String,
        guild_id: Option<String>,
        user_id: String,
        timestamp: i64,
    },
    MessageAck {
        channel_id: String,
        message_id: String,
        mention_count: Option<u32>,
    },
    ChannelUpsert(Box<Channel>),
    ChannelDelete {
        id: String,
        guild_id: Option<String>,
    },
    GuildUpsert(Box<Guild>),
    GuildDelete {
        id: String,
        unavailable: bool,
    },
    Status {
        status: ConnectionStatus,
        retry_in: Option<f64>,
    },
    SessionInvalidated,
    ThreadUpsert(Box<Channel>),
    ThreadDelete {
        id: String,
        guild_id: Option<String>,
        parent_id: Option<String>,
    },
    /// The signed-in user joined (`true`) or left (`false`) a thread.
    ThreadMembership {
        thread_id: String,
        guild_id: Option<String>,
        joined: bool,
    },
    /// Replaces the known active threads of the listed parents (or the whole guild).
    ThreadListSync {
        guild_id: String,
        channel_ids: Option<Vec<String>>,
        threads: Vec<Channel>,
    },
    /// Members from GUILD_MEMBER_ADD/UPDATE and GUILD_MEMBERS_CHUNK.
    Members {
        guild_id: String,
        members: Vec<Member>,
    },
    RoleUpsert {
        guild_id: String,
        role: Role,
    },
    RoleDelete {
        guild_id: String,
        role_id: String,
    },
}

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

/// Guilds whose live events were asked for. Every new connection asks for them again.
pub type Subscriptions = Arc<Mutex<BTreeSet<String>>>;

enum Command {
    Subscribe(String),
    RequestMembers {
        guild_id: String,
        user_ids: Vec<String>,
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

    /// Ask for the members of `user_ids` (op 8); they arrive as [`GatewayEvent::Members`].
    pub fn request_members(&self, guild_id: String, user_ids: Vec<String>) {
        if !user_ids.is_empty() {
            let _ = self
                .commands
                .send(Command::RequestMembers { guild_id, user_ids });
        }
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

/// Why a single connection ended.
enum Outcome {
    Stopped,
    Resume,
    Reidentify,
    AuthFailed,
    Fatal,
}

struct Runner {
    config: GatewayConfig,
    auth: Arc<AuthController>,
    token: SecretString,
    events: Arc<Outbox<GatewayEvent>>,
    commands: mpsc::UnboundedReceiver<Command>,
    cancel: CancellationToken,
    ready: Option<oneshot::Sender<Result<Ready>>>,
    session_id: Option<String>,
    /// The signed-in user, to pick our own entries out of membership updates.
    user_id: Option<String>,
    resume_url: Option<String>,
    seq: Option<u64>,
    subscriptions: Subscriptions,
    /// Discord accepted this connection (READY or RESUMED), so commands may be sent.
    live: bool,
    last_identify: Option<Instant>,
    members: MemberRequests,
}

impl Drop for Runner {
    fn drop(&mut self) {
        self.events.close();
    }
}

impl Runner {
    async fn run(mut self) {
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
                Err(_) => Outcome::Resume,
            };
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
    async fn pause(&self, duration: Duration) -> Result<()> {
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

    fn status(&self, status: ConnectionStatus, retry_in: Option<f64>) {
        let event = GatewayEvent::Status { status, retry_in };
        if status == ConnectionStatus::Disconnected {
            self.events.push_essential(event); // the last word; no fresh READY follows
        } else {
            self.events.push(event);
        }
    }

    async fn connect(&self) -> Result<Socket> {
        let url = match &self.resume_url {
            Some(resume) if self.session_id.is_some() => with_query(resume, &self.config.url),
            _ => self.config.url.clone(),
        };
        let connecting = timeout(SOCKET_TIMEOUT, connect_async(url.as_str()));
        let (socket, _) = tokio::select! {
            _ = self.cancel.cancelled() => return Err(EngineError::Cancelled),
            connected = connecting => connected,
        }
        .map_err(|_| EngineError::Network("gateway connect timed out".into()))?
        .map_err(|error| EngineError::Network(error.to_string()))?;
        Ok(socket)
    }

    async fn drive(&mut self, mut socket: Socket, failures: &mut u32) -> Outcome {
        let mut inflater = Inflater::new();
        let mut heartbeat: Option<tokio::time::Interval> = None;
        let mut acked = true;
        self.live = false;
        loop {
            let tick = async {
                match heartbeat.as_mut() {
                    Some(interval) => {
                        interval.tick().await;
                    }
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                _ = self.cancel.cancelled() => {
                    close(&mut socket, 1000).await;
                    return Outcome::Stopped;
                }
                _ = tick => {
                    if !acked {
                        close(&mut socket, 4000).await;
                        return Outcome::Resume;
                    }
                    acked = false;
                    if self.send(&mut socket, 1, json!(self.seq)).await.is_err() {
                        return Outcome::Resume;
                    }
                }
                // Discord closes a connection that sends anything before it is accepted, so
                // commands stay queued until then.
                Some(command) = self.commands.recv(), if self.live => match command {
                    Command::Subscribe(guild_id) => {
                        if self.send(&mut socket, 37, subscription(&[guild_id])).await.is_err() {
                            return Outcome::Resume;
                        }
                    }
                    Command::RequestMembers { guild_id, user_ids } => {
                        self.members.push(guild_id, user_ids);
                        if self.flush_member_requests(&mut socket).await.is_err() {
                            return Outcome::Resume;  // retried after reconnecting
                        }
                    }
                    Command::Reidentify => {
                        close(&mut socket, 4000).await;
                        return Outcome::Reidentify;
                    }
                },
                frame = socket.next() => {
                    let text = match frame {
                        Some(Ok(WsMessage::Text(text))) => text,
                        Some(Ok(WsMessage::Binary(data))) => match inflater.push(&data) {
                            Ok(Some(text)) => text.into(),
                            Ok(None) => continue,
                            Err(_) => return Outcome::Reidentify,
                        },
                        Some(Ok(WsMessage::Close(frame))) => {
                            return close_outcome(frame.map(|frame| u16::from(frame.code)));
                        }
                        Some(Ok(_)) => continue,
                        Some(Err(_)) | None => return Outcome::Resume,
                    };
                    let Ok(envelope) = serde_json::from_str::<Envelope>(&text) else {
                        continue;
                    };
                    match envelope.op {
                        0 => {
                            if let Some(seq) = envelope.s {
                                self.seq = Some(seq);
                            }
                            if let Some(outcome) = self
                                .dispatch(&mut socket, envelope.t, envelope.d, failures)
                                .await
                            {
                                return outcome;
                            }
                        }
                        1 => {
                            if self.send(&mut socket, 1, json!(self.seq)).await.is_err() {
                                return Outcome::Resume;
                            }
                        }
                        7 => {
                            close(&mut socket, 4000).await;
                            return Outcome::Resume;
                        }
                        9 => {
                            let resumable = envelope
                                .d
                                .and_then(|d| serde_json::from_str::<bool>(d.get()).ok())
                                .unwrap_or(false);
                            close(&mut socket, 4000).await;
                            if resumable {
                                return Outcome::Resume;
                            }
                            let wait = self.config.reconnect_base.mul_f64(1.0 + 4.0 * random_fraction());
                            let _ = self.pause(wait).await;
                            return Outcome::Reidentify;
                        }
                        10 => {
                            let interval_ms = envelope
                                .d
                                .and_then(|d| serde_json::from_str::<Value>(d.get()).ok())
                                .and_then(|d| d.get("heartbeat_interval").and_then(Value::as_u64))
                                .unwrap_or(41_250);
                            let period = heartbeat_interval(interval_ms);
                            let mut interval =
                                interval_at(Instant::now() + period.mul_f64(random_fraction()), period);
                            interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
                            heartbeat = Some(interval);
                            if self.hello(&mut socket).await.is_err() {
                                return Outcome::Resume;
                            }
                        }
                        11 => acked = true,
                        _ => {}
                    }
                }
            }
        }
    }

    async fn hello(&mut self, socket: &mut Socket) -> Result<()> {
        if let (Some(session_id), Some(seq)) = (&self.session_id, self.seq) {
            let payload = json!({
                "token": self.token.expose_secret(),
                "session_id": session_id,
                "seq": seq,
            });
            return self.send(socket, 6, payload).await;
        }
        let pacing = self.config.reconnect_base * 5;
        if let Some(last) = self.last_identify {
            let since = last.elapsed();
            if since < pacing {
                self.pause(pacing - since).await?;
            }
        }
        self.last_identify = Some(Instant::now());
        let payload = json!({
            "token": self.token.expose_secret(),
            "capabilities": CAPABILITIES,
            "properties": identity::super_properties(&self.config.locale),
            "presence": {"status": "unknown", "since": 0, "activities": [], "afk": false},
            "compress": false,
            "client_state": {"guild_versions": {}},
        });
        self.send(socket, 2, payload).await
    }

    async fn send(&self, socket: &mut Socket, op: u8, d: Value) -> Result<()> {
        send(socket, op, d).await
    }

    /// Discord accepted the connection: ask again for what the previous one was asked for.
    async fn accepted(&mut self, socket: &mut Socket) {
        self.live = true;
        let guilds: Vec<String> = match self.subscriptions.lock() {
            Ok(guilds) => guilds.iter().cloned().collect(),
            Err(_) => Vec::new(),
        };
        // A failed send shows up as a dead socket right after.
        if !guilds.is_empty() {
            let _ = self.send(socket, 37, subscription(&guilds)).await;
        }
        let _ = self.flush_member_requests(socket).await;
    }

    /// Send member requests queued while the socket was down or that failed before.
    async fn flush_member_requests(&mut self, socket: &mut Socket) -> Result<()> {
        while let Some(payload) = self.members.next() {
            send(socket, 8, payload).await?;
            self.members.sent();
        }
        Ok(())
    }

    fn emit(&self, event: GatewayEvent) {
        self.events.push(event);
    }

    /// Handle a dispatch. Returns an outcome only when the connection must end.
    async fn dispatch(
        &mut self,
        socket: &mut Socket,
        kind: Option<&str>,
        data: Option<&RawValue>,
        failures: &mut u32,
    ) -> Option<Outcome> {
        let (Some(kind), Some(data)) = (kind, data) else {
            return None;
        };
        let parse = || serde_json::from_str::<Value>(data.get()).ok();
        match kind {
            "READY" => {
                let value = parse()?;
                let Ok(ready) = parse_ready(&value) else {
                    return Some(Outcome::Reidentify);
                };
                self.user_id = Some(ready.user.id.clone());
                self.session_id = value
                    .get("session_id")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                self.resume_url = value
                    .get("resume_gateway_url")
                    .and_then(Value::as_str)
                    .filter(|resume| resume_allowed(resume, &self.config.url))
                    .map(str::to_owned);
                *failures = 0;
                self.status(ConnectionStatus::Connected, None);
                self.accepted(socket).await;
                match self.ready.take() {
                    Some(first) => {
                        let _ = first.send(Ok(ready));
                    }
                    None => self.emit(GatewayEvent::Ready(Box::new(ready))),
                }
            }
            "RESUMED" => {
                *failures = 0;
                self.status(ConnectionStatus::Connected, None);
                self.accepted(socket).await;
            }
            "MESSAGE_CREATE" => {
                if let Ok(message) = Message::from_value(&parse()?) {
                    self.emit(GatewayEvent::MessageCreate(Box::new(message)));
                }
            }
            "MESSAGE_UPDATE" => {
                let value = parse()?;
                if value.get("author").is_some()
                    && value.get("content").is_some()
                    && let Ok(message) = Message::from_value(&value)
                {
                    self.emit(GatewayEvent::MessageUpdate(Box::new(message)));
                }
            }
            "MESSAGE_DELETE" => {
                let value = parse()?;
                if let (Some(id), Some(channel_id)) =
                    (text(&value, "id"), text(&value, "channel_id"))
                {
                    self.emit(GatewayEvent::MessageDelete {
                        id,
                        channel_id,
                        guild_id: text(&value, "guild_id"),
                    });
                }
            }
            "MESSAGE_DELETE_BULK" => {
                let value = parse()?;
                let channel_id = text(&value, "channel_id")?;
                let guild_id = text(&value, "guild_id");
                let ids: Vec<String> = value
                    .get("ids")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|id| id.as_str().map(str::to_owned))
                    .collect();
                for id in ids {
                    self.emit(GatewayEvent::MessageDelete {
                        id,
                        channel_id: channel_id.clone(),
                        guild_id: guild_id.clone(),
                    });
                }
            }
            "TYPING_START" => {
                let value = parse()?;
                self.emit(GatewayEvent::TypingStart {
                    channel_id: text(&value, "channel_id")?,
                    guild_id: text(&value, "guild_id"),
                    user_id: text(&value, "user_id")?,
                    timestamp: value.get("timestamp").and_then(Value::as_i64).unwrap_or(0),
                });
            }
            "MESSAGE_ACK" => {
                let value = parse()?;
                self.emit(GatewayEvent::MessageAck {
                    channel_id: text(&value, "channel_id")?,
                    message_id: text(&value, "message_id")?,
                    mention_count: value
                        .get("mention_count")
                        .and_then(Value::as_u64)
                        .map(|count| count as u32),
                });
            }
            "CHANNEL_CREATE" | "CHANNEL_UPDATE" => {
                if let Ok(channel) = Channel::from_value(&parse()?, None, &[]) {
                    self.emit(GatewayEvent::ChannelUpsert(Box::new(channel)));
                }
            }
            "CHANNEL_DELETE" => {
                let value = parse()?;
                self.emit(GatewayEvent::ChannelDelete {
                    id: text(&value, "id")?,
                    guild_id: text(&value, "guild_id"),
                });
            }
            "GUILD_CREATE" | "GUILD_UPDATE" => {
                let me = self.auth.snapshot().user.map(|user| user.id);
                if let Ok(guild) = Guild::parse(&parse()?, me.as_deref()) {
                    self.emit(GatewayEvent::GuildUpsert(Box::new(guild)));
                }
            }
            "GUILD_DELETE" => {
                let value = parse()?;
                self.emit(GatewayEvent::GuildDelete {
                    id: text(&value, "id")?,
                    unavailable: value
                        .get("unavailable")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                });
            }
            "THREAD_CREATE" | "THREAD_UPDATE" => {
                if let Ok(thread) = Channel::from_value(&parse()?, None, &[]) {
                    self.emit(GatewayEvent::ThreadUpsert(Box::new(thread)));
                }
            }
            "THREAD_DELETE" => {
                let value = parse()?;
                self.emit(GatewayEvent::ThreadDelete {
                    id: text(&value, "id")?,
                    guild_id: text(&value, "guild_id"),
                    parent_id: text(&value, "parent_id"),
                });
            }
            "THREAD_LIST_SYNC" => {
                let value = parse()?;
                let guild_id = text(&value, "guild_id")?;
                let channel_ids = value
                    .get("channel_ids")
                    .and_then(Value::as_array)
                    .map(|ids| {
                        ids.iter()
                            .filter_map(|id| id.as_str().map(str::to_owned))
                            .collect()
                    });
                // `members` lists the signed-in user's thread memberships separately.
                let joined: HashSet<&str> = value
                    .get("members")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|member| member.get("id").and_then(Value::as_str))
                    .collect();
                let threads = value
                    .get("threads")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|thread| Channel::from_value(thread, Some(&guild_id), &[]).ok())
                    .map(|mut thread| {
                        thread.joined |= joined.contains(thread.id.as_str());
                        thread
                    })
                    .collect();
                self.emit(GatewayEvent::ThreadListSync {
                    guild_id,
                    channel_ids,
                    threads,
                });
            }
            "THREAD_MEMBER_UPDATE" => {
                // Always about the signed-in user (e.g. after joining or unarchiving).
                let value = parse()?;
                self.emit(GatewayEvent::ThreadMembership {
                    thread_id: text(&value, "id")?,
                    guild_id: text(&value, "guild_id"),
                    joined: true,
                });
            }
            "THREAD_MEMBERS_UPDATE" => {
                let value = parse()?;
                let me = self.user_id.as_deref()?;
                let added = value
                    .get("added_members")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .any(|member| member.get("user_id").and_then(Value::as_str) == Some(me));
                let removed = value
                    .get("removed_member_ids")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .any(|id| id.as_str() == Some(me));
                if added || removed {
                    self.emit(GatewayEvent::ThreadMembership {
                        thread_id: text(&value, "id")?,
                        guild_id: text(&value, "guild_id"),
                        joined: added,
                    });
                }
            }
            "GUILD_MEMBER_ADD" | "GUILD_MEMBER_UPDATE" => {
                let value = parse()?;
                if let (Some(guild_id), Some(member)) =
                    (text(&value, "guild_id"), Member::from_value(&value))
                {
                    self.emit(GatewayEvent::Members {
                        guild_id,
                        members: vec![member],
                    });
                }
            }
            "GUILD_MEMBERS_CHUNK" => {
                let value = parse()?;
                let guild_id = text(&value, "guild_id")?;
                let members = value
                    .get("members")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Member::from_value)
                    .collect();
                self.emit(GatewayEvent::Members { guild_id, members });
            }
            "GUILD_ROLE_CREATE" | "GUILD_ROLE_UPDATE" => {
                let value = parse()?;
                let guild_id = text(&value, "guild_id")?;
                if let Some(Ok(role)) = value.get("role").map(Role::from_value) {
                    self.emit(GatewayEvent::RoleUpsert { guild_id, role });
                }
            }
            "GUILD_ROLE_DELETE" => {
                let value = parse()?;
                self.emit(GatewayEvent::RoleDelete {
                    guild_id: text(&value, "guild_id")?,
                    role_id: text(&value, "role_id")?,
                });
            }
            _ => {}
        }
        None
    }
}

#[derive(Deserialize)]
struct Envelope<'a> {
    op: u8,
    #[serde(borrow)]
    d: Option<&'a RawValue>,
    s: Option<u64>,
    t: Option<&'a str>,
}

fn close_outcome(code: Option<u16>) -> Outcome {
    match code {
        Some(4004) => Outcome::AuthFailed,
        Some(4007 | 4009) => Outcome::Reidentify,
        Some(4010..=4015) => Outcome::Fatal,
        _ => Outcome::Resume,
    }
}

async fn close(socket: &mut Socket, code: u16) {
    let frame = CloseFrame {
        code: CloseCode::from(code),
        reason: "".into(),
    };
    let _ = timeout(CLOSE_TIMEOUT, socket.close(Some(frame))).await;
}

async fn send(socket: &mut Socket, op: u8, d: Value) -> Result<()> {
    let sending = socket.send(WsMessage::text(json!({"op": op, "d": d}).to_string()));
    timeout(SEND_TIMEOUT, sending)
        .await
        .map_err(|_| EngineError::Network("gateway write timed out".into()))?
        .map_err(|error| EngineError::Network(error.to_string()))
}

fn subscription(guilds: &[String]) -> Value {
    let entries: serde_json::Map<String, Value> = guilds
        .iter()
        .map(|id| {
            (
                id.clone(),
                json!({"typing": true, "threads": true, "activities": false}),
            )
        })
        .collect();
    json!({"subscriptions": entries})
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

/// Append the original query string (`v`, `encoding`, `compress`) to a resume URL.
fn with_query(resume: &str, original: &str) -> String {
    let query = original
        .split_once('?')
        .map(|(_, query)| query)
        .unwrap_or("");
    let base = resume.trim_end_matches('/');
    if query.is_empty() {
        format!("{base}/")
    } else {
        format!("{base}/?{query}")
    }
}

fn random_fraction() -> f64 {
    let mut bytes = [0u8; 8];
    if getrandom::fill(&mut bytes).is_err() {
        return 0.5;
    }
    (u64::from_le_bytes(bytes) % 1_000_000) as f64 / 1_000_000.0
}

/// Parse READY, accepting both deduplicated (capability) and legacy shapes.
pub fn parse_ready(value: &Value) -> Result<Ready> {
    let user = User::from_value(
        value
            .get("user")
            .ok_or_else(|| EngineError::Protocol("READY without user".into()))?,
    )?;
    let users: Vec<User> = value
        .get("users")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|user| User::from_value(user).ok())
        .collect();
    let merged: Vec<&Value> = value
        .get("merged_members")
        .and_then(Value::as_array)
        .map(|lists| lists.iter().collect())
        .unwrap_or_default();
    let guilds = value
        .get("guilds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(index, guild)| {
            let mut guild = Guild::parse(guild, Some(&user.id)).ok()?;
            if guild.me.is_none() {
                // merged_members is aligned with guilds; each entry lists this user's member.
                guild.me = merged
                    .get(index)
                    .and_then(|members| members.as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(Member::from_value)
                    .find(|member| member.user_id == user.id);
            }
            Some(guild)
        })
        .collect();
    let private_channels = value
        .get("private_channels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|channel| Channel::from_value(channel, None, &users).ok())
        .collect();
    let entries = match value.get("read_state") {
        Some(Value::Object(object)) => object.get("entries").and_then(Value::as_array),
        Some(Value::Array(array)) => Some(array),
        _ => None,
    };
    let read_states = entries
        .into_iter()
        .flatten()
        .filter(|entry| {
            entry
                .get("read_state_type")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                == 0
        })
        .filter_map(|entry| {
            Some(ReadState {
                channel_id: text(entry, "id")?,
                last_message_id: text(entry, "last_message_id"),
                mention_count: entry
                    .get("mention_count")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32,
            })
        })
        .collect();
    Ok(Ready {
        user,
        guilds,
        private_channels,
        read_states,
        users,
    })
}

/// Shared zlib context for a `compress=zlib-stream` connection.
struct Inflater {
    zlib: Decompress,
    pending: Vec<u8>,
    output: Vec<u8>,
}

impl Inflater {
    fn new() -> Self {
        Self {
            zlib: Decompress::new(true),
            pending: Vec::new(),
            output: Vec::with_capacity(64 * 1024),
        }
    }

    /// Buffer `data`; once a full message (ending in the zlib flush suffix) is available,
    /// return its decompressed text.
    fn push(&mut self, data: &[u8]) -> Result<Option<String>> {
        if self.pending.len() + data.len() > MAX_COMPRESSED_BYTES {
            return Err(EngineError::Protocol("gateway message too large".into()));
        }
        self.pending.extend_from_slice(data);
        if !self.pending.ends_with(&ZLIB_SUFFIX) {
            return Ok(None);
        }
        self.output.clear();
        let mut offset = 0;
        loop {
            if self.output.capacity() - self.output.len() < 16 * 1024 {
                self.output.reserve(64 * 1024);
            }
            let before = self.zlib.total_in();
            let status = self
                .zlib
                .decompress_vec(
                    &self.pending[offset..],
                    &mut self.output,
                    FlushDecompress::Sync,
                )
                .map_err(|error| EngineError::Protocol(error.to_string()))?;
            if self.output.len() > MAX_MESSAGE_BYTES {
                return Err(EngineError::Protocol("gateway message too large".into()));
            }
            offset += (self.zlib.total_in() - before) as usize;
            let output_full = self.output.len() == self.output.capacity();
            if (offset >= self.pending.len() && !output_full) || status == Status::StreamEnd {
                break;
            }
        }
        self.pending.clear();
        String::from_utf8(std::mem::take(&mut self.output))
            .map(Some)
            .map_err(|error| EngineError::Protocol(error.to_string()))
    }
}

/// Member requests (op 8) waiting for the socket, in chunks Discord accepts.
#[derive(Default)]
struct MemberRequests {
    queue: VecDeque<(String, Vec<String>)>,
}

impl MemberRequests {
    fn push(&mut self, guild_id: String, user_ids: Vec<String>) {
        // Discord caps a by-id request at 100 users.
        for chunk in user_ids.chunks(100) {
            self.queue.push_back((guild_id.clone(), chunk.to_vec()));
        }
    }

    /// The oldest unsent chunk as an op 8 payload; it stays queued until [`Self::sent`].
    fn next(&self) -> Option<Value> {
        self.queue.front().map(|(guild_id, user_ids)| {
            json!({"guild_id": [guild_id], "user_ids": user_ids, "presences": false})
        })
    }

    /// The chunk returned by [`Self::next`] reached the socket.
    fn sent(&mut self) {
        self.queue.pop_front();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tls_is_set_up_without_a_global_provider() {
        // rustls panics here when no crypto provider was chosen at build time.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("wss://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { drop(listener.accept().await) });
        assert!(connect_async(url.as_str()).await.is_err());
        server.await.unwrap();
    }

    #[test]
    fn a_decompression_bomb_is_refused() {
        use flate2::{Compress, Compression, FlushCompress};
        let zeros = vec![b' '; MAX_MESSAGE_BYTES + 1024 * 1024];
        let mut bomb = Vec::with_capacity(1024 * 1024);
        Compress::new(Compression::default(), true)
            .compress_vec(&zeros, &mut bomb, FlushCompress::Sync)
            .unwrap();
        assert!(bomb.len() < 256 * 1024, "{}", bomb.len());
        assert!(Inflater::new().push(&bomb).is_err());
    }

    /// Drain like the runner does, with a socket that fails on the `fail_at`-th send.
    fn flush(requests: &mut MemberRequests, fail_at: Option<usize>) -> Vec<Value> {
        let mut sent = Vec::new();
        while let Some(payload) = requests.next() {
            if fail_at == Some(sent.len()) {
                break;
            }
            sent.push(payload);
            requests.sent();
        }
        sent
    }

    #[test]
    fn failed_member_chunks_stay_queued_and_sent_ones_do_not_repeat() {
        let mut requests = MemberRequests::default();
        requests.push("100".into(), (0..250).map(|id| id.to_string()).collect());
        assert_eq!(flush(&mut requests, Some(1)).len(), 1);
        assert_eq!(requests.queue.len(), 2);

        let resent = flush(&mut requests, None);
        let first_ids: Vec<_> = resent
            .iter()
            .map(|payload| payload["user_ids"][0].as_str().map(str::to_owned))
            .collect();
        assert_eq!(first_ids, [Some("100".to_owned()), Some("200".to_owned())]);
        assert_eq!(resent[0]["guild_id"], json!(["100"]));
        assert!(requests.next().is_none());
    }
}
