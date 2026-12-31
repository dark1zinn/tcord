//! Connects the model to Discord: feeds it gateway events and performs the user's actions.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;

use super::changes::Change;
use super::files::WaitingFiles;
use super::history::{HISTORY_PAGE, HistoryPage};
use super::members::parts;
use super::store::ChatStore;
use super::view::{ProfileView, SendState, Unsent};
use crate::auth::AuthKind;
use crate::error::{EngineError, Result};
use crate::gateway::outbox::{Next, Outbox};
use crate::gateway::{AppAnswer, ConnectionStatus, GatewayEvent, MemberWatch};
use crate::limits::server_seconds;
use crate::model::{Attachment, Emoji, Message, MessageReference, Timestamp};
use crate::rest::{
    OutgoingFile, SearchRequest, UploadedFile, generate_nonce, size_of, validate_message,
};
use crate::session::Session;

/// Changes kept for an interface that does not read them; then one [`Change::Reset`] replaces
/// them all.
const CHANGE_BUFFER: usize = 4096;
/// Most changes handed over at once.
const CHANGE_BATCH: usize = 256;
/// How often the progress of an upload is shown.
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
const MENTIONS_PAGE: u32 = 25;
/// An app has to answer in three seconds, or Discord says that it failed.
const APP_ANSWERS_IN: Duration = Duration::from_secs(8);
/// How often to look for mutes that ended. No timer for each: they stand still while the computer
/// sleeps.
const MUTES_EVERY: Duration = Duration::from_secs(30);

/// What [`Chat::load_threads`] fetched. The threads themselves are in the model.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct ThreadsLoaded {
    pub has_more: bool,
    /// Offset of the next page.
    pub next_offset: u32,
}

struct Shared {
    session: Arc<Session>,
    store: Mutex<ChatStore>,
    changes: Outbox<Change>,
    files: WaitingFiles,
    /// Who waits for the answer of an app, by nonce.
    asked: Mutex<HashMap<String, oneshot::Sender<AppAnswer>>>,
    /// The user wants a copy of the messages.
    keeps: AtomicBool,
    /// Version of the last login state handed over.
    auth_seen: AtomicU64,
}

/// The live chat model of one [`Session`].
pub struct Chat {
    shared: Arc<Shared>,
    /// Applies gateway events until the connection ends.
    pump: Mutex<Option<JoinHandle<()>>>,
}

impl Shared {
    fn store(&self) -> MutexGuard<'_, ChatStore> {
        self.store.lock().expect("chat model poisoned")
    }

    fn asked(&self) -> MutexGuard<'_, HashMap<String, oneshot::Sender<AppAnswer>>> {
        self.asked.lock().expect("asked apps poisoned")
    }

    /// Change the model and tell the interface. Changes are queued under the lock, so they
    /// arrive in the order in which they happened.
    fn update(&self, change: impl FnOnce(&mut ChatStore) -> Vec<Change>) {
        let mut store = self.store();
        for change in change(&mut store) {
            if change == Change::SessionEnded {
                self.changes.push_essential(change);
            } else {
                self.changes.push(change);
            }
        }
        // Under the lock too, so that a deletion never overtakes its message.
        let notes = store.drain_notes();
        if !notes.is_empty() {
            self.session.copy().note(notes);
        }
    }

    async fn pump(&self) {
        let mut mutes = tokio::time::interval(MUTES_EVERY);
        mutes.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            let typing_ends = self.store().typing_ends();
            let typing_ended = async {
                match typing_ends {
                    Some(at) => tokio::time::sleep_until(at.into()).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                event = self.session.next_event() => match event {
                    Some(GatewayEvent::Interaction { nonce, answer }) => {
                        if let Some(waiting) = self.asked().remove(&nonce) {
                            let _ = waiting.send(answer);
                        }
                    }
                    Some(event) => self.update(|store| store.apply(event, Instant::now())),
                    None => break,
                },
                _ = typing_ended => self.update(|store| store.expire_typing(Instant::now())),
                _ = mutes.tick() => self.update(|store| store.expire_mutes(Timestamp::now())),
            }
        }
        // The connection is over for good. Without a session its data has to go as well.
        let signed_in = self.session.auth().snapshot().kind == AuthKind::Authenticated;
        self.update(|store| {
            if signed_in || store.me().is_none() {
                Vec::new()
            } else {
                store.clear()
            }
        });
    }

    async fn deliver(&self, message: &Message) -> Result<()> {
        let reference = message.referenced.as_ref().map(|replied| MessageReference {
            message_id: replied.id.clone(),
            channel_id: replied.channel_id.clone(),
            guild_id: replied.guild_id.clone(),
        });
        let nonce = message.id.clone();
        let sent = async {
            let uploaded = self.upload(message).await?;
            self.session
                .send_message(
                    &message.channel_id,
                    &message.content,
                    reference,
                    Some(nonce.clone()),
                    &uploaded,
                )
                .await
        };
        match sent.await {
            Ok(sent) => {
                self.files.forget(&nonce);
                self.update(|store| store.confirm_outgoing(&nonce, sent));
                Ok(())
            }
            Err(error) => {
                // Discord may not know the files any more; then the next try has to send them.
                if matches!(&error, EngineError::Http { status, .. } if *status < 500) {
                    self.files.set_uploaded(&nonce, None);
                }
                self.update(|store| {
                    let mut changes = store.fail_outgoing(&nonce);
                    if let EngineError::RateLimited { retry_after, .. } = &error
                        && let Some(wait) = server_seconds(*retry_after)
                    {
                        changes.extend(store.slowed(&message.channel_id, wait));
                    }
                    changes
                });
                Err(error)
            }
        }
    }

    /// Send the files of a message, unless an earlier attempt did.
    async fn upload(&self, message: &Message) -> Result<Vec<UploadedFile>> {
        let nonce = &message.id;
        let Some(waiting) = self.files.get(nonce) else {
            return Ok(Vec::new());
        };
        if let Some(uploaded) = waiting.uploaded {
            return Ok(uploaded);
        }
        // What was shown last, and when.
        let shown = Mutex::new((0, Instant::now()));
        let progress = |sent: u64, total: u64| {
            let percent = u8::try_from(sent * 100 / total.max(1)).unwrap_or(100);
            let mut shown = shown.lock().expect("progress poisoned");
            if percent != shown.0 && (shown.1.elapsed() >= PROGRESS_EVERY || percent == 100) {
                *shown = (percent, Instant::now());
                self.update(|store| store.set_uploaded(nonce, percent));
            }
        };
        let work = self
            .session
            .upload(&message.channel_id, &waiting.files, &progress);
        let uploaded = tokio::select! {
            () = waiting.cancel.cancelled() => Err(EngineError::Cancelled),
            result = self.session.until_closed(work) => result,
        }?;
        self.files.set_uploaded(nonce, Some(uploaded.clone()));
        Ok(uploaded)
    }
}

impl Chat {
    pub fn new(session: Arc<Session>) -> Self {
        let auth_seen = AtomicU64::new(session.auth().snapshot().version);
        Self {
            shared: Arc::new(Shared {
                auth_seen,
                session,
                store: Mutex::new(ChatStore::default()),
                changes: Outbox::new(CHANGE_BUFFER),
                files: WaitingFiles::default(),
                asked: Mutex::default(),
                keeps: AtomicBool::new(false),
            }),
            pump: Mutex::new(None),
        }
    }

    pub fn session(&self) -> &Arc<Session> {
        &self.shared.session
    }

    /// Look at the model. Keep `read` short: gateway events wait for it.
    pub fn read<R>(&self, read: impl FnOnce(&ChatStore) -> R) -> R {
        read(&self.shared.store())
    }

    /// The next changes, waiting for the first one. `None` after [`Self::close`]. Dropping the
    /// future loses nothing.
    pub async fn next_changes(&self) -> Option<Vec<Change>> {
        let seen = self.shared.auth_seen.load(Ordering::Relaxed);
        tokio::select! {
            biased;
            batch = self.shared.changes.next_batch(CHANGE_BATCH) => {
                let changes = batch?.into_iter().map(|next| match next {
                    Next::Item(change) => change,
                    Next::Lagged | Next::Closed => Change::Reset,
                });
                Some(changes.collect())
            }
            snapshot = self.session().auth().wait_change(seen) => {
                self.shared.auth_seen.store(snapshot.version, Ordering::Relaxed);
                Some(vec![Change::Auth { snapshot: Box::new(snapshot) }])
            }
        }
    }

    /// Connect to the gateway and fill the model. Replaces the current connection.
    pub async fn connect(&self) -> Result<()> {
        self.set_pump(None);
        self.set_status(ConnectionStatus::Connecting);
        let ready = match self.session().connect_gateway().await {
            Ok(ready) => ready,
            Err(error) => {
                // Cancelled: whoever cancelled it decides what the state is now.
                if error != EngineError::Cancelled {
                    self.set_status(ConnectionStatus::Disconnected);
                }
                return Err(error);
            }
        };
        self.shared.update(|store| store.load_ready(ready));
        self.open_copy();
        let shared = Arc::clone(&self.shared);
        self.set_pump(Some(tokio::spawn(async move { shared.pump().await })));
        Ok(())
    }

    /// Keep a copy of the messages that are loaded, or delete the one there is.
    pub fn keep_messages(&self, keep: bool) {
        self.shared.keeps.store(keep, Ordering::Relaxed);
        if keep {
            self.open_copy();
        } else {
            self.shared.store().take_notes(false);
            if let Err(error) = self.session().copy().clear() {
                tracing::warn!(%error, "the message copy could not be deleted");
            }
        }
    }

    fn open_copy(&self) {
        let mut store = self.shared.store();
        let user_id = store.me().map(|me| me.id.clone());
        if self.shared.keeps.load(Ordering::Relaxed)
            && let Some(user_id) = user_id
        {
            self.session().copy().open(&user_id);
            store.take_notes(true);
        }
    }

    fn set_status(&self, status: ConnectionStatus) {
        self.apply(GatewayEvent::Status {
            status,
            retry_in: None,
        });
    }

    fn set_pump(&self, pump: Option<JoinHandle<()>>) {
        let mut slot = self.pump.lock().expect("pump slot poisoned");
        if let Some(previous) = std::mem::replace(&mut *slot, pump) {
            previous.abort();
        }
    }

    /// Give up the connection or the attempt to connect, and stay logged in.
    pub fn disconnect(&self) {
        self.set_pump(None);
        self.session().disconnect_gateway();
        self.set_status(ConnectionStatus::Disconnected);
    }

    /// End the connection and every running call. [`Self::next_changes`] ends once the
    /// remaining changes are read.
    pub fn close(&self) {
        self.set_pump(None);
        self.session().close();
        self.shared.changes.close();
    }

    /// End the session everywhere and forget its data.
    pub async fn logout(&self) {
        self.session().auth().logout().await;
        self.set_pump(None);
        self.shared.files.clear();
        self.shared.update(|store| {
            if store.me().is_some() {
                store.clear()
            } else {
                Vec::new()
            }
        });
    }

    /// Ask Discord for the members of a channel's server whose name starts with `query`. They
    /// arrive as [`Change::Members`]; then [`ChatStore::mentionables`] knows them.
    pub fn find_members(&self, channel_id: &str, query: &str) {
        let query = query.trim();
        let guild_id = self
            .read(|store| store.channel(channel_id))
            .and_then(|item| item.channel.guild_id);
        if let Some(guild_id) = guild_id
            && !query.is_empty()
        {
            self.session().search_members(guild_id, query.to_owned());
        }
    }

    /// Use a button of an app, or choose `values` in a menu. Returns when the app did its part.
    pub async fn interact(
        &self,
        channel_id: &str,
        message_id: &str,
        custom_id: &str,
        values: Vec<String>,
    ) -> Result<()> {
        let interaction =
            self.read(|store| store.interaction(channel_id, message_id, custom_id, values))?;
        let (sender, answer) = oneshot::channel();
        let nonce = interaction.nonce.clone();
        self.shared.asked().insert(nonce.clone(), sender);
        let answered = async {
            self.session().interact(&interaction).await?;
            match tokio::time::timeout(APP_ANSWERS_IN, answer).await {
                Ok(Ok(AppAnswer::Failed)) => Err(EngineError::AppFailed),
                Ok(Ok(AppAnswer::Form)) => Err(EngineError::NeedsForm),
                // Discord took it. If its word about the app got lost, that is no failure.
                _ => Ok(()),
            }
        };
        let answered = self.session().until_closed(answered).await;
        self.shared.asked().remove(&nonce);
        answered
    }

    /// Replace the user's votes in a poll; none takes them back.
    pub async fn vote(&self, channel_id: &str, message_id: &str, answers: Vec<u32>) -> Result<()> {
        let (me, before) = self.read(|store| {
            let me = store.me().map(|me| me.id.clone());
            (me, store.votes(channel_id, message_id))
        });
        let user_id = me.ok_or(EngineError::Unauthorized)?;
        let before = before.ok_or(EngineError::NotFound)?;
        let change = |from: &[u32], to: &[u32]| {
            let vote = |answer_id: u32, added| GatewayEvent::PollVote {
                channel_id: channel_id.to_owned(),
                message_id: message_id.to_owned(),
                user_id: user_id.clone(),
                answer_id,
                added,
            };
            let gone = from.iter().filter(|id| !to.contains(id));
            let new = to.iter().filter(|id| !from.contains(id));
            let all = gone
                .map(|id| vote(*id, false))
                .chain(new.map(|id| vote(*id, true)));
            all.for_each(|event| self.apply(event));
        };
        change(&before, &answers);
        let answered = self.session().vote(channel_id, message_id, &answers).await;
        if answered.is_err() {
            change(&answers, &before);
        }
        answered
    }

    /// Say which channels are on screen. The live events of their servers are asked for.
    pub fn open(&self, channel_ids: Vec<String>) {
        let guild_ids: Vec<String> = channel_ids
            .iter()
            .filter_map(|id| self.guild_of(id))
            .collect();
        self.shared.store().set_active(channel_ids);
        for guild_id in guild_ids {
            self.session().subscribe_guild(guild_id);
        }
    }

    /// Say which rows of the list of members beside a channel are on screen; only those are
    /// fetched and kept up to date. `None` when there is no such list on screen.
    pub fn watch_members(&self, channel_id: Option<&str>, first: u32, last: u32) {
        let place = self.shared.store().watch_members(channel_id);
        let watch = place.map(|(guild_id, channel_id)| MemberWatch {
            guild_id,
            channel_id,
            ranges: parts(first, last),
        });
        self.session().watch_members(watch);
    }

    /// Fetch the newest page of a history, or with `older` the page before what is cached.
    pub async fn load_history(&self, channel_id: &str, page: &HistoryPage) -> Result<()> {
        let (from, part) = {
            let mut store = self.shared.store();
            store.begin_history(channel_id, page);
            let from = match page {
                HistoryPage::Newest => None,
                HistoryPage::Older => store.oldest_sent(channel_id).map(|id| ("before", id)),
                HistoryPage::Newer => store.newest_sent(channel_id).map(|id| ("after", id)),
                HistoryPage::Around(id) => Some(("around", id.as_str())),
            };
            let from = from.map(|(direction, id)| (direction, id.to_owned()));
            (from, store.part(channel_id))
        };
        // Without a message to start from, there is nothing but the newest page.
        let page = if from.is_some() {
            page
        } else {
            &HistoryPage::Newest
        };
        let anchor = from
            .as_ref()
            .map(|(direction, id)| (*direction, id.as_str()));
        let messages = self
            .session()
            .fetch_messages(channel_id, anchor, HISTORY_PAGE)
            .await?;
        let full = messages.len() == HISTORY_PAGE as usize;
        let people = people_in(messages.iter());
        self.update_with_people(self.guild_of(channel_id), people, |store| {
            let continues = matches!(page, HistoryPage::Older | HistoryPage::Newer);
            if continues && store.part(channel_id) != part {
                return Vec::new(); // the user jumped somewhere else meanwhile
            }
            store.set_history(channel_id, page, messages, full)
        });
        Ok(())
    }

    /// Ask Discord about a person, for the server that is on screen, and whether they are there.
    pub async fn load_profile(&self, user_id: &str, guild_id: Option<&str>) -> Result<ProfileView> {
        if let Some(guild_id) = guild_id {
            self.session()
                .request_presence(guild_id.to_owned(), user_id.to_owned());
        }
        let profile = self.session().fetch_profile(user_id, guild_id).await?;
        let mut shown = None;
        self.shared.update(|store| {
            let (view, changes) = store.put_profile(profile, guild_id);
            shown = Some(view);
            changes
        });
        shown.ok_or(EngineError::Cancelled)
    }

    fn guild_of(&self, channel_id: &str) -> Option<String> {
        self.read(|store| store.channel(channel_id))
            .and_then(|item| item.channel.guild_id)
    }

    /// Change the model with messages from a request. They carry no nicknames or roles, so ask the
    /// gateway for those of `people`.
    fn update_with_people(
        &self,
        guild_id: Option<String>,
        people: Vec<String>,
        change: impl FnOnce(&mut ChatStore) -> Vec<Change>,
    ) {
        let mut request = None;
        self.shared.update(|store| {
            let changes = change(store);
            request = guild_id.map(|guild_id| {
                let missing = store.missing_members(&guild_id, people.iter().map(String::as_str));
                (guild_id, missing)
            });
            changes
        });
        if let Some((guild_id, missing)) = request {
            self.session().request_members(guild_id, missing);
        }
    }

    /// Send a message with files. It shows up at once as pending; when this fails it stays as
    /// failed, to be sent again with [`Self::retry`] or dropped with [`Self::discard`].
    pub async fn send(
        &self,
        channel_id: &str,
        content: &str,
        reply_to: Option<&str>,
        files: Vec<OutgoingFile>,
    ) -> Result<()> {
        validate_message(content, files.len())?;
        let mut attachments = Vec::with_capacity(files.len());
        for file in &files {
            attachments.push(Attachment {
                filename: file.name.clone(),
                url: String::new(),
                proxy_url: None,
                size: size_of(&file.path).await?,
                content_type: None,
                width: None,
                height: None,
                description: None,
                seconds: None,
                spoiler: false,
            });
        }
        let nonce = generate_nonce();
        let message = {
            let store = self.shared.store();
            let author = store.me().cloned().ok_or(EngineError::Unauthorized)?;
            let referenced = match reply_to {
                Some(id) => {
                    let replied = store.message(channel_id, id).cloned();
                    Some(Box::new(replied.ok_or(EngineError::NotFound)?))
                }
                None => None,
            };
            Message {
                id: nonce.clone(),
                channel_id: channel_id.to_owned(),
                guild_id: None,
                author,
                member: None,
                content: content.to_owned(),
                timestamp: Timestamp::now(),
                edited_timestamp: None,
                kind: if referenced.is_some() { 19 } else { 0 },
                flags: 0,
                mentions: Vec::new(),
                mention_role_ids: Vec::new(),
                mention_everyone: false,
                attachments,
                embeds: Vec::new(),
                components: Vec::new(),
                stickers: Vec::new(),
                referenced,
                origin: None,
                snapshots: Vec::new(),
                reactions: None,
                poll: None,
                call: None,
                subscription: None,
                product_name: None,
                application_name: None,
                application_id: None,
                thread: None,
                nonce: Some(nonce.clone()),
                pinned: false,
            }
        };
        if !files.is_empty() {
            self.shared.files.put(nonce, files);
        }
        self.deliver(message).await
    }

    /// Send a failed message again. The nonce stays the same, so Discord never posts it twice.
    pub async fn retry(&self, nonce: &str) -> Result<()> {
        let message = {
            let store = self.shared.store();
            match store.outgoing(nonce) {
                Some((message, SendState::Failed)) => message.clone(),
                _ => return Err(EngineError::NotFound),
            }
        };
        self.shared.files.renew(nonce);
        self.deliver(message).await
    }

    async fn deliver(&self, message: Message) -> Result<()> {
        self.shared
            .update(|store| store.add_outgoing(message.clone()));
        let shared = Arc::clone(&self.shared);
        // Its own task: a caller that stops waiting must not leave it pending forever.
        tokio::spawn(async move { shared.deliver(&message).await })
            .await
            .unwrap_or(Err(EngineError::Cancelled))
    }

    /// The messages Discord does not have, oldest first: failed or on their way.
    pub fn unsent(&self) -> Vec<Unsent> {
        let messages = self.read(ChatStore::unsent);
        messages
            .into_iter()
            .map(|message| Unsent {
                files: self.shared.files.of(&message.message.id),
                message,
            })
            .collect()
    }

    /// Drop a failed message. One whose files are on their way stops and counts as failed.
    pub fn discard(&self, nonce: &str) {
        let state = self.read(|store| store.outgoing(nonce).map(|(_, state)| state));
        match state {
            Some(SendState::Failed) => {
                self.shared.files.forget(nonce);
                self.shared.update(|store| store.discard_outgoing(nonce));
            }
            Some(_) => self.shared.files.cancel(nonce),
            None => {}
        }
    }

    pub async fn edit(&self, channel_id: &str, message_id: &str, content: &str) -> Result<()> {
        let edited = self
            .session()
            .edit_message(channel_id, message_id, content)
            .await?;
        self.apply(GatewayEvent::MessageUpdate(Box::new(edited)));
        Ok(())
    }

    pub async fn delete(&self, channel_id: &str, message_id: &str) -> Result<()> {
        self.session()
            .delete_message(channel_id, message_id)
            .await?;
        self.shared
            .update(|store| store.deleted(channel_id, message_id));
        Ok(())
    }

    /// React to a message (`added`), or take that back. It shows at once, until Discord refuses.
    pub async fn react(
        &self,
        channel_id: &str,
        message_id: &str,
        emoji: Emoji,
        added: bool,
    ) -> Result<()> {
        let me = self.read(|store| store.me().map(|me| me.id.clone()));
        let user_id = me.ok_or(EngineError::Unauthorized)?;
        let reaction = |added| GatewayEvent::Reaction {
            channel_id: channel_id.to_owned(),
            message_id: message_id.to_owned(),
            user_id: user_id.clone(),
            emoji: emoji.clone(),
            added,
        };
        self.apply(reaction(added));
        let answer = self
            .session()
            .react(channel_id, message_id, &emoji, added)
            .await;
        if answer.is_err() {
            self.apply(reaction(!added));
        }
        answer
    }

    /// Everything up to `message_id` was seen. Tells Discord only when that is news.
    /// Search through Discord, or with `more` fetch the next page of the last search. Fails with
    /// [`EngineError::NotIndexed`] while Discord prepares the search.
    pub async fn search(&self, request: &SearchRequest, more: bool) -> Result<()> {
        let (mut number, offset) = self.read(ChatStore::next_found);
        let offset = if more { offset } else { 0 };
        if !more {
            self.shared.update(|store| {
                number = store.begin_search();
                vec![Change::Found]
            });
        }
        // The copy answers at once, also without a connection.
        if !more && let Some(copied) = self.session().copy().find(request).await {
            self.shared.update(|store| store.set_copied(number, copied));
        }
        let page = self.session().search(request, offset).await?;
        let people = people_in(page.messages.iter());
        self.update_with_people(request.guild_id.clone(), people, |store| {
            store.set_found(number, page)
        });
        Ok(())
    }

    /// Fetch the pinned messages of a channel, or with `older` the ones after those known.
    pub async fn load_pins(&self, channel_id: &str, older: bool) -> Result<()> {
        let before = self
            .read(|store| store.oldest_pin(channel_id))
            .filter(|_| older);
        let (page, has_more) = self.session().fetch_pins(channel_id, before).await?;
        let people = people_in(page.iter().map(|(_, message)| message));
        self.update_with_people(self.guild_of(channel_id), people, |store| {
            store.set_pins(channel_id, page, before.is_some(), has_more)
        });
        Ok(())
    }

    /// Pin a message (`pinned`), or take it off.
    pub async fn pin(&self, channel_id: &str, message_id: &str, pinned: bool) -> Result<()> {
        self.session()
            .pin_message(channel_id, message_id, pinned)
            .await?;
        self.shared
            .update(|store| store.set_pinned(channel_id, message_id, pinned));
        Ok(())
    }

    pub async fn mark_read(&self, channel_id: &str, message_id: &str) -> Result<()> {
        let mut news = false;
        self.shared.update(|store| {
            let changes = store.mark_read(channel_id, message_id);
            news = !changes.is_empty();
            changes
        });
        if news {
            self.session().ack_message(channel_id, message_id).await?;
        }
        Ok(())
    }

    /// Everything in these channels was seen.
    pub async fn mark_all_read(&self, channel_ids: &[String]) -> Result<()> {
        let mut read = Vec::new();
        self.shared.update(|store| {
            let (changes, newest) = store.mark_all_read(channel_ids);
            read = newest;
            changes
        });
        self.session().ack_messages(&read).await
    }

    /// Count `message_id` and everything after it as unread again.
    pub async fn mark_unread(&self, channel_id: &str, message_id: &str) -> Result<()> {
        let mut state = None;
        self.shared.update(|store| {
            let (changes, read, mentions) = store.mark_unread(channel_id, message_id);
            state = Some((read, mentions));
            changes
        });
        let (read, mentions) = state.unwrap_or_default();
        self.session()
            .ack_back_to(channel_id, &read, mentions)
            .await
    }

    /// Fetch the newest messages that mention the user, or with `older` the ones before those.
    pub async fn load_mentions(&self, older: bool) -> Result<()> {
        let oldest = || self.read(|store| store.oldest_mention().map(str::to_owned));
        let before = if older { oldest() } else { None };
        let page = self
            .session()
            .fetch_mentions(before.as_deref(), MENTIONS_PAGE)
            .await?;
        let full = page.len() == MENTIONS_PAGE as usize;
        self.shared
            .update(|store| store.set_mentions(page, before.is_some(), full));
        Ok(())
    }

    fn apply(&self, event: GatewayEvent) {
        self.shared
            .update(|store| store.apply(event, Instant::now()));
    }

    /// Mute a server for `seconds` (-1 for good), or with `None`
    /// hear from it again. It applies in every Discord app.
    pub async fn mute_guild(&self, guild_id: &str, seconds: Option<i64>) -> Result<()> {
        let place = self.session().mute_guild(guild_id, seconds).await?;
        self.apply(GatewayEvent::PlaceSettings(Box::new(place)));
        Ok(())
    }

    /// Like [`Self::mute_guild`] for a channel, category, conversation or joined thread.
    pub async fn mute_channel(&self, channel_id: &str, seconds: Option<i64>) -> Result<()> {
        let item = self.read(|store| store.channel(channel_id));
        let channel = item.ok_or(EngineError::NotFound)?.channel;
        let guild_id = channel.guild_id;
        if channel.kind.is_thread() {
            let member = self.session().mute_thread(channel_id, seconds).await?;
            self.apply(GatewayEvent::ThreadMembership {
                thread_id: channel.id,
                guild_id,
                joined: true,
                member,
            });
            return Ok(());
        }
        let place = self
            .session()
            .mute_channel(guild_id.as_deref(), channel_id, seconds)
            .await?;
        self.apply(GatewayEvent::PlaceSettings(Box::new(place)));
        Ok(())
    }

    /// Fetch a page of a channel's threads or a forum's posts into the model.
    pub async fn load_threads(
        &self,
        channel_id: &str,
        archived: bool,
        offset: u32,
    ) -> Result<ThreadsLoaded> {
        let mut page = self
            .session()
            .search_threads(channel_id, archived, offset)
            .await?;
        let next_offset = offset.saturating_add(u32::try_from(page.threads.len()).unwrap_or(0));
        self.shared.update(|store| {
            let guild_id = store
                .channel(channel_id)
                .and_then(|item| item.channel.guild_id);
            for thread in &mut page.threads {
                if thread.guild_id.is_none() {
                    thread.guild_id.clone_from(&guild_id);
                }
            }
            store.set_threads(page.threads)
        });
        Ok(ThreadsLoaded {
            has_more: page.has_more,
            next_offset,
        })
    }
}

impl Drop for Chat {
    fn drop(&mut self) {
        self.close();
    }
}

/// The authors of messages and the people they mention, each once.
fn people_in<'a>(messages: impl Iterator<Item = &'a Message>) -> Vec<String> {
    let mut people: Vec<String> = messages
        .flat_map(|message| std::iter::once(&message.author).chain(&message.mentions))
        .map(|user| user.id.clone())
        .collect();
    people.sort_unstable();
    people.dedup();
    people
}
