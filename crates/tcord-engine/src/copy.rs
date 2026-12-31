//! An optional copy of the messages that were loaded, for searching without Discord.
//!
//! It holds private messages as plain text, so it exists only while the user wants it: in one file
//! that only they can read, limited in size, without what was deleted, and gone after a logout.

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::Duration;

use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OpenFlags, params, params_from_iter};
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::chat::fold;
use crate::model::Message;
use crate::rest::{SearchOrder, SearchRequest};

/// The oldest messages go when the file is larger.
const MAX_BYTES: i64 = 64 * 1024 * 1024;
/// How often the size is looked at, in batches of messages.
const CHECK_EVERY: u32 = 50;
const MAX_FOUND: u32 = 200;
/// Another number makes older files start again.
const VERSION: i32 = 1;
/// Flag of messages that only this user sees, and only for a while.
const EPHEMERAL: u32 = 1 << 6;

/// What `has:` can ask for, by its bit in the table.
const PARTS: [&str; 9] = [
    "link", "file", "image", "video", "sound", "sticker", "embed", "poll", "snapshot",
];

/// Something the model learned.
pub(crate) enum Note {
    Keep(Box<Message>),
    /// Neighbours in a channel, so everything else between them was deleted.
    Page(Vec<Message>),
    Forget(String),
    ForgetChannel(String),
    ForgetGuild(String),
    /// The user is in these servers; they left the others while nobody was looking.
    OnlyGuilds(Vec<String>),
}

enum Job {
    Notes(Vec<Note>),
    Find(Box<SearchRequest>, oneshot::Sender<Vec<Message>>),
    /// Close the file.
    Stop,
}

struct Worker {
    jobs: Sender<Job>,
    thread: JoinHandle<()>,
}

/// The copy of one account. Everything happens on a thread of its own.
pub(crate) struct MessageCopy {
    path: Option<PathBuf>,
    worker: Mutex<Option<Worker>>,
}

impl MessageCopy {
    pub(crate) fn new(path: Option<PathBuf>) -> Self {
        Self {
            path,
            worker: Mutex::new(None),
        }
    }

    fn worker(&self) -> MutexGuard<'_, Option<Worker>> {
        self.worker.lock().expect("message copy poisoned")
    }

    /// Keep messages for this account from now on. The copy of another one is deleted.
    pub(crate) fn open(&self, user_id: &str) {
        let Some(path) = self.path.clone() else {
            return;
        };
        let mut worker = self.worker();
        stop(worker.take());
        let (jobs, received) = channel();
        let user_id = user_id.to_owned();
        let work = move || run(&path, &user_id, &received);
        let thread = std::thread::Builder::new()
            .name("message copy".into())
            .spawn(work);
        match thread {
            Ok(thread) => *worker = Some(Worker { jobs, thread }),
            Err(error) => tracing::warn!(%error, "no thread for the message copy"),
        }
    }

    pub(crate) fn note(&self, notes: Vec<Note>) {
        if let Some(worker) = &*self.worker() {
            // The thread is gone after a failure that it wrote to the log.
            let _ = worker.jobs.send(Job::Notes(notes));
        }
    }

    /// Messages that match, or nothing when there is no copy.
    pub(crate) async fn find(&self, request: &SearchRequest) -> Option<Vec<Message>> {
        let (reply, found) = oneshot::channel();
        let job = Job::Find(Box::new(request.clone()), reply);
        self.worker().as_ref()?.jobs.send(job).ok()?;
        found.await.ok()
    }

    /// Close the file and leave it there.
    pub(crate) fn close(&self) {
        stop(self.worker().take());
    }

    /// Delete the copy.
    pub(crate) fn clear(&self) -> std::io::Result<()> {
        let mut worker = self.worker();
        stop(worker.take());
        self.path.as_deref().map_or(Ok(()), delete)
    }
}

fn stop(worker: Option<Worker>) {
    if let Some(Worker { jobs, thread }) = worker {
        let _ = jobs.send(Job::Stop);
        let _ = thread.join();
    }
}

fn delete(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn run(path: &Path, user_id: &str, jobs: &Receiver<Job>) {
    // A damaged file is no loss: start again, once.
    let opened = open(path, user_id).or_else(|error| {
        tracing::warn!(%error, "the message copy starts again");
        let _ = delete(path);
        open(path, user_id)
    });
    let mut connection = match opened {
        Ok(connection) => connection,
        Err(error) => return tracing::warn!(%error, "no message copy"),
    };
    let mut batches = 0;
    while let Ok(job) = jobs.recv() {
        let result = match job {
            Job::Stop => return,
            Job::Notes(notes) => {
                batches += 1;
                write(&mut connection, &notes).and_then(|()| {
                    if batches % CHECK_EVERY == 0 {
                        shrink(&connection, MAX_BYTES)
                    } else {
                        Ok(())
                    }
                })
            }
            Job::Find(request, reply) => find(&connection, &request).map(|found| {
                let _ = reply.send(found);
            }),
        };
        if let Err(error) = result {
            tracing::warn!(%error, "message copy");
        }
    }
}

fn open(path: &Path, user_id: &str) -> rusqlite::Result<Connection> {
    create_private(path)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let connection = Connection::open_with_flags(path, flags)?;
    connection.busy_timeout(Duration::from_secs(2))?;
    // Before the first table, or it has no effect.
    connection.pragma_update(None, "auto_vacuum", "INCREMENTAL")?;
    // Nothing deleted stays readable, neither in the file nor in one beside it.
    connection.pragma_update(None, "secure_delete", true)?;
    connection.pragma_update(None, "journal_mode", "MEMORY")?;
    // A crash can cost the copy, and nothing else.
    connection.pragma_update(None, "synchronous", "OFF")?;
    let version: i32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version != VERSION {
        connection.execute_batch(
            "DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS owner;
             CREATE TABLE owner (user_id TEXT NOT NULL);
             CREATE TABLE messages (
                 id INTEGER PRIMARY KEY,
                 channel_id INTEGER NOT NULL,
                 guild_id INTEGER,
                 author_id INTEGER NOT NULL,
                 has INTEGER NOT NULL,
                 pinned INTEGER NOT NULL,
                 mentions TEXT NOT NULL,
                 words TEXT NOT NULL,
                 message TEXT NOT NULL
             );
             CREATE INDEX by_channel ON messages (channel_id, id);",
        )?;
        connection.pragma_update(None, "user_version", VERSION)?;
    }
    let owner: Option<String> = connection
        .query_row("SELECT user_id FROM owner", [], |row| row.get(0))
        .ok();
    if owner.as_deref() != Some(user_id) {
        connection.execute_batch("DELETE FROM messages; DELETE FROM owner;")?;
        connection.execute("INSERT INTO owner VALUES (?1)", [user_id])?;
    }
    Ok(connection)
}

/// Make sure that the file is there and that only its owner can read it.
fn create_private(path: &Path) -> std::io::Result<()> {
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(path)?;
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    drop(file);
    Ok(())
}

/// Ids are numbers of 64 bits, and the first is never used.
fn number(id: &str) -> i64 {
    id.parse().unwrap_or(0)
}

fn write(connection: &mut Connection, notes: &[Note]) -> rusqlite::Result<()> {
    let transaction = connection.transaction()?;
    let forget = |column: &str, id: &str| {
        let sql = format!("DELETE FROM messages WHERE {column} = ?1");
        transaction.execute(&sql, [number(id)]).map(drop)
    };
    for note in notes {
        match note {
            Note::Keep(message) => keep(&transaction, message)?,
            Note::Page(messages) => {
                forget_between(&transaction, messages)?;
                for message in messages {
                    keep(&transaction, message)?;
                }
            }
            Note::Forget(id) => forget("id", id)?,
            Note::ForgetChannel(id) => forget("channel_id", id)?,
            Note::ForgetGuild(id) => forget("guild_id", id)?,
            Note::OnlyGuilds(ids) => {
                let ids: Vec<String> = ids.iter().map(|id| number(id).to_string()).collect();
                let sql = format!(
                    "DELETE FROM messages WHERE guild_id NOT IN ({})",
                    ids.join(", ")
                );
                transaction.execute(&sql, [])?;
            }
        }
    }
    transaction.commit()
}

/// Forget the messages between those of a page: they were deleted while nobody was looking.
fn forget_between(connection: &Connection, page: &[Message]) -> rusqlite::Result<()> {
    let ids: HashSet<i64> = page.iter().map(|message| number(&message.id)).collect();
    let (Some(first), Some(last)) = (ids.iter().min(), ids.iter().max()) else {
        return Ok(());
    };
    let channel_id = number(&page[0].channel_id);
    let mut known = connection
        .prepare_cached("SELECT id FROM messages WHERE channel_id = ?1 AND id BETWEEN ?2 AND ?3")?;
    let known: Vec<i64> = known
        .query_map([channel_id, *first, *last], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    for id in known.iter().filter(|id| !ids.contains(id)) {
        connection.execute("DELETE FROM messages WHERE id = ?1", [id])?;
    }
    Ok(())
}

/// What a message has of [`PARTS`].
fn parts(message: &Message) -> i64 {
    let kind_is = |start: &str| {
        let files = message.attachments.iter();
        files
            .filter_map(|file| file.content_type.as_deref())
            .any(|kind| kind.starts_with(start))
    };
    let has = |part: &str| match part {
        "link" => message
            .texts()
            .iter()
            .any(|text| text.contains("https://") || text.contains("http://")),
        "file" => !message.attachments.is_empty(),
        "image" => kind_is("image/"),
        "video" => kind_is("video/"),
        "sound" => kind_is("audio/"),
        "sticker" => !message.stickers.is_empty(),
        "embed" => !message.embeds.is_empty(),
        "poll" => message.poll.is_some(),
        _ => !message.snapshots.is_empty(),
    };
    let bits = PARTS.iter().enumerate();
    bits.filter(|(_, part)| has(part))
        .fold(0, |all, (bit, _)| all | 1 << bit)
}

fn keep(connection: &Connection, message: &Message) -> rusqlite::Result<()> {
    if message.flags & EPHEMERAL != 0 || number(&message.id) == 0 {
        return Ok(());
    }
    let texts = message.texts();
    let names = message
        .attachments
        .iter()
        .map(|file| file.filename.as_str());
    let words: Vec<&str> = texts.iter().copied().chain(names).collect();
    let mentions = message.mentions.iter().map(|user| user.id.as_str());
    let mentions: String = mentions.map(|id| format!(" {id} ")).collect();
    // Only what a line in the results shows, in Discord's own format.
    let author = &message.author;
    let shown = texts.iter().find(|text| !text.trim().is_empty());
    let kept = json!({
        "id": message.id,
        "channel_id": message.channel_id,
        "guild_id": message.guild_id,
        "type": message.kind,
        "flags": message.flags,
        "content": shown,
        "timestamp": message.timestamp.to_string(),
        "pinned": message.pinned,
        "author": {
            "id": author.id, "username": author.username, "global_name": author.global_name,
            "avatar": author.avatar, "bot": author.bot,
        },
        "attachments": message.attachments.iter()
            .map(|file| json!({"filename": file.filename, "size": file.size}))
            .collect::<Vec<Value>>(),
    });
    let mut insert = connection.prepare_cached(
        "INSERT OR REPLACE INTO messages VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
    )?;
    insert.execute(params![
        number(&message.id),
        number(&message.channel_id),
        message.guild_id.as_deref().map(number),
        number(&author.id),
        parts(message),
        message.pinned,
        mentions,
        fold(&words.join("\n")),
        kept.to_string(),
    ])?;
    Ok(())
}

/// Delete the oldest tenth of the messages until the file is small enough.
fn shrink(connection: &Connection, max_bytes: i64) -> rusqlite::Result<()> {
    let number_of = |name: &str| -> rusqlite::Result<i64> {
        connection.pragma_query_value(None, name, |row| row.get(0))
    };
    loop {
        let used = number_of("page_count")? - number_of("freelist_count")?;
        if used * number_of("page_size")? <= max_bytes {
            break;
        }
        let deleted = connection.execute(
            "DELETE FROM messages WHERE id IN (
                 SELECT id FROM messages ORDER BY id
                 LIMIT (SELECT COUNT(*) / 10 + 1 FROM messages)
             )",
            [],
        )?;
        if deleted == 0 {
            break;
        }
    }
    // Hand the free space back to the disk.
    let mut vacuum = connection.prepare("PRAGMA incremental_vacuum")?;
    let mut pages = vacuum.query([])?;
    // Each step frees one page.
    while pages.next()?.is_some() {}
    Ok(())
}

fn find(connection: &Connection, request: &SearchRequest) -> rusqlite::Result<Vec<Message>> {
    let mut wanted: Vec<String> = Vec::new();
    let mut values: Vec<SqlValue> = Vec::new();
    let mut add = |condition: &str, value: SqlValue| {
        values.push(value);
        wanted.push(condition.replace('?', &format!("?{}", values.len())));
    };
    match (&request.guild_id, &request.channel_id) {
        (Some(id), _) => add("guild_id = ?", number(id).into()),
        (None, Some(id)) => add("channel_id = ?", number(id).into()),
        (None, None) => return Ok(Vec::new()),
    }
    for word in fold(&request.content).split_whitespace() {
        add("instr(words, ?) > 0", word.to_owned().into());
    }
    for id in &request.mention_ids {
        add("instr(mentions, ?) > 0", format!(" {id} ").into());
    }
    let bits = request.has.iter().filter_map(|wanted| {
        let bit = PARTS.iter().position(|part| part == wanted)?;
        Some(1_i64 << bit)
    });
    let bits = bits.fold(0, |all, bit| all | bit);
    if bits != 0 {
        add("has & ? != 0", bits.into());
    }
    if let Some(id) = &request.min_id {
        add("id > ?", number(id).into());
    }
    if let Some(id) = &request.max_id {
        add("id < ?", number(id).into());
    }
    if let Some(pinned) = request.pinned {
        add("pinned = ?", pinned.into());
    }
    let lists = [
        ("author_id", &request.author_ids),
        ("channel_id", &request.channel_ids),
    ];
    for (column, ids) in lists.into_iter().filter(|(_, ids)| !ids.is_empty()) {
        // Only numbers, so nothing can be smuggled in.
        let ids: Vec<String> = ids.iter().map(|id| number(id).to_string()).collect();
        wanted.push(format!("{column} IN ({})", ids.join(", ")));
    }
    let direction = if request.order == SearchOrder::Oldest {
        "ASC"
    } else {
        "DESC"
    };
    let sql = format!(
        "SELECT message FROM messages WHERE {} ORDER BY id {direction} LIMIT {MAX_FOUND}",
        wanted.join(" AND ")
    );
    let mut query = connection.prepare(&sql)?;
    let rows = query.query_map(params_from_iter(values), |row| row.get::<_, String>(0))?;
    Ok(rows
        .flatten()
        .filter_map(|text| serde_json::from_str::<Value>(&text).ok())
        .filter_map(|value| Message::from_value(&value).ok())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            let name = format!("tcord-copy-{}", crate::generate_nonce());
            Self(std::env::temp_dir().join(name))
        }

        fn file(&self) -> PathBuf {
            self.0.join("messages.db")
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn message(id: u32, channel_id: &str, content: &str) -> Message {
        with(id, channel_id, json!({"content": content}))
    }

    fn with(id: u32, channel_id: &str, more: Value) -> Message {
        let mut value = json!({
            "id": id.to_string(), "channel_id": channel_id, "guild_id": "100",
            "author": {"id": "2", "username": "ana"}, "timestamp": "2026-01-01T00:00:00+00:00",
        });
        let fields = value.as_object_mut().unwrap();
        fields.extend(more.as_object().unwrap().clone());
        Message::from_value(&value).unwrap()
    }

    fn words(content: &str) -> SearchRequest {
        SearchRequest {
            guild_id: Some("100".into()),
            content: content.into(),
            ..SearchRequest::default()
        }
    }

    async fn ids(copy: &MessageCopy, request: &SearchRequest) -> Vec<String> {
        let found = copy.find(request).await.unwrap();
        found.into_iter().map(|message| message.id).collect()
    }

    #[tokio::test]
    async fn messages_are_found_by_words_and_filters() {
        let folder = Folder::new();
        let copy = MessageCopy::new(Some(folder.file()));
        assert!(copy.find(&words("")).await.is_none());
        copy.open("1");
        let picture = json!({"content": "", "attachments": [
            {"filename": "Férias.png", "content_type": "image/png"}]});
        copy.note(vec![
            Note::Keep(Box::new(message(1, "10", "São Paulo is far"))),
            Note::Keep(Box::new(message(2, "11", "far away https://a.test"))),
            Note::Keep(Box::new(with(3, "10", picture))),
            Note::Keep(Box::new(with(
                4,
                "10",
                json!({"content": "far secret", "flags": 64}),
            ))),
        ]);
        assert_eq!(ids(&copy, &words("FAR")).await, ["2", "1"]);
        assert_eq!(ids(&copy, &words("sao far")).await, ["1"]);
        assert_eq!(ids(&copy, &words("ferias")).await, ["3"]);
        assert_eq!(ids(&copy, &words("100%")).await, [""; 0]);
        let filtered = SearchRequest {
            has: vec!["link".into(), "image".into()],
            order: SearchOrder::Oldest,
            ..words("")
        };
        assert_eq!(ids(&copy, &filtered).await, ["2", "3"]);
        let filtered = SearchRequest {
            channel_ids: vec!["10".into()],
            author_ids: vec!["2".into()],
            max_id: Some("3".into()),
            ..words("")
        };
        assert_eq!(ids(&copy, &filtered).await, ["1"]);
    }

    #[tokio::test]
    async fn what_was_deleted_leaves_no_trace_in_the_file() {
        let folder = Folder::new();
        let copy = MessageCopy::new(Some(folder.file()));
        copy.open("1");
        let named = |id, channel| message(id, channel, &format!("unmistakable{id}"));
        let all: Vec<Message> = (1..=6).map(|id| named(id, "10")).collect();
        copy.note(vec![Note::Page(all), Note::Keep(Box::new(named(7, "11")))]);
        copy.note(vec![Note::Forget("6".into())]);
        // The third one was deleted while Tcord was closed; the first is not part of this page.
        let page = vec![named(2, "10"), named(4, "10"), named(5, "10")];
        copy.note(vec![Note::Page(page), Note::ForgetChannel("11".into())]);
        assert_eq!(ids(&copy, &words("")).await, ["5", "4", "2", "1"]);
        copy.close();
        let file = String::from_utf8_lossy(&std::fs::read(folder.file()).unwrap()).into_owned();
        for id in 1..=7 {
            let expected = [1, 2, 4, 5].contains(&id);
            assert_eq!(
                file.contains(&format!("unmistakable{id}")),
                expected,
                "{id}"
            );
        }
    }

    #[tokio::test]
    async fn the_copy_belongs_to_one_account_and_is_private() {
        let folder = Folder::new();
        let copy = MessageCopy::new(Some(folder.file()));
        copy.open("1");
        copy.note(vec![Note::Keep(Box::new(message(1, "10", "mine")))]);
        copy.close();
        copy.open("1");
        assert_eq!(ids(&copy, &words("")).await, ["1"]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(folder.file()).unwrap().permissions();
            assert_eq!(mode.mode() & 0o777, 0o600);
        }
        copy.open("2");
        assert_eq!(ids(&copy, &words("")).await, [""; 0]);
        copy.clear().unwrap();
        assert_eq!(std::fs::read_dir(&folder.0).unwrap().count(), 0);
        copy.clear().unwrap();
    }

    #[tokio::test]
    async fn servers_that_were_left_are_forgotten_and_conversations_are_not() {
        let folder = Folder::new();
        let copy = MessageCopy::new(Some(folder.file()));
        copy.open("1");
        let private = with(2, "20", json!({"content": "hi", "guild_id": null}));
        let kept = message(1, "10", "hi");
        copy.note(vec![Note::Page(vec![kept]), Note::Page(vec![private])]);
        copy.note(vec![Note::OnlyGuilds(vec!["101".into()])]);
        assert_eq!(ids(&copy, &words("")).await, [""; 0]);
        let conversation = SearchRequest {
            channel_id: Some("20".into()),
            ..SearchRequest::default()
        };
        assert_eq!(ids(&copy, &conversation).await, ["2"]);
    }

    #[tokio::test]
    async fn a_damaged_file_starts_again() {
        let folder = Folder::new();
        std::fs::create_dir_all(&folder.0).unwrap();
        std::fs::write(folder.file(), "this is no database at all").unwrap();
        let copy = MessageCopy::new(Some(folder.file()));
        copy.open("1");
        copy.note(vec![Note::Keep(Box::new(message(1, "10", "new")))]);
        assert_eq!(ids(&copy, &words("")).await, ["1"]);
    }

    #[test]
    fn the_oldest_messages_go_when_the_file_is_too_large() {
        let folder = Folder::new();
        let mut connection = open(&folder.file(), "1").unwrap();
        let text = "x".repeat(1000);
        let notes: Vec<Note> = (1..=1000)
            .map(|id| Note::Keep(Box::new(message(id, "10", &text))))
            .collect();
        write(&mut connection, &notes).unwrap();
        shrink(&connection, 1024 * 1024).unwrap();
        let found = find(&connection, &words("")).unwrap();
        assert_eq!(found[0].id, "1000");
        let count: i64 = connection
            .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
            .unwrap();
        assert!((200..900).contains(&count), "{count}");
        drop(connection);
        assert!(std::fs::metadata(folder.file()).unwrap().len() <= 1024 * 1024);
    }
}
