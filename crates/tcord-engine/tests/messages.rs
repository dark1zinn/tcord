#![allow(clippy::unwrap_used, reason = "a failed unwrap is a failed test")]

use serde_json::{Value, json};
use tcord_engine::{
    EngineError, MessageReference, SearchOrder, SearchRequest, Session, SessionConfig,
};
use wiremock::matchers::{body_partial_json, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn message(content: &str) -> Value {
    json!({
        "id": "9", "channel_id": "10",
        "author": {"id": "1", "username": "me"},
        "content": content, "timestamp": "2026-01-01T00:00:00+00:00"
    })
}

async fn session() -> (MockServer, Session) {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/auth/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "tok"})))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/users/@me"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"id": "1", "username": "me"})),
        )
        .mount(&server)
        .await;
    let session = Session::new(SessionConfig {
        api_base: Some(server.uri()),
        memory_store: true,
        ..SessionConfig::default()
    })
    .unwrap();
    session
        .auth()
        .login_password("a@b.test", "pw")
        .await
        .unwrap();
    (server, session)
}

async fn bodies(server: &MockServer, route: &str) -> Vec<Value> {
    server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|request| request.url.path() == route)
        .map(|request| serde_json::from_slice(&request.body).unwrap_or(Value::Null))
        .collect()
}

#[tokio::test]
async fn send_reply_sets_nonce_reference_and_mentions() {
    let (server, session) = session().await;
    Mock::given(method("POST"))
        .and(path("/channels/10/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(message("hi")))
        .mount(&server)
        .await;
    let reply = MessageReference {
        message_id: "5".into(),
        channel_id: "10".into(),
        guild_id: Some("100".into()),
    };

    session
        .send_message("10", "hi", Some(reply), Some("777".into()), &[])
        .await
        .unwrap();

    let body = &bodies(&server, "/channels/10/messages").await[0];
    assert_eq!(body["nonce"], "777");
    assert_eq!(body["enforce_nonce"], true);
    assert_eq!(body["message_reference"]["message_id"], "5");
    assert_eq!(body["message_reference"]["fail_if_not_exists"], false);
    assert_eq!(body["allowed_mentions"]["replied_user"], true);
}

#[tokio::test]
async fn generated_nonce_is_reused_on_rate_limited_retry() {
    let (server, session) = session().await;
    Mock::given(method("POST"))
        .and(path("/channels/10/messages"))
        .respond_with(ResponseTemplate::new(429).set_body_json(json!({"retry_after": 0.05})))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/channels/10/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(message("hi")))
        .mount(&server)
        .await;

    session
        .send_message("10", "hi", None, None, &[])
        .await
        .unwrap();

    let sent = bodies(&server, "/channels/10/messages").await;
    assert_eq!(sent.len(), 2);
    assert!(sent[0]["nonce"].as_str().unwrap().parse::<u64>().is_ok());
    assert_eq!(sent[0]["nonce"], sent[1]["nonce"]);
}

#[tokio::test]
async fn oversized_content_is_rejected_locally() {
    let (server, session) = session().await;
    let content = "a".repeat(2001);

    let error = session
        .send_message("10", &content, None, None, &[])
        .await
        .unwrap_err();

    assert!(matches!(error, EngineError::InvalidInput(_)));
    assert!(bodies(&server, "/channels/10/messages").await.is_empty());
    assert!(
        session
            .send_message("10", &"é".repeat(2000), None, None, &[])
            .await
            .is_err_and(|error| !matches!(error, EngineError::InvalidInput(_)))
    );
}

#[tokio::test]
async fn edit_delete_and_typing_hit_their_routes() {
    let (server, session) = session().await;
    Mock::given(method("PATCH"))
        .and(path("/channels/10/messages/9"))
        .and(body_partial_json(json!({"content": "edited"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(message("edited")))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/channels/10/messages/9"))
        .respond_with(ResponseTemplate::new(204))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/channels/10/typing"))
        .respond_with(ResponseTemplate::new(204))
        .expect(1)
        .mount(&server)
        .await;

    let edited = session.edit_message("10", "9", "edited").await.unwrap();
    session.delete_message("10", "9").await.unwrap();
    session.trigger_typing("10").await.unwrap();

    assert_eq!(edited.content, "edited");
}

#[tokio::test]
async fn ack_sends_previous_token_back() {
    let (server, session) = session().await;
    Mock::given(method("POST"))
        .and(path("/channels/10/messages/9/ack"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "ack-1"})))
        .mount(&server)
        .await;

    session.ack_message("10", "9").await.unwrap();
    session.ack_message("10", "9").await.unwrap();

    let sent = bodies(&server, "/channels/10/messages/9/ack").await;
    assert_eq!(sent[0]["token"], Value::Null);
    assert_eq!(sent[1]["token"], "ack-1");
}

#[tokio::test]
async fn mutes_are_written_the_way_discord_expects() {
    let (server, session) = session().await;
    let settings = json!({"guild_id": "7", "muted": true, "channel_overrides": []});
    let guild = "/users/@me/guilds/7/settings";
    let direct = "/users/@me/guilds/@me/settings";
    let thread = "/channels/12/thread-members/@me/settings";
    for route in [guild, direct] {
        Mock::given(method("PATCH"))
            .and(path(route))
            .respond_with(ResponseTemplate::new(200).set_body_json(&settings))
            .mount(&server)
            .await;
    }
    Mock::given(method("PATCH"))
        .and(path(thread))
        .respond_with(ResponseTemplate::new(204))
        .mount(&server)
        .await;

    let place = session.mute_guild("7", Some(-1)).await.unwrap();
    assert!(place.mute.is_some());
    session.mute_guild("7", None).await.unwrap();
    session.mute_channel(None, "20", Some(900)).await.unwrap();
    assert_eq!(session.mute_thread("12", Some(60)).await, Ok(None));
    assert!(session.mute_guild("7", Some(0)).await.is_err());

    let sent = bodies(&server, guild).await;
    let forever = json!({"selected_time_window": -1, "end_time": null});
    assert_eq!(sent[0], json!({"muted": true, "mute_config": forever}));
    assert_eq!(sent[1], json!({"muted": false, "mute_config": null}));
    assert_eq!(sent.len(), 2);
    let own = &bodies(&server, direct).await[0]["channel_overrides"]["20"];
    assert_eq!(own["mute_config"]["selected_time_window"], 900);
    let end = own["mute_config"]["end_time"].as_str().unwrap();
    let end: jiff::Timestamp = end.parse().unwrap();
    let left = end.as_second() - jiff::Timestamp::now().as_second();
    assert!((890..=900).contains(&left), "{left}");
    assert_eq!(bodies(&server, thread).await[0]["muted"], true);
}

#[tokio::test]
async fn read_states_go_back_and_many_go_forward_at_once() {
    let (server, session) = session().await;
    let ack = "/channels/10/messages/4/ack";
    for route in [ack, "/read-states/ack-bulk"] {
        Mock::given(method("POST"))
            .and(path(route))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": null})))
            .mount(&server)
            .await;
    }
    session.ack_back_to("10", "4", 2).await.unwrap();
    let sent = &bodies(&server, ack).await[0];
    assert_eq!(
        sent,
        &json!({"token": null, "manual": true, "mention_count": 2})
    );

    let read: Vec<_> = (0..150)
        .map(|id| (id.to_string(), "9".to_owned()))
        .collect();
    session.ack_messages(&read).await.unwrap();
    let sent = bodies(&server, "/read-states/ack-bulk").await;
    let sizes: Vec<_> = sent
        .iter()
        .map(|body| body["read_states"].as_array().unwrap().len())
        .collect();
    assert_eq!(sizes, [100, 50]);
    session.ack_messages(&[]).await.unwrap();
    assert_eq!(bodies(&server, "/read-states/ack-bulk").await.len(), 2);
}

#[tokio::test]
async fn reactions_are_written_into_the_address() {
    let (server, session) = session().await;
    for verb in ["PUT", "DELETE"] {
        Mock::given(method(verb))
            .respond_with(ResponseTemplate::new(204))
            .mount(&server)
            .await;
    }
    let emoji = |value: Value| serde_json::from_value(value).unwrap();
    let thumb = emoji(json!({"name": "👍"}));
    let own = emoji(json!({"id": "77", "name": "party_cat", "animated": true}));
    session.react("10", "9", &thumb, true).await.unwrap();
    session.react("10", "9", &own, false).await.unwrap();
    let requests = server.received_requests().await.unwrap();
    let asked: Vec<_> = requests
        .iter()
        .filter(|request| request.url.path().contains("reactions"))
        .map(|request| format!("{} {}", request.method, request.url.path()))
        .collect();
    let base = "/channels/10/messages/9/reactions";
    assert_eq!(asked[0], format!("PUT {base}/%F0%9F%91%8D/@me"));
    assert_eq!(asked[1], format!("DELETE {base}/party_cat%3A77/0/@me"));
}

#[tokio::test]
async fn a_search_sends_every_filter_and_reads_nested_results() {
    let (server, session) = session().await;
    Mock::given(method("GET"))
        .and(path("/guilds/100/messages/search"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "total_results": 51,
            "messages": [[message("one")], [], [{"broken": true}]],
            "threads": [{"id": "300", "type": 11, "parent_id": "10", "name": "old"}],
        })))
        .mount(&server)
        .await;
    let request = SearchRequest {
        guild_id: Some("100".into()),
        content: "a b".into(),
        author_ids: vec!["1".into(), "2".into()],
        has: vec!["link".into()],
        max_id: Some("99".into()),
        order: SearchOrder::Oldest,
        ..SearchRequest::default()
    };
    let page = session.search(&request, 25).await.unwrap();
    assert_eq!((page.total, page.messages.len()), (51, 1));
    assert_eq!(page.threads[0].guild_id.as_deref(), Some("100"));

    let requests = server.received_requests().await.unwrap();
    let sent = requests.last().unwrap().url.query().unwrap();
    assert_eq!(
        sent,
        "sort_by=timestamp&sort_order=asc&limit=25&include_nsfw=true&offset=25&content=a+b\
         &author_id=1&author_id=2&has=link&max_id=99"
    );
}

#[tokio::test]
async fn a_search_that_is_not_ready_says_how_long_to_wait() {
    let (server, session) = session().await;
    Mock::given(method("GET"))
        .and(path("/channels/20/messages/search"))
        .respond_with(ResponseTemplate::new(202).set_body_json(
            json!({"message": "Index not yet available", "code": 110_000, "retry_after": 2}),
        ))
        .mount(&server)
        .await;
    let request = SearchRequest {
        channel_id: Some("20".into()),
        content: "x".into(),
        ..SearchRequest::default()
    };
    let error = session.search(&request, 0).await.err().unwrap();
    assert_eq!(error, EngineError::NotIndexed { retry_after: 2.0 });
}
