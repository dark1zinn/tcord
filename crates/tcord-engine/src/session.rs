//! One Discord account: starts, stops and connects the parts of the engine.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::{Client, Method};
use secrecy::SecretString;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::auth::{AuthController, CredentialStore, KeyringStore, MemoryStore};
use crate::copy::MessageCopy;
use crate::error::{EngineError, Result};
use crate::gateway::{
    GatewayConfig, GatewayEvent, GatewayHandle, MemberWatch, Ready, Subscribed, Subscriptions,
};
use crate::media::{HostPolicy, ImageRequest, MediaCache, PreparedImage};
use crate::rest::{DiscordHttp, upload_client};

#[derive(Clone, Debug, Default)]
pub struct SessionConfig {
    pub api_base: Option<String>,
    pub remote_auth_url: Option<String>,
    pub gateway_url: Option<String>,
    pub memory_store: bool,
    /// Discord locale such as `en-US`; defaults to `en-US`.
    pub locale: Option<String>,
    /// Base reconnect delay; defaults to one second (tests shrink it).
    pub reconnect_base: Option<Duration>,
    /// How long connecting to the gateway may take; defaults to 30 seconds.
    pub gateway_timeout: Option<Duration>,
    /// Directory for the media cache; `None` disables on-disk caching.
    pub cache_dir: Option<PathBuf>,
    /// The file for the copy of messages, if the user wants one. It is deleted at the end of a
    /// session whether they do or not.
    pub messages_file: Option<PathBuf>,
    /// Hosts media may be fetched from; defaults to Discord's CDN and proxy.
    pub media_hosts: Option<HostPolicy>,
}

/// The gateway connection, or the attempt to open one. There is at most one.
#[derive(Default)]
struct GatewaySlot {
    /// Ends the current connection or attempt.
    cancel: CancellationToken,
    handle: Option<Arc<GatewayHandle>>,
    /// Whose servers `Session::subscriptions` lists.
    user_id: Option<String>,
}

/// A Discord account session: authentication, REST operations and the gateway.
pub struct Session {
    auth: Arc<AuthController>,
    http: Arc<DiscordHttp>,
    media: Arc<MediaCache>,
    copy: Arc<MessageCopy>,
    /// Sends files to Discord's storage.
    uploads: Client,
    gateway_config: GatewayConfig,
    gateway: Mutex<GatewaySlot>,
    subscriptions: Subscriptions,
    /// Last ack token Discord returned, with the user it belongs to.
    pub(crate) ack_token: Mutex<Option<(String, Option<String>)>>,
    closed: CancellationToken,
}

impl Session {
    pub fn new(config: SessionConfig) -> Result<Self> {
        let locale = config.locale.unwrap_or_else(|| "en-US".into());
        let http = Arc::new(DiscordHttp::with_locale(config.api_base, &locale)?);
        let store: Arc<dyn CredentialStore> = if config.memory_store {
            Arc::new(MemoryStore::default())
        } else {
            Arc::new(KeyringStore::new())
        };
        let media = Arc::new(MediaCache::new(
            config.cache_dir,
            config.media_hosts.unwrap_or(HostPolicy::Discord),
        )?);
        let copy = Arc::new(MessageCopy::new(config.messages_file));
        let kept = Arc::clone(&copy);
        let cache = Arc::clone(&media);
        let auth = Arc::new(
            AuthController::new(Arc::clone(&http), store, config.remote_auth_url).with_cleanup(
                Arc::new(move || {
                    let copy = kept.clear();
                    cache.clear().and(copy)
                }),
            ),
        );
        let defaults = GatewayConfig::default();
        let gateway_config = GatewayConfig {
            url: config.gateway_url.unwrap_or(defaults.url),
            locale,
            reconnect_base: config.reconnect_base.unwrap_or(defaults.reconnect_base),
            ready_timeout: config.gateway_timeout.unwrap_or(defaults.ready_timeout),
        };
        Ok(Self {
            auth,
            http,
            media,
            copy,
            uploads: upload_client()?,
            gateway_config,
            gateway: Mutex::default(),
            subscriptions: Subscriptions::default(),
            ack_token: Mutex::new(None),
            closed: CancellationToken::new(),
        })
    }

    pub fn auth(&self) -> &Arc<AuthController> {
        &self.auth
    }

    pub(crate) fn copy(&self) -> &MessageCopy {
        &self.copy
    }

    pub(crate) fn http(&self) -> &DiscordHttp {
        &self.http
    }

    pub(crate) fn uploads(&self) -> &Client {
        &self.uploads
    }

    /// Cancel every running operation. The session can no longer authenticate afterwards.
    pub fn close(&self) {
        self.closed.cancel();
        self.disconnect_gateway();
        self.auth.begin_op();
        self.copy.close();
    }

    fn gateway_slot(&self) -> std::sync::MutexGuard<'_, GatewaySlot> {
        self.gateway.lock().expect("gateway slot poisoned")
    }

    fn current_gateway(&self) -> Option<Arc<GatewayHandle>> {
        self.gateway_slot().handle.clone()
    }

    /// Open the gateway and return the first READY. This replaces the previous connection or
    /// attempt, whose call returns [`EngineError::Cancelled`]. So do [`Self::close`],
    /// [`Self::disconnect_gateway`] and a logout.
    pub async fn connect_gateway(&self) -> Result<Ready> {
        let cancel = self.closed.child_token();
        if cancel.is_cancelled() {
            return Err(EngineError::Cancelled);
        }
        let user_id = self.auth.snapshot().user.map(|user| user.id);
        {
            let mut slot = self.gateway_slot();
            slot.cancel.cancel();
            if slot.user_id != user_id {
                *self.subscriptions.lock().expect("subscriptions poisoned") = Subscribed::default();
            }
            *slot = GatewaySlot {
                cancel: cancel.clone(),
                handle: None,
                user_id,
            };
        }
        let (handle, ready) = GatewayHandle::connect(
            self.gateway_config.clone(),
            Arc::clone(&self.auth),
            Arc::clone(&self.subscriptions),
            cancel.clone(),
        )
        .await?;
        let mut slot = self.gateway_slot();
        if cancel.is_cancelled() {
            return Err(EngineError::Cancelled);
        }
        slot.handle = Some(Arc::new(handle));
        Ok(ready)
    }

    /// Next gateway event; `None` when no gateway is running or it has stopped.
    pub async fn next_event(&self) -> Option<GatewayEvent> {
        let gateway = self.current_gateway()?;
        tokio::select! {
            _ = self.closed.cancelled() => None,
            event = gateway.next_event() => event,
        }
    }

    /// Ask for a guild's live events, on this connection and on every later one.
    pub fn subscribe_guild(&self, guild_id: String) {
        let added = self
            .subscriptions
            .lock()
            .expect("subscriptions poisoned")
            .guilds
            .insert(guild_id.clone());
        if added && let Some(gateway) = self.current_gateway() {
            gateway.subscribe_guild(guild_id);
        }
    }

    /// Say which members are on screen, on this connection and on every later one.
    pub fn watch_members(&self, watch: Option<MemberWatch>) {
        let changed: Vec<String> = {
            let mut subscribed = self.subscriptions.lock().expect("subscriptions poisoned");
            if subscribed.members == watch {
                return;
            }
            let guild_id = watch.as_ref().map(|watch| watch.guild_id.clone());
            subscribed.guilds.extend(guild_id.clone());
            let old = std::mem::replace(&mut subscribed.members, watch);
            let left = old
                .map(|old| old.guild_id)
                .filter(|id| Some(id) != guild_id.as_ref());
            left.into_iter().chain(guild_id).collect()
        };
        if let Some(gateway) = self.current_gateway() {
            for guild_id in changed {
                gateway.watch_members(guild_id);
            }
        }
    }

    pub fn disconnect_gateway(&self) {
        let mut slot = self.gateway_slot();
        slot.cancel.cancel();
        slot.handle = None;
    }

    fn token(&self) -> Result<SecretString> {
        if self.closed.is_cancelled() {
            return Err(EngineError::Cancelled);
        }
        self.auth.token().ok_or(EngineError::Unauthorized)
    }

    /// An authenticated request. A 401 answer ends the session.
    pub(crate) async fn call(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<&Value>,
    ) -> Result<Value> {
        let token = self.token()?;
        let result = tokio::select! {
            _ = self.closed.cancelled() => Err(EngineError::Cancelled),
            result = self.http.send(method, path, Some(&token), query, body) => result,
        };
        if matches!(result, Err(EngineError::Unauthorized)) {
            self.auth.invalidate_if_current(&token);
        }
        result
    }

    /// Download Discord-hosted media through the on-disk cache. Nothing is written to disk
    /// unless the session that asked for it is still signed in when the download ends.
    pub async fn fetch_media(&self, url: &str) -> Result<Vec<u8>> {
        self.until_closed(self.media.fetch(url, self.media_epoch()))
            .await
    }

    /// Download a picture like [`Self::fetch_media`] and decode it to the size asked for.
    pub async fn prepare_image(&self, request: ImageRequest) -> Result<PreparedImage> {
        self.until_closed(self.media.prepare(request, self.media_epoch()))
            .await
    }

    /// The epoch in which downloads may be stored; `None` while signed out.
    fn media_epoch(&self) -> Option<u64> {
        // Read before the token: a logout in between then makes the epoch stale.
        let epoch = self.media.epoch();
        self.auth.token().map(|_| epoch)
    }

    pub(crate) async fn until_closed<T>(&self, work: impl Future<Output = Result<T>>) -> Result<T> {
        tokio::select! {
            biased;
            _ = self.closed.cancelled() => Err(EngineError::Cancelled),
            result = work => result,
        }
    }

    /// Ask the gateway for guild members (role colours and nicknames of message authors).
    pub fn request_members(&self, guild_id: String, user_ids: Vec<String>) {
        if let Some(gateway) = self.current_gateway() {
            gateway.request_members(guild_id, user_ids);
        }
    }

    /// Ask the gateway whether a member is there and what they do.
    pub fn request_presence(&self, guild_id: String, user_id: String) {
        if let Some(gateway) = self.current_gateway() {
            gateway.request_presence(guild_id, user_id);
        }
    }

    /// Ask the gateway for guild members by the start of their names.
    pub fn search_members(&self, guild_id: String, query: String) {
        if let Some(gateway) = self.current_gateway() {
            gateway.search_members(guild_id, query);
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.close();
    }
}
