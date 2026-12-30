//! Download of Discord-hosted media: avatars, icons, emojis, stickers and attachments.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::{Client, Url, redirect};
use tokio::sync::Semaphore;

use super::cache::{DiskCache, read_cached};
use crate::error::{EngineError, Result};
use crate::identity;
use crate::tls;

/// Largest single download accepted.
pub const MAX_MEDIA_BYTES: usize = 16 * 1024 * 1024;
/// Redirects followed for one download (each target is host-checked).
const MAX_REDIRECTS: usize = 5;
/// Pictures decoded at the same time.
const DECODERS: usize = 2;

/// Which hosts may be fetched.
#[derive(Clone, Debug)]
pub enum HostPolicy {
    /// `cdn.discordapp.com`, `media.discordapp.net` and `*.discordapp.net` over HTTPS.
    Discord,
    /// Any host. Only compiled for the engine's own tests (`test-hosts` feature).
    #[cfg(feature = "test-hosts")]
    Any,
    /// Only these `host:port` origins (`test-hosts` feature).
    #[cfg(feature = "test-hosts")]
    Origins(Vec<String>),
}

impl HostPolicy {
    fn allows(&self, url: &Url) -> bool {
        match self {
            #[cfg(feature = "test-hosts")]
            Self::Any => true,
            #[cfg(feature = "test-hosts")]
            Self::Origins(origins) => url
                .host_str()
                .zip(url.port_or_known_default())
                .is_some_and(|(host, port)| origins.contains(&format!("{host}:{port}"))),
            Self::Discord => {
                url.scheme() == "https"
                    && url.host_str().is_some_and(|host| {
                        host == "cdn.discordapp.com"
                            || host == "media.discordapp.net"
                            || host.ends_with(".discordapp.net")
                    })
            }
        }
    }
}

pub struct MediaCache {
    client: Client,
    disk: Option<DiskCache>,
    policy: HostPolicy,
    pub(super) decoders: Arc<Semaphore>,
}

impl MediaCache {
    pub fn new(dir: Option<PathBuf>, policy: HostPolicy) -> Result<Self> {
        // Every hop must pass the same host check as the original URL; a refused redirect is
        // returned as-is (a 3xx, mapped to an error) without contacting its target.
        let hops = policy.clone();
        let redirects = redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() < MAX_REDIRECTS && hops.allows(attempt.url()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        });
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .user_agent(identity::user_agent())
            .redirect(redirects)
            .tls_backend_preconfigured(tls::config()?)
            .build()
            .map_err(|error| EngineError::Network(error.to_string()))?;
        Ok(Self {
            client,
            disk: dir.map(DiskCache::new),
            policy,
            decoders: Arc::new(Semaphore::new(DECODERS)),
        })
    }

    /// The current epoch; [`Self::clear`] ends it.
    pub fn epoch(&self) -> u64 {
        self.disk.as_ref().map_or(0, DiskCache::epoch)
    }

    /// Delete every cached file. Downloads of an earlier epoch are no longer stored.
    pub fn clear(&self) -> std::io::Result<()> {
        self.disk.as_ref().map_or(Ok(()), DiskCache::clear)
    }

    /// Bytes of `url`, from the cache when present. A download is stored when `epoch` is given
    /// and has not ended.
    pub async fn fetch(&self, url: &str, epoch: Option<u64>) -> Result<Vec<u8>> {
        let parsed =
            Url::parse(url).map_err(|error| EngineError::InvalidInput(error.to_string()))?;
        if !self.policy.allows(&parsed) {
            return Err(EngineError::InvalidInput(format!(
                "media host not allowed: {}",
                parsed.host_str().unwrap_or("")
            )));
        }
        let Some(disk) = &self.disk else {
            return self.download(parsed).await;
        };
        let path = disk.path(&parsed);
        if let Some(bytes) = read_cached(&path).await {
            return Ok(bytes);
        }
        let bytes = self.download(parsed).await?;
        if let Some(epoch) = epoch {
            disk.store(path, bytes.clone(), epoch).await;
        }
        Ok(bytes)
    }

    async fn download(&self, url: Url) -> Result<Vec<u8>> {
        let response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|error| EngineError::Network(error.without_url().to_string()))?;
        let status = response.status().as_u16();
        match status {
            200..=299 => {}
            404 => return Err(EngineError::NotFound),
            403 => return Err(EngineError::Forbidden { code: None }),
            _ => {
                return Err(EngineError::Http {
                    status,
                    code: None,
                    message: "media download failed".into(),
                });
            }
        }
        if response
            .content_length()
            .is_some_and(|length| length > MAX_MEDIA_BYTES as u64)
        {
            return Err(EngineError::InvalidInput("media too large".into()));
        }
        let mut bytes = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk =
                chunk.map_err(|error| EngineError::Network(error.without_url().to_string()))?;
            if bytes.len() + chunk.len() > MAX_MEDIA_BYTES {
                return Err(EngineError::InvalidInput("media too large".into()));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_discord_https_hosts_are_allowed() {
        let policy = HostPolicy::Discord;
        for allowed in [
            "https://cdn.discordapp.com/emojis/1.png",
            "https://media.discordapp.net/stickers/1.gif",
            "https://images-ext-1.discordapp.net/external/x",
        ] {
            assert!(policy.allows(&Url::parse(allowed).unwrap()), "{allowed}");
        }
        for denied in [
            "http://cdn.discordapp.com/emojis/1.png",
            "https://example.com/a.png",
            "https://cdn.discordapp.com.evil.net/a.png",
            "https://discordapp.net.example/a.png",
        ] {
            assert!(!policy.allows(&Url::parse(denied).unwrap()), "{denied}");
        }
    }
}
