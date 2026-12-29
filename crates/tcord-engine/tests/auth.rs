#![allow(clippy::unwrap_used, reason = "a failed unwrap is a failed test")]

use std::sync::Arc;
use std::time::Duration;

use reqwest::Method;
use secrecy::{ExposeSecret, SecretString};
use serde_json::json;
use tcord_engine::{
    AuthController, AuthFailure, AuthKind, CredentialStore, DiscordHttp, EngineError, MemoryStore,
};
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn controller(server: &MockServer, store: Arc<MemoryStore>) -> AuthController {
    let http = Arc::new(DiscordHttp::new(Some(server.uri())).unwrap());
    AuthController::new(http, store, None)
}

async fn mount_me(server: &MockServer) {
    Mock::given(method("GET"))
        .and(path("/users/@me"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"id": "1", "username": "me"})),
        )
        .mount(server)
        .await;
}

#[tokio::test]
async fn login_authenticates_and_persists() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/auth/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "secret"})))
        .mount(&server)
        .await;
    mount_me(&server).await;
    let store = Arc::new(MemoryStore::default());
    let auth = controller(&server, Arc::clone(&store));

    let snapshot = auth.login_password("a@b.test", "pw").await.unwrap();

    assert_eq!(snapshot.kind, AuthKind::Authenticated);
    assert_eq!(snapshot.user.unwrap().username, "me");
    assert!(snapshot.session_persisted);
    assert_eq!(store.load().unwrap().unwrap().expose_secret(), "secret");
}

#[tokio::test]
async fn logout_during_login_stays_logged_out() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/auth/login"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"token": "secret"}))
                .set_delay(Duration::from_millis(300)),
        )
        .mount(&server)
        .await;
    mount_me(&server).await;
    let auth = Arc::new(controller(&server, Arc::new(MemoryStore::default())));

    let login = tokio::spawn({
        let auth = Arc::clone(&auth);
        async move { auth.login_password("a@b.test", "pw").await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    auth.logout().await;
    login.await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(400)).await;

    assert_eq!(auth.snapshot().kind, AuthKind::LoggedOut);
    assert!(auth.token().is_none());
}

#[tokio::test]
async fn logout_clears_token_for_rest() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/auth/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "secret"})))
        .mount(&server)
        .await;
    mount_me(&server).await;
    Mock::given(method("GET"))
        .and(path("/users/@me/guilds"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
        .expect(0)
        .mount(&server)
        .await;
    let store = Arc::new(MemoryStore::default());
    let auth = controller(&server, Arc::clone(&store));
    auth.login_password("a@b.test", "pw").await.unwrap();

    let snapshot = auth.logout().await;

    assert_eq!(snapshot.kind, AuthKind::LoggedOut);
    let token = auth.token();
    assert!(token.is_none());
    assert!(store.load().unwrap().is_none());
    let http = DiscordHttp::new(Some(server.uri())).unwrap();
    let result = match token {
        Some(token) => {
            http.send(Method::GET, "/users/@me/guilds", Some(&token), &[], None)
                .await
        }
        None => Err(EngineError::Unauthorized),
    };
    assert_eq!(result.unwrap_err(), EngineError::Unauthorized);
}

#[tokio::test]
async fn resume_with_revoked_token_deletes_it() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/users/@me"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({"code": 0})))
        .mount(&server)
        .await;
    let store = Arc::new(MemoryStore::default());
    store.save(&SecretString::from("old".to_owned())).unwrap();
    let auth = controller(&server, Arc::clone(&store));

    let snapshot = auth.resume().await;

    assert_eq!(snapshot.kind, AuthKind::WaitingForCredentials);
    assert!(store.load().unwrap().is_none());
}

async fn mount_login(server: &MockServer) {
    Mock::given(method("POST"))
        .and(path("/auth/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"token": "secret"})))
        .mount(server)
        .await;
    mount_me(server).await;
}

/// A keyring that needs `save_for` to save and may refuse to delete.
struct SlowStore {
    inner: MemoryStore,
    save_for: Duration,
    delete_fails: bool,
}

impl CredentialStore for SlowStore {
    fn load(&self) -> tcord_engine::Result<Option<SecretString>> {
        self.inner.load()
    }

    fn save(&self, token: &SecretString) -> tcord_engine::Result<()> {
        std::thread::sleep(self.save_for);
        self.inner.save(token)
    }

    fn delete(&self) -> tcord_engine::Result<()> {
        if self.delete_fails {
            return Err(EngineError::CredentialStore("locked".into()));
        }
        self.inner.delete()
    }
}

fn slow_controller(server: &MockServer, store: &Arc<SlowStore>) -> Arc<AuthController> {
    let http = Arc::new(DiscordHttp::new(Some(server.uri())).unwrap());
    let store: Arc<dyn CredentialStore> = Arc::clone(store) as _;
    Arc::new(AuthController::new(http, store, None))
}

#[tokio::test]
async fn logout_during_a_slow_save_leaves_no_token() {
    let server = MockServer::start().await;
    mount_login(&server).await;
    let store = Arc::new(SlowStore {
        inner: MemoryStore::default(),
        save_for: Duration::from_millis(300),
        delete_fails: false,
    });
    let auth = slow_controller(&server, &store);

    // Log out before, during and after the save.
    for wait in [0, 5, 150, 290, 500] {
        let login = tokio::spawn({
            let auth = Arc::clone(&auth);
            async move { auth.login_password("a@b.test", "pw").await }
        });
        tokio::time::sleep(Duration::from_millis(wait)).await;
        auth.logout().await;
        login.await.unwrap().unwrap();
        assert!(store.load().unwrap().is_none(), "after {wait} ms");
        assert_eq!(auth.snapshot().kind, AuthKind::LoggedOut);
    }
}

#[tokio::test]
async fn an_abandoned_logout_still_deletes_the_token() {
    let server = MockServer::start().await;
    mount_login(&server).await;
    let store = Arc::new(SlowStore {
        inner: MemoryStore::default(),
        save_for: Duration::from_millis(200),
        delete_fails: false,
    });
    let auth = slow_controller(&server, &store);
    let login = tokio::spawn({
        let auth = Arc::clone(&auth);
        async move { auth.login_password("a@b.test", "pw").await }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;

    // The caller gives up while the delete still waits for the save.
    let _ = tokio::time::timeout(Duration::from_millis(10), auth.logout()).await;
    login.await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    assert!(store.load().unwrap().is_none());
}

#[tokio::test]
async fn a_new_login_survives_the_previous_invalidation() {
    let server = MockServer::start().await;
    mount_login(&server).await;
    let store = Arc::new(MemoryStore::default());
    let auth = controller(&server, Arc::clone(&store));
    auth.login_password("a@b.test", "pw").await.unwrap();

    auth.invalidate();
    let snapshot = auth.login_password("a@b.test", "pw").await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    assert!(snapshot.session_persisted);
    assert!(store.load().unwrap().is_some());
}

#[tokio::test]
async fn a_failed_delete_is_reported() {
    let server = MockServer::start().await;
    mount_login(&server).await;
    let store = Arc::new(SlowStore {
        inner: MemoryStore::default(),
        save_for: Duration::ZERO,
        delete_fails: true,
    });
    let auth = slow_controller(&server, &store);
    auth.login_password("a@b.test", "pw").await.unwrap();

    let snapshot = auth.set_remember_session(false).await;
    assert!(snapshot.session_persisted);
    assert_eq!(snapshot.failure, Some(AuthFailure::CredentialStore));

    let snapshot = auth.logout().await;
    assert_eq!(snapshot.kind, AuthKind::LoggedOut);
    assert_eq!(snapshot.failure, Some(AuthFailure::CredentialStore));
}

#[tokio::test]
async fn logout_revokes_the_token_on_discord() {
    let server = MockServer::start().await;
    mount_login(&server).await;
    Mock::given(method("POST"))
        .and(path("/auth/logout"))
        .and(header("authorization", "secret"))
        .respond_with(ResponseTemplate::new(204))
        .expect(1)
        .mount(&server)
        .await;
    let auth = controller(&server, Arc::new(MemoryStore::default()));
    // Nothing to revoke before a login.
    assert!(!auth.logout().await.revoke_failed);

    auth.login_password("a@b.test", "pw").await.unwrap();
    assert!(!auth.logout().await.revoke_failed);
}

#[tokio::test]
async fn logout_revokes_a_saved_token_that_could_not_be_checked() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/users/@me"))
        .respond_with(ResponseTemplate::new(503))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/auth/logout"))
        .and(header("authorization", "saved"))
        .respond_with(ResponseTemplate::new(503))
        .expect(1..)
        .mount(&server)
        .await;
    let store = Arc::new(MemoryStore::default());
    store.save(&SecretString::from("saved")).unwrap();
    let auth = controller(&server, Arc::clone(&store));
    assert_eq!(auth.resume().await.failure, Some(AuthFailure::Network));

    let snapshot = auth.logout().await;

    assert!(snapshot.revoke_failed);
    assert!(store.load().unwrap().is_none());
}

#[tokio::test]
async fn an_unconfirmed_revocation_is_visible() {
    let server = MockServer::start().await;
    mount_login(&server).await;
    Mock::given(method("POST"))
        .and(path("/auth/logout"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&server)
        .await;
    let store = Arc::new(MemoryStore::default());
    let auth = controller(&server, Arc::clone(&store));
    auth.login_password("a@b.test", "pw").await.unwrap();

    let snapshot = auth.logout().await;

    assert!(snapshot.revoke_failed);
    assert_eq!(snapshot.failure, None);
    assert!(store.load().unwrap().is_none());
}

#[tokio::test]
async fn memory_store_round_trip() {
    let store = MemoryStore::default();
    assert!(store.load().unwrap().is_none());
    store.save(&SecretString::from("t".to_owned())).unwrap();
    assert_eq!(store.load().unwrap().unwrap().expose_secret(), "t");
    store.delete().unwrap();
    assert!(store.load().unwrap().is_none());
}
