//! The bridge between the engine and TypeScript. It moves data and decides nothing.
//!
//! Answers are JSON bytes; their TypeScript types are generated from the engine. Failures are
//! JavaScript errors whose message is an `ErrorReport` as JSON.

mod changes;
mod errors;
mod log;

use std::path::PathBuf;
use std::sync::Arc;

use napi::bindgen_prelude::{Buffer, spawn};
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use tcord_engine::chat::{ChatStore, HistoryPage, to_json};
use tcord_engine::model::Emoji;
use tcord_engine::{
    Chat, EngineError, ImageRequest, MfaMethod, Notifier, OutgoingFile, SearchRequest, Session,
    SessionConfig, read_clipboard,
};
use tokio_util::sync::CancellationToken;
use tracing::level_filters::LevelFilter;

use errors::{guard, guard_async, thrown};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
struct Options {
    api_base: Option<String>,
    gateway_url: Option<String>,
    remote_auth_url: Option<String>,
    /// Keep the login in memory instead of the system keyring.
    memory_store: bool,
    locale: Option<String>,
    cache_dir: Option<PathBuf>,
    messages_file: Option<PathBuf>,
    log_file: Option<PathBuf>,
    /// `error`, `warn`, `info` (default), `debug` or `trace`.
    log_level: Option<String>,
}

/// One frame of an [`Image`], as rows of RGBA bytes.
#[napi(object)]
pub struct Frame {
    pub rgba: Buffer,
    pub milliseconds: u32,
}

#[napi(object)]
pub struct Image {
    pub width: u32,
    pub height: u32,
    pub source_width: u32,
    pub source_height: u32,
    pub frames: Vec<Frame>,
}

#[napi]
pub struct Engine {
    chat: Arc<Chat>,
    notifier: Notifier,
    /// Ends every running call.
    closed: CancellationToken,
}

fn json<T: Serialize>(value: &T) -> tcord_engine::Result<Buffer> {
    Ok(to_json(value)?.into_bytes().into())
}

impl Engine {
    fn start(options: &str) -> tcord_engine::Result<Self> {
        let invalid = |reason: String| EngineError::InvalidInput(reason);
        let options: Options =
            serde_json::from_str(options).map_err(|error| invalid(format!("options: {error}")))?;
        if let Some(path) = &options.log_file {
            let level = options.log_level.as_deref().unwrap_or("info");
            let level: LevelFilter = level
                .parse()
                .map_err(|_| invalid(format!("unknown log level: {level}")))?;
            log::start(path, level).map_err(|error| invalid(format!("log file: {error}")))?;
        }
        let session = Session::new(SessionConfig {
            api_base: options.api_base,
            gateway_url: options.gateway_url,
            remote_auth_url: options.remote_auth_url,
            memory_store: options.memory_store,
            locale: options.locale,
            cache_dir: options.cache_dir,
            messages_file: options.messages_file,
            ..SessionConfig::default()
        })?;
        Ok(Self {
            chat: Arc::new(Chat::new(Arc::new(session))),
            notifier: Notifier::default(),
            closed: CancellationToken::new(),
        })
    }

    /// Read something from the chat model.
    fn read<T: Serialize>(&self, read: impl FnOnce(&ChatStore) -> T) -> napi::Result<Buffer> {
        guard(|| json(&self.chat.read(read))).map_err(thrown)
    }

    fn run<T>(
        &self,
        work: impl Future<Output = tcord_engine::Result<T>>,
    ) -> impl Future<Output = napi::Result<T>> {
        // Boxed, because logging in makes for a large future.
        let work = Box::pin(work);
        let closed = self.closed.clone();
        async { guard_async(closed, work).await.map_err(thrown) }
    }
}

#[napi]
impl Engine {
    /// `options` is JSON.
    #[napi(constructor)]
    pub fn new(options: String) -> napi::Result<Self> {
        log::catch_panics();
        guard(|| Self::start(&options)).map_err(thrown)
    }

    /// Call `receive` with a JSON array for every batch of changes. To be called once.
    #[napi]
    pub fn on_changes(&self, receive: changes::Sink) {
        spawn(changes::forward(Arc::clone(&self.chat), receive));
    }

    /// End the connection and every running call. May be called at any time and repeatedly.
    #[napi]
    pub fn close(&self) -> napi::Result<()> {
        self.closed.cancel();
        guard(|| {
            self.chat.close();
            Ok(())
        })
        .map_err(thrown)
    }

    // ----- login ---------------------------------------------------------------------------

    #[napi]
    pub fn auth(&self) -> napi::Result<Buffer> {
        guard(|| json(&self.chat.session().auth().snapshot())).map_err(thrown)
    }

    /// Log in with the session kept in the system keyring, if there is one.
    #[napi]
    pub async fn resume(&self) -> napi::Result<Buffer> {
        let auth = self.chat.session().auth();
        self.run(async { json(&auth.resume().await) }).await
    }

    #[napi]
    pub async fn login_password(&self, login: String, password: String) -> napi::Result<Buffer> {
        let auth = self.chat.session().auth();
        self.run(async { json(&auth.login_password(&login, &password).await?) })
            .await
    }

    #[napi]
    pub async fn submit_mfa(&self, method: String, code: String) -> napi::Result<Buffer> {
        let auth = self.chat.session().auth();
        self.run(async {
            let method = MfaMethod::parse(&method)
                .ok_or_else(|| EngineError::InvalidInput("unknown two-factor method".into()))?;
            json(&auth.submit_mfa(method, &code).await?)
        })
        .await
    }

    /// Returns the phone number the code went to, as far as Discord shows it.
    #[napi]
    pub async fn send_mfa_sms(&self) -> napi::Result<Buffer> {
        let auth = self.chat.session().auth();
        self.run(async { json(&auth.send_mfa_sms().await?) }).await
    }

    /// Show a QR code. Its progress arrives as login changes.
    #[napi]
    pub async fn start_qr(&self) -> napi::Result<Buffer> {
        let auth = self.chat.session().auth();
        self.run(async { json(&auth.start_qr().await) }).await
    }

    #[napi]
    pub fn cancel_qr(&self) -> napi::Result<()> {
        guard(|| {
            self.chat.session().auth().cancel_qr();
            Ok(())
        })
        .map_err(thrown)
    }

    #[napi]
    pub async fn set_remember_session(&self, remember: bool) -> napi::Result<Buffer> {
        let auth = self.chat.session().auth();
        self.run(async { json(&auth.set_remember_session(remember).await) })
            .await
    }

    #[napi]
    pub async fn logout(&self) -> napi::Result<Buffer> {
        self.run(async {
            self.chat.logout().await;
            json(&self.chat.session().auth().snapshot())
        })
        .await
    }

    /// Connect to the gateway and fill the chat model.
    #[napi]
    pub async fn connect(&self) -> napi::Result<()> {
        self.run(self.chat.connect()).await
    }

    /// Give up the connection, or the attempt to connect, and stay logged in.
    #[napi]
    pub fn disconnect(&self) -> napi::Result<()> {
        guard(|| {
            self.chat.disconnect();
            Ok(())
        })
        .map_err(thrown)
    }

    // ----- reading -------------------------------------------------------------------------

    #[napi]
    pub fn me(&self) -> napi::Result<Buffer> {
        self.read(|store| store.me().cloned())
    }

    #[napi]
    pub fn guilds(&self) -> napi::Result<Buffer> {
        self.read(ChatStore::guilds)
    }

    /// The channels and threads of a server in display order.
    #[napi]
    pub fn guild_channels(&self, guild_id: String) -> napi::Result<Buffer> {
        self.read(|store| store.guild_channels(&guild_id))
    }

    /// Direct messages, most recent first.
    #[napi]
    pub fn private_channels(&self) -> napi::Result<Buffer> {
        self.read(ChatStore::private_channels)
    }

    /// Everything unread or with mentions, direct messages first, then server by server.
    #[napi]
    pub fn unread_channels(&self) -> napi::Result<Buffer> {
        self.read(ChatStore::unread_channels)
    }

    #[napi]
    pub fn channel(&self, channel_id: String) -> napi::Result<Buffer> {
        self.read(|store| store.channel(&channel_id))
    }

    #[napi]
    pub fn history(&self, channel_id: String) -> napi::Result<Buffer> {
        self.read(|store| store.history(&channel_id))
    }

    /// The servers' emoji that may be used in a channel.
    #[napi]
    pub fn emojis(&self, channel_id: String) -> napi::Result<Buffer> {
        self.read(|store| store.emojis(&channel_id))
    }

    /// Whom a message in a channel can mention, by a part of the name.
    #[napi]
    pub fn mentionables(&self, channel_id: String, query: String) -> napi::Result<Buffer> {
        self.read(|store| store.mentionables(&channel_id, &query))
    }

    /// Ask for the members of a channel's server whose name starts with `query`.
    #[napi]
    pub fn find_members(&self, channel_id: String, query: String) {
        self.chat.find_members(&channel_id, &query);
    }

    /// The pinned messages of a channel, as far as they were fetched.
    #[napi]
    pub fn pins(&self, channel_id: String) -> napi::Result<Buffer> {
        self.read(|store| store.pins(&channel_id))
    }

    /// `count` rows of the list of members beside a channel, from `start`.
    #[napi]
    pub fn member_list(&self, channel_id: String, start: u32, count: u32) -> napi::Result<Buffer> {
        self.read(|store| store.member_list(&channel_id, start, count))
    }

    /// Say which rows of that list are on screen, or with null that it is not.
    #[napi]
    pub fn watch_members(
        &self,
        channel_id: Option<String>,
        first: u32,
        last: u32,
    ) -> napi::Result<()> {
        guard(|| {
            self.chat.watch_members(channel_id.as_deref(), first, last);
            Ok(())
        })
        .map_err(thrown)
    }

    /// Whether somebody is there, and what they do.
    #[napi]
    pub fn presence(&self, user_id: String) -> napi::Result<Buffer> {
        self.read(|store| store.presence(&user_id))
    }

    /// What is known about somebody without asking Discord, or null.
    #[napi]
    pub fn person(&self, user_id: String, guild_id: Option<String>) -> napi::Result<Buffer> {
        self.read(|store| store.person(&user_id, guild_id.as_deref()))
    }

    /// The messages Discord does not have, with their files.
    #[napi]
    pub fn unsent(&self) -> napi::Result<Buffer> {
        guard(|| json(&self.chat.unsent())).map_err(thrown)
    }

    /// The messages of the last days that mention the user.
    #[napi]
    pub fn mentions(&self) -> napi::Result<Buffer> {
        self.read(ChatStore::mentions)
    }

    #[napi]
    pub fn typing_users(&self, channel_id: String) -> napi::Result<Buffer> {
        self.read(|store| store.typing_users(&channel_id, std::time::Instant::now()))
    }

    // ----- actions -------------------------------------------------------------------------

    /// Say which channel is on screen; `null` for none.
    #[napi]
    pub fn open(&self, channel_ids: Vec<String>) -> napi::Result<()> {
        guard(|| {
            self.chat.open(channel_ids);
            Ok(())
        })
        .map_err(thrown)
    }

    #[napi]
    /// `page` is `newest`, `older`, `newer`, or `around` the message `around`.
    pub async fn load_history(
        &self,
        channel_id: String,
        page: String,
        around: Option<String>,
    ) -> napi::Result<()> {
        self.run(async {
            let page = match (page.as_str(), around) {
                ("newest", _) => HistoryPage::Newest,
                ("older", _) => HistoryPage::Older,
                ("newer", _) => HistoryPage::Newer,
                ("around", Some(id)) => HistoryPage::Around(id),
                _ => return Err(EngineError::InvalidInput(format!("history page: {page}"))),
            };
            self.chat.load_history(&channel_id, &page).await
        })
        .await
    }

    /// Search through Discord, or with `more` fetch the next page of the last search. `request` is
    /// a `SearchRequest` as JSON.
    #[napi]
    pub async fn search(&self, request: String, more: bool) -> napi::Result<()> {
        self.run(async {
            let request: SearchRequest = serde_json::from_str(&request)
                .map_err(|error| EngineError::InvalidInput(format!("search: {error}")))?;
            self.chat.search(&request, more).await
        })
        .await
    }

    /// Keep a copy of the messages that are loaded, or delete the one there is.
    #[napi]
    pub fn keep_messages(&self, keep: bool) -> napi::Result<()> {
        guard(|| {
            self.chat.keep_messages(keep);
            Ok(())
        })
        .map_err(thrown)
    }

    /// What the last search found.
    #[napi]
    pub fn found(&self) -> napi::Result<Buffer> {
        self.read(ChatStore::found)
    }

    /// Fetch the pinned messages of a channel, or with `older` the ones after those known.
    #[napi]
    pub async fn load_pins(&self, channel_id: String, older: bool) -> napi::Result<()> {
        self.run(self.chat.load_pins(&channel_id, older)).await
    }

    /// Ask Discord about somebody, in general or in a server.
    #[napi]
    pub async fn load_profile(
        &self,
        user_id: String,
        guild_id: Option<String>,
    ) -> napi::Result<Buffer> {
        self.run(async {
            json(
                &self
                    .chat
                    .load_profile(&user_id, guild_id.as_deref())
                    .await?,
            )
        })
        .await
    }

    /// Replace the user's votes in a poll; none takes them back.
    #[napi]
    pub async fn vote(
        &self,
        channel_id: String,
        message_id: String,
        answers: Vec<u32>,
    ) -> napi::Result<()> {
        self.run(self.chat.vote(&channel_id, &message_id, answers))
            .await
    }

    /// Use a button of an app, or choose `values` in a menu.
    #[napi]
    pub async fn interact(
        &self,
        channel_id: String,
        message_id: String,
        custom_id: String,
        values: Vec<String>,
    ) -> napi::Result<()> {
        self.run(
            self.chat
                .interact(&channel_id, &message_id, &custom_id, values),
        )
        .await
    }

    /// Pin a message (`pinned`), or take it off.
    #[napi]
    pub async fn pin(
        &self,
        channel_id: String,
        message_id: String,
        pinned: bool,
    ) -> napi::Result<()> {
        self.run(self.chat.pin(&channel_id, &message_id, pinned))
            .await
    }

    #[napi]
    pub async fn load_mentions(&self, older: bool) -> napi::Result<()> {
        self.run(self.chat.load_mentions(older)).await
    }

    #[napi]
    pub async fn load_threads(
        &self,
        channel_id: String,
        archived: bool,
        offset: u32,
    ) -> napi::Result<Buffer> {
        self.run(async {
            json(
                &self
                    .chat
                    .load_threads(&channel_id, archived, offset)
                    .await?,
            )
        })
        .await
    }

    #[napi]
    pub async fn send(
        &self,
        channel_id: String,
        content: String,
        reply_to: Option<String>,
        files: String,
    ) -> napi::Result<()> {
        self.run(async {
            let files: Vec<OutgoingFile> = serde_json::from_str(&files)
                .map_err(|error| EngineError::InvalidInput(format!("files: {error}")))?;
            self.chat
                .send(&channel_id, &content, reply_to.as_deref(), files)
                .await
        })
        .await
    }

    /// What the desktop's clipboard holds. A picture is written to `picture`.
    #[napi]
    pub async fn clipboard(&self, picture: String) -> napi::Result<Buffer> {
        self.run(async { json(&read_clipboard(picture.into()).await?) })
            .await
    }

    #[napi]
    pub async fn retry(&self, nonce: String) -> napi::Result<()> {
        self.run(self.chat.retry(&nonce)).await
    }

    #[napi]
    pub fn discard(&self, nonce: String) -> napi::Result<()> {
        guard(|| {
            self.chat.discard(&nonce);
            Ok(())
        })
        .map_err(thrown)
    }

    #[napi]
    pub async fn edit(
        &self,
        channel_id: String,
        message_id: String,
        content: String,
    ) -> napi::Result<()> {
        self.run(self.chat.edit(&channel_id, &message_id, &content))
            .await
    }

    #[napi]
    pub async fn delete(&self, channel_id: String, message_id: String) -> napi::Result<()> {
        self.run(self.chat.delete(&channel_id, &message_id)).await
    }

    /// React to a message (`added`), or take that back. `emoji` is an `Emoji` as JSON.
    #[napi]
    pub async fn react(
        &self,
        channel_id: String,
        message_id: String,
        emoji: String,
        added: bool,
    ) -> napi::Result<()> {
        self.run(async {
            let emoji: Emoji = serde_json::from_str(&emoji)
                .map_err(|error| EngineError::InvalidInput(format!("emoji: {error}")))?;
            self.chat
                .react(&channel_id, &message_id, emoji, added)
                .await
        })
        .await
    }

    #[napi]
    pub async fn mark_read(&self, channel_id: String, message_id: String) -> napi::Result<()> {
        self.run(self.chat.mark_read(&channel_id, &message_id))
            .await
    }

    #[napi]
    pub async fn mark_all_read(&self, channel_ids: Vec<String>) -> napi::Result<()> {
        self.run(self.chat.mark_all_read(&channel_ids)).await
    }

    #[napi]
    pub async fn mark_unread(&self, channel_id: String, message_id: String) -> napi::Result<()> {
        self.run(self.chat.mark_unread(&channel_id, &message_id))
            .await
    }

    /// `seconds` is -1 for a mute without an end and `null` to end one.
    #[napi]
    pub async fn mute_guild(&self, guild_id: String, seconds: Option<i64>) -> napi::Result<()> {
        self.run(self.chat.mute_guild(&guild_id, seconds)).await
    }

    /// Like `mute_guild`, for a channel, category, conversation or thread.
    #[napi]
    pub async fn mute_channel(&self, channel_id: String, seconds: Option<i64>) -> napi::Result<()> {
        self.run(self.chat.mute_channel(&channel_id, seconds)).await
    }

    /// Tell others that the user is typing.
    #[napi]
    pub async fn typing(&self, channel_id: String) -> napi::Result<()> {
        self.run(self.chat.session().trigger_typing(&channel_id))
            .await
    }

    /// Show a notification on the desktop, instead of the last one with the same `key`.
    #[napi]
    pub async fn notify(&self, key: String, title: String, body: String) -> napi::Result<()> {
        self.run(self.notifier.show(key, title, body)).await
    }

    /// `request` is an `ImageRequest` as JSON.
    #[napi]
    pub async fn prepare_image(&self, request: String) -> napi::Result<Image> {
        self.run(async {
            let request: ImageRequest = serde_json::from_str(&request)
                .map_err(|error| EngineError::InvalidInput(format!("image request: {error}")))?;
            let image = self.chat.session().prepare_image(request).await?;
            Ok(Image {
                width: image.width,
                height: image.height,
                source_width: image.source_width,
                source_height: image.source_height,
                frames: image
                    .frames
                    .into_iter()
                    .map(|frame| Frame {
                        rgba: frame.rgba.into(),
                        milliseconds: frame.milliseconds,
                    })
                    .collect(),
            })
        })
        .await
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        // The task that forwards changes keeps the chat alive until it is closed.
        self.closed.cancel();
        let _ = guard(|| {
            self.chat.close();
            Ok(())
        });
    }
}
