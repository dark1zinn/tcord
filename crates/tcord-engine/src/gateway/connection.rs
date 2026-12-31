//! One socket: hello, heartbeats, commands and frames until it ends.

use std::collections::VecDeque;
use std::sync::MutexGuard;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use secrecy::ExposeSecret;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::time::{Instant, MissedTickBehavior, interval_at, timeout};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

use super::codec::{Envelope, Inflater};
use super::supervisor::{Runner, random_fraction};
use super::{CAPABILITIES, Command, MemberWatch, Subscribed};
use crate::error::{EngineError, Result};
use crate::identity;
use crate::limits::heartbeat_interval;

/// One attempt to open the socket.
const SOCKET_TIMEOUT: Duration = Duration::from_secs(15);
/// A write that takes longer means the connection is dead.
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// Most members a search returns.
const MEMBERS_FOUND: u32 = 25;
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

pub(super) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Why a single connection ended.
#[derive(Debug)]
pub(super) enum Outcome {
    Stopped,
    Resume,
    Reidentify,
    AuthFailed,
    Fatal,
}

impl Runner {
    pub(super) async fn connect(&self) -> Result<Socket> {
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

    pub(super) async fn drive(&mut self, mut socket: Socket, failures: &mut u32) -> Outcome {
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
                        let request = subscription([&guild_id], None);
                        if self.send(&mut socket, 37, request).await.is_err() {
                            return Outcome::Resume;
                        }
                    }
                    Command::WatchMembers(guild_id) => {
                        let watch = self.subscribed().members.clone();
                        let watch = watch.filter(|watch| watch.guild_id == guild_id);
                        let nobody = MemberWatch {
                            guild_id: guild_id.clone(),
                            channel_id: String::new(),
                            ranges: Vec::new(),
                        };
                        let request = subscription([&guild_id], Some(&watch.unwrap_or(nobody)));
                        if self.send(&mut socket, 37, request).await.is_err() {
                            return Outcome::Resume;
                        }
                    }
                    Command::SearchMembers { guild_id, query } => {
                        let request = json!({
                            "guild_id": [guild_id],
                            "query": query,
                            "limit": MEMBERS_FOUND,
                            "presences": false,
                        });
                        // Not repeated after a failure: by then something else was typed.
                        if self.send(&mut socket, 8, request).await.is_err() {
                            return Outcome::Resume;
                        }
                    }
                    Command::RequestPresence { guild_id, user_id } => {
                        let request = json!({
                            "guild_id": [guild_id],
                            "user_ids": [user_id],
                            "presences": true,
                        });
                        // Not repeated after a failure: opening the profile again asks again.
                        if self.send(&mut socket, 8, request).await.is_err() {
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

    fn subscribed(&self) -> MutexGuard<'_, Subscribed> {
        self.subscriptions.lock().expect("subscriptions poisoned")
    }

    /// Discord accepted the connection: ask again for what the previous one was asked for.
    pub(super) async fn accepted(&mut self, socket: &mut Socket) {
        self.live = true;
        let request = {
            let subscribed = self.subscribed();
            let guilds = &subscribed.guilds;
            (!guilds.is_empty()).then(|| subscription(guilds, subscribed.members.as_ref()))
        };
        // A failed send shows up as a dead socket right after.
        if let Some(request) = request {
            let _ = self.send(socket, 37, request).await;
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

/// `watch` is left out while no list of members was ever asked for.
fn subscription<'a>(
    guilds: impl IntoIterator<Item = &'a String>,
    watch: Option<&MemberWatch>,
) -> Value {
    let entries: serde_json::Map<String, Value> = guilds
        .into_iter()
        .map(|id| {
            let mut entry = json!({"typing": true, "threads": true, "activities": false});
            if let Some(watch) = watch.filter(|watch| watch.guild_id == *id) {
                let mut channels = serde_json::Map::new();
                if !watch.ranges.is_empty() {
                    channels.insert(watch.channel_id.clone(), json!(watch.ranges));
                    entry["activities"] = json!(true);
                }
                entry["channels"] = Value::Object(channels);
            }
            (id.clone(), entry)
        })
        .collect();
    json!({"subscriptions": entries})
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

/// Member requests (op 8) waiting for the socket, in chunks Discord accepts.
#[derive(Default)]
pub(super) struct MemberRequests {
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
