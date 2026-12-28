//! Media downloads, the disk cache, thread search and rich message parsing.
#![allow(clippy::unwrap_used, reason = "a failed unwrap is a failed test")]

use serde_json::json;
use tcord_engine::{EngineError, HostPolicy, Message, PreparedImage, Session, SessionConfig};
use wiremock::matchers::{method, path, query_param};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn session(api: &MockServer, cache: Option<std::path::PathBuf>, hosts: HostPolicy) -> Session {
    Session::new(SessionConfig {
        api_base: Some(api.uri()),
        memory_store: true,
        cache_dir: cache,
        media_hosts: Some(hosts),
        ..SessionConfig::default()
    })
    .unwrap()
}

async fn log_in(server: &MockServer, session: &Session) {
    Mock::given(method("POST"))
        .and(path("/auth/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "tok"})))
        .mount(server)
        .await;
    Mock::given(method("GET"))
        .and(path("/users/@me"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"id": "1", "username": "me"})),
        )
        .mount(server)
        .await;
    session
        .auth()
        .login_password("a@b.test", "pw")
        .await
        .unwrap();
}

/// Files in `dir`; none when it does not exist.
fn cached_files(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    std::fs::read_dir(dir)
        .map(|entries| entries.map(|entry| entry.unwrap().path()).collect())
        .unwrap_or_default()
}

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("tcord-media-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[tokio::test]
async fn cached_media_is_private_and_goes_with_the_session() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/a.png"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(b"PNG".to_vec()))
        .mount(&server)
        .await;
    let dir = temp_dir("private");
    let session = session(&server, Some(dir.clone()), HostPolicy::Any);
    let url = format!("{}/a.png", server.uri());
    // Not signed in: nothing is written.
    session.fetch_media(&url).await.unwrap();
    assert!(cached_files(&dir).is_empty());

    log_in(&server, &session).await;
    session.fetch_media(&url).await.unwrap();
    let files = cached_files(&dir);
    assert_eq!(files.len(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode =
            |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&dir), mode(&files[0])), (0o700, 0o600));
    }

    // Whatever else lives in the directory is not ours to delete.
    let foreign = dir.join("notes.txt");
    std::fs::write(&foreign, "keep").unwrap();
    std::fs::write(files[0].with_extension("1-2.part"), "left by a crash").unwrap();
    session.auth().logout().await;
    assert_eq!(cached_files(&dir), [foreign]);
}

#[tokio::test]
async fn a_download_finishing_after_logout_is_not_cached() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/slow.png"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_bytes(b"PNG".to_vec())
                .set_delay(std::time::Duration::from_millis(200)),
        )
        .mount(&server)
        .await;
    let dir = temp_dir("late");
    let session = std::sync::Arc::new(session(&server, Some(dir.clone()), HostPolicy::Any));
    log_in(&server, &session).await;

    let url = format!("{}/slow.png", server.uri());
    let download = tokio::spawn({
        let session = std::sync::Arc::clone(&session);
        async move { session.fetch_media(&url).await }
    });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    session.auth().logout().await;
    download.await.unwrap().unwrap();

    assert!(cached_files(&dir).is_empty());
}

#[tokio::test]
async fn media_is_cached_on_disk_ignoring_signature_params() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/attachments/1/2/a.png"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(b"PNGDATA".to_vec()))
        .expect(1)
        .mount(&server)
        .await;
    let dir = std::env::temp_dir().join(format!("tcord-media-{}", std::process::id()));
    let session = session(&server, Some(dir.clone()), HostPolicy::Any);
    log_in(&server, &session).await;

    let first = format!("{}/attachments/1/2/a.png?ex=1&is=2&hm=3", server.uri());
    let refreshed = format!("{}/attachments/1/2/a.png?ex=9&is=8&hm=7", server.uri());
    assert_eq!(session.fetch_media(&first).await.unwrap(), b"PNGDATA");
    assert_eq!(session.fetch_media(&refreshed).await.unwrap(), b"PNGDATA");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn non_discord_hosts_are_refused_without_a_request() {
    let server = MockServer::start().await;
    let session = session(&server, None, HostPolicy::Discord);

    let error = session
        .fetch_media(&format!("{}/a.png", server.uri()))
        .await
        .unwrap_err();

    assert!(matches!(error, EngineError::InvalidInput(_)));
    assert!(server.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn an_avatar_is_prepared_with_and_without_its_decoration() {
    let server = MockServer::start().await;
    let png = |bytes: &'static [u8]| ResponseTemplate::new(200).set_body_bytes(bytes);
    for (route, answer) in [
        ("/avatar.png", png(include_bytes!("fixtures/avatar.png"))),
        ("/deco.png", png(include_bytes!("fixtures/decoration.png"))),
        (
            "/broken.png",
            ResponseTemplate::new(200).set_body_string("no"),
        ),
        ("/gone.png", ResponseTemplate::new(404)),
    ] {
        Mock::given(path(route))
            .respond_with(answer)
            .mount(&server)
            .await;
    }
    let session = session(&server, None, HostPolicy::Any);
    let request = |avatar: &str, decoration: Option<&str>| {
        let decoration = decoration.map(|route| format!("{}{route}", server.uri()));
        let request = json!({"url": format!("{}{avatar}", server.uri()), "width": 40,
            "height": 48, "fit": "cover", "animate": true, "decoration": decoration});
        serde_json::from_value(request).unwrap()
    };
    let corner = |image: &PreparedImage| image.frames[0].rgba[3];

    let plain = session
        .prepare_image(request("/avatar.png", None))
        .await
        .unwrap();
    assert_eq!((plain.width, plain.height), (40, 48));
    assert_eq!((plain.source_width, plain.source_height), (128, 128));
    assert_eq!(plain.frames[0].rgba.len(), 40 * 48 * 4);
    assert_eq!(corner(&plain), 255);

    let decorated = request("/avatar.png", Some("/deco.png"));
    let decorated = session.prepare_image(decorated).await.unwrap();
    assert_eq!((decorated.width, decorated.height), (40, 48));
    assert_eq!(corner(&decorated), 0);

    // A decoration that cannot be had does not cost the avatar.
    for missing in ["/gone.png", "/broken.png"] {
        let request = request("/avatar.png", Some(missing));
        assert_eq!(session.prepare_image(request).await.unwrap(), plain);
    }
    let refused = session.prepare_image(request("/broken.png", None)).await;
    assert!(matches!(refused, Err(EngineError::InvalidInput(_))));
}

/// Addresses contain the ids of people and channels and a signature.
#[tokio::test]
async fn a_failed_download_does_not_quote_its_address() {
    let server = MockServer::start().await;
    let session = session(&server, None, HostPolicy::Any);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cut_off = listener.local_addr().unwrap();
    tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = socket.read(&mut [0; 1024]).await;
        let partial = b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart";
        socket.write_all(partial).await.unwrap();
    });
    for host in ["127.0.0.1:1".to_owned(), cut_off.to_string()] {
        let url = format!("http://{host}/attachments/123456/a.png?hm=signature");
        let error = session.fetch_media(&url).await.unwrap_err();
        let EngineError::Network(text) = &error else {
            panic!("expected a network error, got {error}");
        };
        for private in ["123456", "signature", "http://"] {
            assert!(!text.contains(private), "{text}");
        }
    }
}

#[tokio::test]
async fn missing_media_maps_to_not_found() {
    let server = MockServer::start().await;
    let session = session(&server, None, HostPolicy::Any);
    let error = session
        .fetch_media(&format!("{}/gone.png", server.uri()))
        .await
        .unwrap_err();
    assert!(matches!(error, EngineError::NotFound));
}

#[tokio::test]
async fn redirects_to_refused_hosts_are_not_followed() {
    let allowed = MockServer::start().await;
    let elsewhere = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/away.png"))
        .respond_with(
            ResponseTemplate::new(302)
                .insert_header("location", format!("{}/x.png", elsewhere.uri())),
        )
        .mount(&allowed)
        .await;
    Mock::given(method("GET"))
        .and(path("/ok.png"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(b"OK".to_vec()))
        .mount(&allowed)
        .await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(b"LEAK".to_vec()))
        .expect(0)
        .mount(&elsewhere)
        .await;
    let origin = allowed.address().to_string();
    let session = session(&allowed, None, HostPolicy::Origins(vec![origin]));

    let error = session
        .fetch_media(&format!("{}/away.png", allowed.uri()))
        .await
        .unwrap_err();
    assert!(
        matches!(error, EngineError::Http { status: 302, .. }),
        "{error:?}"
    );
    let direct = session
        .fetch_media(&format!("{}/ok.png", allowed.uri()))
        .await;
    assert_eq!(direct.unwrap(), b"OK");
}

#[tokio::test]
async fn thread_search_marks_joined_threads() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/channels/10/threads/search"))
        .and(query_param("archived", "false"))
        .and(query_param("sort_by", "last_message_time"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "threads": [
                {"id": "30", "type": 11, "parent_id": "10", "name": "a"},
                {"id": "31", "type": 11, "parent_id": "10", "name": "b"}
            ],
            "members": [{"id": "31", "user_id": "1"}],
            "has_more": true
        })))
        .mount(&server)
        .await;
    let session = session(&server, None, HostPolicy::Any);
    log_in(&server, &session).await;

    let page = session.search_threads("10", false, 0).await.unwrap();

    assert!(page.has_more);
    let joined: Vec<bool> = page.threads.iter().map(|thread| thread.joined).collect();
    assert_eq!(joined, [false, true]);
}

#[test]
fn rich_message_fields_parse() {
    let message = Message::from_value(&json!({
        "id": "5", "channel_id": "10", "guild_id": "100", "type": 0,
        "author": {"id": "2", "username": "friend", "avatar": "a_hash"},
        "member": {"nick": "Pal", "roles": ["7"], "avatar": "guildhash"},
        "content": "look", "timestamp": "2026-01-01T00:00:00+00:00",
        "attachments": [{
            "id": "1", "filename": "cat.png", "url": "https://cdn.discordapp.com/x",
            "proxy_url": "https://media.discordapp.net/x", "size": 10,
            "content_type": "image/png", "width": 640, "height": 480
        }],
        "embeds": [{"type": "gifv", "url": "https://tenor.com/x",
            "thumbnail": {"url": "https://t", "proxy_url": "https://images-ext-1.discordapp.net/t",
                          "width": 200, "height": 100},
            "video": {"url": "https://v"}}],
        "sticker_items": [{"id": "8", "name": "wave", "format_type": 4}],
        "thread": {"id": "300", "type": 11, "parent_id": "10", "message_count": 4}
    }))
    .unwrap();
    assert_eq!(message.author.avatar.as_deref(), Some("a_hash"));
    let member = message.member.unwrap();
    assert_eq!(
        (member.nick.as_deref(), member.roles.as_slice()),
        (Some("Pal"), &["7".to_owned()][..])
    );
    assert_eq!(message.attachments[0].width, Some(640));
    assert_eq!(message.embeds[0].kind, "gifv");
    assert_eq!(
        message.embeds[0].thumbnail.as_ref().unwrap().width,
        Some(200)
    );
    assert_eq!(message.stickers[0].format, 4);
    assert_eq!(message.thread.unwrap().message_count, Some(4));
}
