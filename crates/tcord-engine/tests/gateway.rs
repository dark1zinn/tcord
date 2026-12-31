//! Gateway lifecycle against an in-process fake gateway speaking zlib-stream.
#![allow(
    clippy::unwrap_used,
    clippy::panic,
    reason = "a failed unwrap is a failed test"
)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use flate2::{Compress, Compression, FlushCompress};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tcord_engine::chat::SendState;
use tcord_engine::gateway::{GatewayEvent, MemberWatch, parse_ready};
use tcord_engine::{
    AuthFailure, AuthKind, Change, Chat, EngineError, Guild, Session, SessionConfig,
};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

#[derive(Clone, Copy, PartialEq)]
enum Script {
    ReadyThenMessage,
    DropThenResume,
    InvalidSession,
    AuthFailed,
    ThreadsMembersRoles,
    /// Drops the first connection, then says hello late on the second.
    SlowHello,
    /// Accepts the socket and never says anything.
    Silent,
    /// Sends more events than the engine keeps, then asks for a heartbeat.
    Flood,
}

#[derive(Default)]
struct Log {
    /// Connections open right now.
    open: usize,
    paths: Vec<String>,
    payloads: Vec<(usize, Value)>,
}

type SharedLog = Arc<Mutex<Log>>;

struct Peer {
    socket: WebSocketStream<TcpStream>,
    zlib: Compress,
    connection: usize,
    log: SharedLog,
}

impl Peer {
    async fn send(&mut self, value: Value) {
        let input = value.to_string().into_bytes();
        let mut output = Vec::with_capacity(input.len() + 64);
        self.zlib
            .compress_vec(&input, &mut output, FlushCompress::Sync)
            .unwrap();
        // Split the frame in two to exercise buffering until the zlib suffix.
        let middle = output.len() / 2;
        self.socket
            .send(Message::binary(output[..middle].to_vec()))
            .await
            .unwrap();
        self.socket
            .send(Message::binary(output[middle..].to_vec()))
            .await
            .unwrap();
    }

    async fn dispatch(&mut self, seq: u64, kind: &str, data: Value) {
        self.send(json!({"op": 0, "s": seq, "t": kind, "d": data}))
            .await;
    }

    /// Next client payload, logged.
    async fn next(&mut self) -> Value {
        let Some(Ok(Message::Text(text))) = self.socket.next().await else {
            panic!("client closed while a payload was expected");
        };
        let value: Value = serde_json::from_str(&text).unwrap();
        self.log
            .lock()
            .unwrap()
            .payloads
            .push((self.connection, value.clone()));
        value
    }

    /// Next client payload with the given opcode (others are logged and skipped).
    async fn expect(&mut self, op: u64) -> Value {
        loop {
            let value = self.next().await;
            if value["op"] == op {
                return value["d"].clone();
            }
        }
    }

    async fn close(&mut self, code: u16) {
        let frame = CloseFrame {
            code: CloseCode::from(code),
            reason: "".into(),
        };
        let _ = self.socket.send(Message::Close(Some(frame))).await;
    }
}

fn ready(url: &str) -> Value {
    json!({
        "v": 9,
        "user": {"id": "1", "username": "me"},
        "users": [{"id": "2", "username": "friend"}],
        "session_id": "S",
        "resume_gateway_url": url,
        "guilds": [{
            "id": "100",
            "properties": {"name": "Guild", "icon": null},
            "channels": [{"id": "101", "type": 0, "name": "general", "position": 0}],
            "roles": []
        }],
        "private_channels": [{"id": "200", "type": 1, "recipient_ids": ["2"], "last_message_id": "5"}],
        "read_state": {"entries": [{"id": "200", "last_message_id": "4", "mention_count": 1}], "partial": false, "version": 1}
    })
}

fn message(id: &str) -> Value {
    json!({
        "id": id, "channel_id": "101", "guild_id": "100",
        "author": {"id": "2", "username": "friend"},
        "content": "hi", "timestamp": "2026-01-01T00:00:00+00:00"
    })
}

async fn serve(stream: TcpStream, connection: usize, script: Script, url: String, log: SharedLog) {
    let path_log = Arc::clone(&log);
    #[allow(clippy::result_large_err, reason = "the callback type is given")]
    let record = move |request: &Request, response: Response| {
        path_log
            .lock()
            .unwrap()
            .paths
            .push(request.uri().to_string());
        Ok(response)
    };
    let socket = tokio_tungstenite::accept_hdr_async(stream, record)
        .await
        .unwrap();
    let mut peer = Peer {
        socket,
        zlib: Compress::new(Compression::default(), true),
        connection,
        log,
    };
    peer.log.lock().unwrap().open += 1;
    if script == Script::Silent {
        while let Some(Ok(_)) = peer.socket.next().await {}
        peer.log.lock().unwrap().open -= 1;
        return;
    }
    if script == Script::SlowHello && connection == 1 {
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    peer.send(json!({"op": 10, "d": {"heartbeat_interval": 45000}}))
        .await;
    match (script, connection) {
        (Script::SlowHello, 1) => {
            // Whatever comes first must be the resume; `expect` would skip other payloads.
            let first = peer.next().await;
            assert_eq!(first["op"], 6, "{first}");
            peer.dispatch(2, "RESUMED", json!({})).await;
        }
        (Script::DropThenResume, 1) => {
            peer.expect(6).await;
            peer.dispatch(2, "RESUMED", json!({})).await;
            peer.dispatch(3, "MESSAGE_CREATE", message("10")).await;
        }
        (Script::InvalidSession, 1) => {
            peer.expect(2).await;
            peer.dispatch(1, "READY", ready(&url)).await;
        }
        _ => {
            peer.expect(2).await;
            peer.dispatch(1, "READY", ready(&url)).await;
            match script {
                Script::ReadyThenMessage => {
                    peer.dispatch(2, "MESSAGE_CREATE", message("10")).await;
                    peer.send(json!({"op": 1, "d": null})).await;
                    // A jittered regular heartbeat may come first; log until the reply.
                    while peer.expect(1).await != json!(2) {}
                }
                Script::DropThenResume | Script::SlowHello => return,
                Script::Silent => unreachable!(),
                Script::Flood if connection == 0 => {
                    for seq in 2..6000 {
                        peer.dispatch(seq, "MESSAGE_CREATE", message(&seq.to_string()))
                            .await;
                    }
                    peer.send(json!({"op": 1, "d": null})).await;
                    while peer.expect(1).await != json!(5999) {}
                }
                Script::Flood => {}
                Script::InvalidSession => {
                    peer.send(json!({"op": 9, "d": false})).await;
                }
                Script::AuthFailed => peer.close(4004).await,
                Script::ThreadsMembersRoles => {
                    peer.dispatch(
                        2,
                        "THREAD_CREATE",
                        json!({
                            "id": "300", "type": 11, "guild_id": "100", "parent_id": "101",
                            "name": "topic", "owner_id": "2", "message_count": 3,
                            "thread_metadata": {"archived": false, "locked": true}
                        }),
                    )
                    .await;
                    let request = peer.expect(8).await;
                    let members: Vec<Value> = request["user_ids"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|id| json!({"user": {"id": id}, "roles": ["7"], "nick": "Nick"}))
                        .collect();
                    peer.dispatch(
                        3,
                        "GUILD_MEMBERS_CHUNK",
                        json!({"guild_id": "100", "members": members}),
                    )
                    .await;
                    peer.dispatch(
                        4,
                        "GUILD_ROLE_UPDATE",
                        json!({"guild_id": "100", "role": {
                            "id": "7", "name": "Mods", "position": 3,
                            "permissions": "1024", "colors": {"primary_color": 255}
                        }}),
                    )
                    .await;
                    peer.dispatch(
                        5,
                        "THREAD_LIST_SYNC",
                        json!({"guild_id": "100", "threads": [
                            {"id": "300", "type": 11, "parent_id": "101", "name": "a"},
                            {"id": "301", "type": 11, "parent_id": "101", "name": "b"}
                        ], "members": [{"id": "300", "user_id": "1"}]}),
                    )
                    .await;
                    peer.dispatch(
                        6,
                        "THREAD_MEMBERS_UPDATE",
                        json!({"id": "301", "guild_id": "100", "member_count": 2,
                            "added_members": [{"user_id": "2"}]}),
                    )
                    .await;
                    peer.dispatch(
                        7,
                        "THREAD_MEMBERS_UPDATE",
                        json!({"id": "300", "guild_id": "100", "member_count": 1,
                            "removed_member_ids": ["1"]}),
                    )
                    .await;
                    peer.dispatch(
                        8,
                        "THREAD_MEMBER_UPDATE",
                        json!({"id": "301", "guild_id": "100", "user_id": "1", "flags": 0}),
                    )
                    .await;
                }
            }
        }
    }
    // Keep the connection open until the client goes away, logging what it still sends.
    while let Some(Ok(message)) = peer.socket.next().await {
        if let Message::Text(text) = message {
            let value = serde_json::from_str(&text).unwrap();
            let connection = peer.connection;
            peer.log.lock().unwrap().payloads.push((connection, value));
        }
    }
    peer.log.lock().unwrap().open -= 1;
}

/// Wait up to five seconds until the fake gateway saw `condition`.
async fn eventually(log: &SharedLog, what: &str, condition: impl Fn(&Log) -> bool) {
    for _ in 0..250 {
        if condition(&log.lock().unwrap()) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let log = log.lock().unwrap();
    panic!("{what}: open={} payloads={:?}", log.open, log.payloads);
}

/// Guilds subscribed to (op 37) on `connection`.
fn subscribed(log: &Log, connection: usize) -> Vec<String> {
    log.payloads
        .iter()
        .filter(|(on, payload)| *on == connection && payload["op"] == 37)
        .flat_map(|(_, payload)| {
            let guilds = payload["d"]["subscriptions"].as_object().unwrap();
            guilds.keys().cloned().collect::<Vec<_>>()
        })
        .collect()
}

async fn fake_gateway(script: Script) -> (String, SharedLog) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("ws://{}", listener.local_addr().unwrap());
    let log = SharedLog::default();
    let shared = Arc::clone(&log);
    let resume = base.clone();
    tokio::spawn(async move {
        let mut connection = 0;
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(serve(
                stream,
                connection,
                script,
                resume.clone(),
                Arc::clone(&shared),
            ));
            connection += 1;
        }
    });
    (
        format!("{base}/?v=9&encoding=json&compress=zlib-stream"),
        log,
    )
}

async fn session(gateway_url: String) -> (MockServer, Session) {
    let api = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/auth/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "tok"})))
        .mount(&api)
        .await;
    Mock::given(method("GET"))
        .and(path("/users/@me"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"id": "1", "username": "me"})),
        )
        .mount(&api)
        .await;
    let session = Session::new(SessionConfig {
        api_base: Some(api.uri()),
        gateway_url: Some(gateway_url),
        memory_store: true,
        reconnect_base: Some(Duration::from_millis(10)),
        gateway_timeout: Some(Duration::from_secs(5)),
        ..SessionConfig::default()
    })
    .unwrap();
    session
        .auth()
        .login_password("a@b.test", "pw")
        .await
        .unwrap();
    (api, session)
}

/// Skip status events until the next interesting one.
async fn next_non_status(session: &Session) -> Option<GatewayEvent> {
    loop {
        let event = tokio::time::timeout(Duration::from_secs(10), session.next_event())
            .await
            .expect("timed out waiting for gateway event")?;
        if !matches!(event, GatewayEvent::Status { .. }) {
            return Some(event);
        }
    }
}

#[tokio::test]
async fn zlib_ready_then_message() {
    let (url, log) = fake_gateway(Script::ReadyThenMessage).await;
    let (_api, session) = session(url).await;

    let ready = session.connect_gateway().await.unwrap();

    assert_eq!(ready.user.username, "me");
    assert_eq!(ready.guilds[0].name, "Guild");
    let channels = ready.guilds[0].channels.as_deref().unwrap();
    assert_eq!(channels[0].name.as_deref(), Some("general"));
    assert_eq!(ready.private_channels[0].recipients[0].username, "friend");
    assert_eq!(ready.read_states[0].mention_count, 1);
    match next_non_status(&session).await {
        Some(GatewayEvent::MessageCreate(message)) => assert_eq!(message.content, "hi"),
        other => panic!("unexpected {other:?}"),
    }
    // The heartbeat reply to the server's op 1 request carries the latest sequence (2). Wait
    // for it rather than sleeping a fixed time: under load the reply can take a while.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let replied = log
            .lock()
            .unwrap()
            .payloads
            .iter()
            .any(|(_, p)| p["op"] == 1 && p["d"] == 2);
        if replied {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no heartbeat with seq 2"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let log = log.lock().unwrap();
    let identify = &log.payloads.iter().find(|(_, p)| p["op"] == 2).unwrap().1["d"];
    assert_eq!(identify["token"], "tok");
    assert_eq!(identify["capabilities"], 1047);
    assert_eq!(identify["properties"]["browser"], "Chrome");
}

#[tokio::test]
async fn resume_after_drop() {
    let (url, log) = fake_gateway(Script::DropThenResume).await;
    let (_api, session) = session(url).await;
    session.connect_gateway().await.unwrap();

    match next_non_status(&session).await {
        Some(GatewayEvent::MessageCreate(message)) => assert_eq!(message.id, "10"),
        other => panic!("unexpected {other:?}"),
    }
    let log = log.lock().unwrap();
    let resume = &log
        .payloads
        .iter()
        .find(|(connection, p)| *connection == 1 && p["op"] == 6)
        .unwrap()
        .1["d"];
    assert_eq!(resume["session_id"], "S");
    assert_eq!(resume["seq"], 1);
    assert!(
        log.paths[1].contains("compress=zlib-stream"),
        "{:?}",
        log.paths
    );
}

#[tokio::test]
async fn invalid_session_reidentifies() {
    let (url, log) = fake_gateway(Script::InvalidSession).await;
    let (_api, session) = session(url).await;
    session.connect_gateway().await.unwrap();

    match next_non_status(&session).await {
        Some(GatewayEvent::Ready(ready)) => assert_eq!(ready.user.id, "1"),
        other => panic!("unexpected {other:?}"),
    }
    let log = log.lock().unwrap();
    assert!(
        log.payloads
            .iter()
            .any(|(connection, p)| *connection == 1 && p["op"] == 2)
    );
    assert!(!log.payloads.iter().any(|(_, p)| p["op"] == 6));
}

#[tokio::test]
async fn auth_failed_close_logs_out() {
    let (url, _log) = fake_gateway(Script::AuthFailed).await;
    let (_api, session) = session(url).await;
    session.connect_gateway().await.unwrap();

    assert_eq!(
        next_non_status(&session).await,
        Some(GatewayEvent::SessionInvalidated)
    );
    let snapshot = session.auth().snapshot();
    assert_eq!(snapshot.kind, AuthKind::LoggedOut);
    assert_eq!(snapshot.failure, Some(AuthFailure::SessionExpired));
    assert_eq!(next_non_status(&session).await, None);
}

#[tokio::test]
async fn an_unreachable_gateway_fails_after_the_deadline() {
    // A port nothing listens on.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    drop(listener);
    let (_api, session) = session(url).await;

    let started = tokio::time::Instant::now();
    let error = session.connect_gateway().await.unwrap_err();

    assert!(matches!(error, EngineError::Network(_)), "{error:?}");
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[tokio::test]
async fn an_attempt_ends_when_closed_replaced_dropped_or_logged_out() {
    for how in ["disconnect", "close", "logout", "drop", "replace"] {
        let (url, log) = fake_gateway(Script::Silent).await;
        let (_api, session) = session(url).await;
        let session = Arc::new(session);
        let connect = |session: &Arc<Session>| {
            let session = Arc::clone(session);
            tokio::spawn(async move { session.connect_gateway().await })
        };
        let attempt = connect(&session);
        eventually(&log, "connected", |log| log.open == 1).await;

        match how {
            "disconnect" => session.disconnect_gateway(),
            "close" => session.close(),
            "logout" => drop(session.auth().logout().await),
            "drop" => attempt.abort(),
            _ => {
                let second = connect(&session);
                eventually(&log, "replaced", |log| log.paths.len() == 2).await;
                eventually(&log, "the first one closed", |log| log.open == 1).await;
                second.abort();
            }
        }

        if how != "drop" {
            let result = tokio::time::timeout(Duration::from_secs(1), attempt).await;
            let error = result.expect(how).unwrap().unwrap_err();
            assert_eq!(error, EngineError::Cancelled, "{how}");
        }
        eventually(&log, how, |log| log.open == 0).await;
        let attempts = log.lock().unwrap().paths.len();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(log.lock().unwrap().paths.len(), attempts, "{how}: retried");
    }
}

#[tokio::test]
async fn commands_wait_until_discord_accepts_the_connection() {
    let (url, log) = fake_gateway(Script::SlowHello).await;
    let (_api, session) = session(url).await;
    session.connect_gateway().await.unwrap();
    eventually(&log, "second connection", |log| log.paths.len() == 2).await;

    // The new socket is open, but Discord has not said hello yet.
    session.subscribe_guild("100".into());
    session.request_members("100".into(), vec!["2".into()]);

    eventually(&log, "commands sent", |log| {
        subscribed(log, 1).contains(&"100".to_owned())
            && log.payloads.iter().any(|(on, p)| *on == 1 && p["op"] == 8)
    })
    .await;
    let log = log.lock().unwrap();
    let first = log.payloads.iter().find(|(on, _)| *on == 1).unwrap();
    assert_eq!(first.1["op"], 6);
}

#[tokio::test]
async fn a_stalled_reader_does_not_stop_heartbeats() {
    let (url, log) = fake_gateway(Script::Flood).await;
    let (_api, session) = session(url).await;
    session.connect_gateway().await.unwrap();

    // Nobody reads events, yet the server's heartbeat request is answered.
    eventually(&log, "heartbeat", |log| {
        log.payloads
            .iter()
            .any(|(_, p)| p["op"] == 1 && p["d"] == 5999)
    })
    .await;

    // Reading again brings a complete new picture, not a stream with a hole in it.
    match next_non_status(&session).await {
        Some(GatewayEvent::Ready(ready)) => assert_eq!(ready.user.id, "1"),
        other => panic!("unexpected {other:?}"),
    }
}

#[tokio::test]
async fn a_manual_reconnect_subscribes_to_visited_servers_again() {
    let (url, log) = fake_gateway(Script::ReadyThenMessage).await;
    let (_api, session) = session(url).await;
    session.connect_gateway().await.unwrap();
    session.subscribe_guild("100".into());
    eventually(&log, "first subscription", |log| {
        subscribed(log, 0) == ["100"]
    })
    .await;

    session.disconnect_gateway();
    session.subscribe_guild("200".into()); // visited while offline
    session.connect_gateway().await.unwrap();

    eventually(&log, "subscribed again", |log| {
        subscribed(log, 1) == ["100", "200"]
    })
    .await;
}

/// Collect changes until `last` is among them.
async fn changes_until(chat: &Chat, last: impl Fn(&Change) -> bool) -> Vec<Change> {
    let mut seen = Vec::new();
    while !seen.iter().any(&last) {
        let batch = tokio::time::timeout(Duration::from_secs(10), chat.next_changes())
            .await
            .expect("timed out waiting for changes");
        seen.extend(batch.expect("the change stream ended"));
    }
    seen
}

async fn chat(script: Script) -> (MockServer, Arc<Chat>) {
    let (url, _) = fake_gateway(script).await;
    let (api, session) = session(url).await;
    let chat = Arc::new(Chat::new(Arc::new(session)));
    chat.connect().await.unwrap();
    (api, chat)
}

#[tokio::test]
async fn the_chat_model_follows_the_gateway() {
    let (_api, chat) = chat(Script::ReadyThenMessage).await;
    let is_unread = |change: &Change| matches!(change, Change::Unread { .. });
    let changes = changes_until(&chat, is_unread).await;
    assert!(changes.contains(&Change::Reset));
    assert_eq!(chat.read(|store| store.guilds()[0].name.clone()), "Guild");
    assert!(chat.read(|store| store.is_unread("101")));
}

#[tokio::test]
async fn a_failed_message_can_be_sent_again() {
    let (api, chat) = chat(Script::ReadyThenMessage).await;
    let route = "/channels/101/messages";
    let mut answer = message("900000000000000000");
    answer["author"] = json!({"id": "1", "username": "me"});
    let failure = Mock::given(method("POST"))
        .and(path(route))
        .respond_with(ResponseTemplate::new(500))
        .mount_as_scoped(&api)
        .await;
    assert!(chat.send("101", "hello", None, Vec::new()).await.is_err());
    drop(failure);
    let unsent = chat
        .read(|store| store.history("101").messages.pop())
        .unwrap();
    assert_eq!(unsent.state, SendState::Failed);

    Mock::given(method("POST"))
        .and(path(route))
        .respond_with(ResponseTemplate::new(200).set_body_json(answer))
        .mount(&api)
        .await;
    let nonce = &unsent.message.id;
    chat.retry(nonce).await.unwrap();
    let sent = chat
        .read(|store| store.history("101").messages.pop())
        .unwrap();
    assert_eq!(sent.state, SendState::Sent);
    assert_eq!(sent.message.id, "900000000000000000");
    // It is gone from the unsent ones, so it cannot be sent twice.
    assert_eq!(chat.retry(nonce).await, Err(EngineError::NotFound));

    let requests = api.received_requests().await.unwrap();
    let nonces: Vec<Value> = requests
        .iter()
        .filter(|request| request.url.path() == route)
        .map(|request| request.body_json::<Value>().unwrap()["nonce"].clone())
        .collect();
    assert!(nonces.len() >= 2);
    assert!(nonces.iter().all(|sent| sent == nonce));
}

#[tokio::test]
async fn logging_out_empties_the_chat_model() {
    let (_api, chat) = chat(Script::ReadyThenMessage).await;
    chat.logout().await;
    let ended = |change: &Change| *change == Change::SessionEnded;
    let changes = changes_until(&chat, ended).await;
    assert_eq!(changes.iter().filter(|change| ended(change)).count(), 1);
    assert!(chat.read(|store| store.guilds().is_empty()));
}

#[tokio::test]
async fn a_rejected_session_empties_the_chat_model() {
    let (_api, chat) = chat(Script::AuthFailed).await;
    changes_until(&chat, |change| *change == Change::SessionEnded).await;
    assert!(chat.read(|store| store.me().is_none()));
}

#[tokio::test]
async fn closing_ends_a_waiting_reader() {
    let (_api, chat) = chat(Script::ReadyThenMessage).await;
    let reader = Arc::clone(&chat);
    let reading = tokio::spawn(async move { while reader.next_changes().await.is_some() {} });
    tokio::time::sleep(Duration::from_millis(50)).await;
    chat.close();
    tokio::time::timeout(Duration::from_secs(5), reading)
        .await
        .expect("the reader kept waiting")
        .unwrap();
}

#[test]
fn legacy_ready_shape_parses_identically() {
    let modern = parse_ready(&ready("ws://x")).unwrap();
    let legacy = parse_ready(&json!({
        "user": {"id": "1", "username": "me"},
        "guilds": [{
            "id": "100", "name": "Guild", "icon": null,
            "channels": [{"id": "101", "type": 0, "name": "general", "position": 0}],
            "roles": []
        }],
        "private_channels": [{
            "id": "200", "type": 1, "last_message_id": "5",
            "recipients": [{"id": "2", "username": "friend"}]
        }],
        "read_state": [{"id": "200", "last_message_id": "4", "mention_count": 1}]
    }))
    .unwrap();
    assert_eq!(modern.guilds, legacy.guilds);
    assert_eq!(modern.private_channels, legacy.private_channels);
    assert_eq!(modern.read_states, legacy.read_states);
}

#[tokio::test]
async fn threads_members_and_roles_are_dispatched() {
    let (url, log) = fake_gateway(Script::ThreadsMembersRoles).await;
    let (_api, session) = session(url).await;
    session.connect_gateway().await.unwrap();

    match next_non_status(&session).await {
        Some(GatewayEvent::ThreadUpsert(thread)) => {
            assert_eq!(thread.parent_id.as_deref(), Some("101"));
            assert_eq!(thread.message_count, Some(3));
            assert!(thread.thread_metadata.unwrap().locked);
        }
        other => panic!("unexpected {other:?}"),
    }
    session.request_members("100".into(), vec!["2".into(), "3".into()]);
    match next_non_status(&session).await {
        Some(GatewayEvent::Members {
            guild_id,
            members,
            users,
            presences,
        }) => {
            assert!(presences.is_empty());
            assert_eq!(guild_id, "100");
            assert_eq!(users.len(), 2);
            assert_eq!(members.len(), 2);
            assert_eq!(members[0].user_id, "2");
            assert_eq!(members[0].roles, ["7"]);
            assert_eq!(members[0].nick.as_deref(), Some("Nick"));
        }
        other => panic!("unexpected {other:?}"),
    }
    match next_non_status(&session).await {
        Some(GatewayEvent::RoleUpsert { role, .. }) => {
            assert_eq!(
                (role.color, role.position, role.permissions),
                (255, 3, 1024)
            );
        }
        other => panic!("unexpected {other:?}"),
    }
    match next_non_status(&session).await {
        Some(GatewayEvent::ThreadListSync { threads, .. }) => {
            let joined: Vec<_> = threads.iter().map(|t| (t.id.as_str(), t.joined)).collect();
            assert_eq!(joined, [("300", true), ("301", false)]);
        }
        other => panic!("unexpected {other:?}"),
    }
    // Someone else's membership change is not reported; ours is.
    match next_non_status(&session).await {
        Some(GatewayEvent::ThreadMembership {
            thread_id, joined, ..
        }) => assert_eq!((thread_id.as_str(), joined), ("300", false)),
        other => panic!("unexpected {other:?}"),
    }
    match next_non_status(&session).await {
        Some(GatewayEvent::ThreadMembership {
            thread_id, joined, ..
        }) => assert_eq!((thread_id.as_str(), joined), ("301", true)),
        other => panic!("unexpected {other:?}"),
    }
    let log = log.lock().unwrap();
    let request = &log.payloads.iter().find(|(_, p)| p["op"] == 8).unwrap().1["d"];
    assert_eq!(request["guild_id"], json!(["100"]));
    assert_eq!(request["presences"], false);
}

#[test]
fn ready_reads_own_member_permissions_and_threads() {
    let ready = parse_ready(&json!({
        "user": {"id": "1", "username": "me", "avatar": "abc"},
        "guilds": [{
            "id": "100",
            "properties": {"name": "Guild", "owner_id": "9"},
            "roles": [{"id": "100", "name": "@everyone", "permissions": "1024", "position": 0}],
            "channels": [{
                "id": "101", "type": 0, "name": "secret",
                "permission_overwrites": [{"id": "100", "type": 0, "allow": "0", "deny": "1024"}]
            }],
            "threads": [{"id": "300", "type": 11, "parent_id": "101", "member": {}}]
        }],
        "merged_members": [[{"user_id": "1", "roles": ["5"], "nick": "Me!"}]],
        "private_channels": []
    }))
    .unwrap();
    let guild = &ready.guilds[0];
    assert_eq!(ready.user.avatar.as_deref(), Some("abc"));
    assert_eq!(guild.owner_id.as_deref(), Some("9"));
    assert_eq!(guild.me.as_ref().unwrap().roles, ["5"]);
    assert_eq!(guild.roles[0].permissions, 1024);
    let channels = guild.channels.as_deref().unwrap();
    let overwrite = &channels[0].permission_overwrites[0];
    assert_eq!((overwrite.kind, overwrite.deny), (0, 1024));
    assert!(guild.threads.as_deref().unwrap()[0].joined);
    // GUILD_UPDATE omits the lists; an omitted list is not an empty one.
    let update = Guild::parse(
        &json!({"id": "100", "name": "Renamed", "channels": []}),
        None,
    );
    let update = update.unwrap();
    assert_eq!(update.channels.as_deref(), Some(&[][..]));
    assert_eq!(update.threads, None);
}

#[tokio::test]
async fn members_on_screen_are_watched_on_every_connection() {
    let watch = |guild_id: &str, ranges: &[(u32, u32)]| {
        Some(MemberWatch {
            guild_id: guild_id.into(),
            channel_id: format!("{guild_id}1"),
            ranges: ranges.to_vec(),
        })
    };
    let (url, log) = fake_gateway(Script::ReadyThenMessage).await;
    let (_api, session) = session(url).await;
    session.connect_gateway().await.unwrap();
    session.subscribe_guild("100".into());
    session.watch_members(watch("100", &[(0, 99)]));
    session.watch_members(watch("100", &[(0, 99)])); // nothing new
    eventually(&log, "the first list", |log| subscribed(log, 0).len() == 2).await;
    session.watch_members(watch("200", &[(0, 99), (100, 199)]));
    eventually(&log, "all requests", |log| subscribed(log, 0).len() == 4).await;

    session.disconnect_gateway();
    session.connect_gateway().await.unwrap();
    eventually(&log, "asked again", |log| subscribed(log, 1).len() == 2).await;
    session.watch_members(None);
    eventually(&log, "nobody watched", |log| subscribed(log, 1).len() == 3).await;

    let log = log.lock().unwrap();
    let asked: Vec<_> = log
        .payloads
        .iter()
        .filter(|(_, payload)| payload["op"] == 37)
        .flat_map(|(_, payload)| payload["d"]["subscriptions"].as_object().unwrap())
        .map(|(id, entry)| (id.as_str(), entry["channels"].clone()))
        .collect();
    assert_eq!(
        asked,
        [
            ("100", Value::Null),
            ("100", json!({"1001": [[0, 99]]})),
            ("100", json!({})),
            ("200", json!({"2001": [[0, 99], [100, 199]]})),
            ("100", Value::Null),
            ("200", json!({"2001": [[0, 99], [100, 199]]})),
            ("200", json!({})),
        ]
    );
}
