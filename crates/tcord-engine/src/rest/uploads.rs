//! Files for messages. They go to the storage Discord names, and the message then refers to them.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use futures_util::TryStreamExt;
use reqwest::header::CONTENT_LENGTH;
use reqwest::{Body, Client, Method, Url, redirect};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::time::{Instant, sleep, sleep_until};
use tokio_util::io::ReaderStream;

use super::read;
use crate::error::{EngineError, Result};
use crate::identity;
use crate::limits::is_loopback;
use crate::session::Session;
use crate::tls;

/// Discord's limit for one message.
pub const MAX_FILES: usize = 10;
const PIECE: usize = 64 * 1024;
/// The connection counts as dead when nothing moved for this long.
const STALLED: Duration = Duration::from_secs(60);
const RETRY_DELAYS: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(3)];
const STORAGE_PREFIX: &str = "discord-attachments-uploads-";
const STORAGE_SUFFIX: &str = ".storage.googleapis.com";

/// A file on this computer to send with a message.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct OutgoingFile {
    #[cfg_attr(test, ts(type = "string"))]
    pub path: PathBuf,
    /// The name others see.
    pub name: String,
    /// Tcord made it for this message, so it is deleted once that is sent or dropped.
    pub temporary: bool,
}

/// A file Discord's storage has, for a message to refer to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadedFile {
    pub name: String,
    pub uploaded_as: String,
}

#[derive(Deserialize)]
struct Places {
    attachments: Vec<Place>,
}

/// Where to put one file.
#[derive(Deserialize)]
struct Place {
    upload_url: String,
    upload_filename: String,
}

/// Sends the files. Not the API's client: the storage is not Discord's, so it hears nothing of the
/// account.
pub(crate) fn client() -> Result<Client> {
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .user_agent(identity::user_agent())
        .redirect(redirect::Policy::none())
        .tls_backend_preconfigured(tls::config()?)
        .build()
        .map_err(|error| EngineError::Network(error.to_string()))
}

/// The size of an ordinary file.
pub(crate) async fn size_of(path: &Path) -> Result<u64> {
    let unreadable = |error: std::io::Error| EngineError::File(error.to_string());
    let known = tokio::fs::metadata(path).await.map_err(unreadable)?;
    if known.is_file() {
        Ok(known.len())
    } else {
        Err(EngineError::File("not a file".into()))
    }
}

/// Files go only where Discord keeps them, or with `local` to this machine, for tests.
fn checked_place(address: &str, local: bool) -> Result<Url> {
    let url = Url::parse(address)
        .map_err(|_| EngineError::Protocol("invalid address for a file".into()))?;
    let storage = url.scheme() == "https"
        && url.port().is_none()
        && url
            .host_str()
            .is_some_and(|host| host.starts_with(STORAGE_PREFIX) && host.ends_with(STORAGE_SUFFIX));
    if storage || (local && is_loopback(&url)) {
        Ok(url)
    } else {
        Err(EngineError::Protocol(format!(
            "unexpected storage: {}",
            url.host_str().unwrap_or("")
        )))
    }
}

/// Counts what was handed to the network, over all files of a message.
struct Meter<'a> {
    sent: AtomicU64,
    total: u64,
    moved: Mutex<Instant>,
    progress: &'a (dyn Fn(u64, u64) + Send + Sync),
}

impl Meter<'_> {
    fn set(&self, sent: u64) {
        self.sent.store(sent, Ordering::Relaxed);
        *self.moved.lock().expect("meter poisoned") = Instant::now();
        (self.progress)(sent, self.total);
    }

    /// Returns once nothing moved for too long.
    async fn stalled(&self) {
        loop {
            let deadline = *self.moved.lock().expect("meter poisoned") + STALLED;
            if deadline <= Instant::now() {
                return;
            }
            sleep_until(deadline).await;
        }
    }
}

impl Session {
    /// Put files where a message in `channel_id` can refer to them. `progress` hears how many
    /// bytes of how many are on their way. Dropping the future ends the upload.
    pub async fn upload(
        &self,
        channel_id: &str,
        files: &[OutgoingFile],
        progress: &(dyn Fn(u64, u64) + Send + Sync),
    ) -> Result<Vec<UploadedFile>> {
        let mut sizes = Vec::with_capacity(files.len());
        for file in files {
            sizes.push(size_of(&file.path).await?);
        }
        let wanted: Vec<_> = files
            .iter()
            .zip(&sizes)
            .enumerate()
            .map(|(index, (file, size))| {
                json!({"id": index.to_string(), "filename": file.name, "file_size": size})
            })
            .collect();
        let answer = self
            .call(
                Method::POST,
                &format!("/channels/{channel_id}/attachments"),
                &[],
                Some(&json!({"files": wanted})),
            )
            .await?;
        let places = read::<Places>(&answer, "places for files")?.attachments;
        if places.len() != files.len() {
            return Err(EngineError::Protocol("a file has no place".into()));
        }
        let meter = Meter {
            sent: AtomicU64::new(0),
            total: sizes.iter().sum(),
            moved: Mutex::new(Instant::now()),
            progress,
        };
        let local = is_loopback(
            &Url::parse(self.http().base())
                .map_err(|error| EngineError::InvalidInput(error.to_string()))?,
        );
        let mut uploaded = Vec::with_capacity(files.len());
        for ((file, size), place) in files.iter().zip(sizes).zip(places) {
            let url = checked_place(&place.upload_url, local)?;
            self.put(&file.path, size, url, &meter).await?;
            uploaded.push(UploadedFile {
                name: file.name.clone(),
                uploaded_as: place.upload_filename,
            });
        }
        Ok(uploaded)
    }

    /// Send one file, a few times when the network fails.
    async fn put(&self, path: &Path, size: u64, url: Url, meter: &Meter<'_>) -> Result<()> {
        let before = meter.sent.load(Ordering::Relaxed);
        let mut delays = RETRY_DELAYS.into_iter();
        loop {
            meter.set(before);
            let failed = match self.put_once(path, size, url.clone(), meter).await {
                Ok(()) => {
                    meter.set(before + size);
                    return Ok(());
                }
                Err(error) => error,
            };
            let passes = match &failed {
                EngineError::Network(_) => true,
                EngineError::Http { status, .. } => *status >= 500,
                _ => false,
            };
            match delays.next() {
                Some(delay) if passes => sleep(delay).await,
                _ => return Err(failed),
            }
        }
    }

    async fn put_once(&self, path: &Path, size: u64, url: Url, meter: &Meter<'_>) -> Result<()> {
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|error| EngineError::File(error.to_string()))?;
        // Never more than was announced, even if the file grows meanwhile.
        let (pieces, mut on_way) = tokio::sync::mpsc::unbounded_channel::<u64>();
        let stream = ReaderStream::with_capacity(file.take(size), PIECE).inspect_ok(move |piece| {
            let _ = pieces.send(piece.len() as u64);
        });
        let request = self
            .uploads()
            .put(url)
            .header(CONTENT_LENGTH, size)
            .body(Body::wrap_stream(stream))
            .send();
        tokio::pin!(request);
        let response = loop {
            tokio::select! {
                Some(length) = on_way.recv() => {
                    meter.set(meter.sent.load(Ordering::Relaxed) + length);
                }
                response = &mut request => break response,
                () = meter.stalled() => {
                    return Err(EngineError::Network("the upload stands still".into()));
                }
            }
        };
        let response = response.map_err(|error| {
            // Such as a file that got shorter, or a disk that was removed.
            EngineError::Network(error.without_url().to_string())
        })?;
        let status = response.status();
        if status.is_success() {
            Ok(())
        } else {
            Err(EngineError::Http {
                status: status.as_u16(),
                code: None,
                message: "the storage refused the file".into(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_go_only_to_the_storage_of_discord() {
        let real =
            "https://discord-attachments-uploads-prd.storage.googleapis.com/a/b.png?upload_id=X";
        assert!(checked_place(real, false).is_ok());
        assert!(checked_place("http://127.0.0.1:9/a", true).is_ok());
        for refused in [
            "http://discord-attachments-uploads-prd.storage.googleapis.com/a",
            "https://other.storage.googleapis.com/a",
            "https://discord-attachments-uploads-prd.storage.googleapis.com.evil.test/a",
            "https://storage.googleapis.com/a",
            "http://127.0.0.1:9/a",
            "file:///etc/passwd",
        ] {
            assert!(checked_place(refused, false).is_err(), "{refused}");
        }
    }
}
