//! Files of downloaded media. They are private to the user, limited in size, and deleted when
//! the session ends.

use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use rsa::sha2::{Digest, Sha256};
use url::Url;

/// Total cache size before the least recently used files are evicted.
const CACHE_LIMIT_BYTES: u64 = 256 * 1024 * 1024;
/// Signed attachment parameters; they change on every refresh, so they are not part of the key.
const VOLATILE_PARAMS: [&str; 3] = ["ex", "is", "hm"];

pub(super) struct DiskCache {
    dir: PathBuf,
    /// Numbers temporary files.
    writes: AtomicU32,
    /// Bytes in the cache directory (`None` until first measured). Held while files change.
    usage: Arc<Mutex<Option<u64>>>,
    /// Increases every time the cache is cleared.
    epoch: Arc<AtomicU64>,
}

impl DiskCache {
    pub(super) fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            writes: AtomicU32::new(0),
            usage: Arc::default(),
            epoch: Arc::default(),
        }
    }

    pub(super) fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    pub(super) fn path(&self, url: &Url) -> PathBuf {
        self.dir.join(cache_key(url))
    }

    /// Delete every cached file. Downloads of an earlier epoch are no longer stored.
    pub(super) fn clear(&self) -> std::io::Result<()> {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        // Wait for a file being written, which then gets deleted as well.
        let mut usage = self.usage.lock().unwrap_or_else(|error| error.into_inner());
        *usage = None;
        let entries = match std::fs::read_dir(&self.dir) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            entries => entries?,
        };
        let mut result = Ok(());
        for path in entries.flatten().map(|entry| entry.path()) {
            if is_cache_file(&path)
                && let Err(error) = std::fs::remove_file(&path)
                && error.kind() != ErrorKind::NotFound
            {
                result = Err(error);
            }
        }
        result
    }

    /// Keep `bytes` unless `epoch` has ended.
    pub(super) async fn store(&self, path: PathBuf, bytes: Vec<u8>, epoch: u64) {
        let write = self.writes.fetch_add(1, Ordering::Relaxed);
        let usage = Arc::clone(&self.usage);
        let current = Arc::clone(&self.epoch);
        // Cache failures only cost a re-download, so they are ignored.
        let _ = tokio::task::spawn_blocking(move || {
            let Some(dir) = path.parent() else {
                return;
            };
            let Ok(mut usage) = usage.lock() else {
                return;
            };
            if current.load(Ordering::SeqCst) != epoch || create_private_dir(dir).is_err() {
                return;
            }
            // Concurrent fetches of one URL each write their own file; the rename is atomic.
            let temporary = path.with_extension(format!("{}-{write}.part", std::process::id()));
            if write_private(&temporary, &bytes).is_err() {
                let _ = std::fs::remove_file(&temporary);
                return;
            }
            let replaced = std::fs::metadata(&path).map_or(0, |metadata| metadata.len());
            if std::fs::rename(&temporary, &path).is_err() {
                let _ = std::fs::remove_file(&temporary);
                return;
            }
            enforce_budget(
                &mut usage,
                dir,
                bytes.len() as u64,
                replaced,
                CACHE_LIMIT_BYTES,
            );
        })
        .await;
    }
}

/// Whether `path` is named like a file of this cache: a [`cache_key`], or one with an extension
/// while it is being written.
fn is_cache_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.split('.').next())
        .is_some_and(|key| key.len() == 64 && key.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// Create `dir` so that only its owner can enter it, tightening one that already exists.
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Write a new file only its owner can read.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = std::fs::File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(bytes)
}

/// Stable file name for a URL, ignoring the volatile signature parameters.
pub fn cache_key(url: &Url) -> String {
    let mut stable = url.clone();
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| !VOLATILE_PARAMS.contains(&key.as_ref()))
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    stable.set_query(None);
    if !kept.is_empty() {
        stable.query_pairs_mut().extend_pairs(kept);
    }
    let digest = Sha256::digest(stable.as_str().as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(super) async fn read_cached(path: &Path) -> Option<Vec<u8>> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let bytes = std::fs::read(&path).ok()?;
        // Refresh the modification time so eviction approximates least-recently-used.
        if let Ok(file) = std::fs::File::options().append(true).open(&path) {
            let _ = file.set_modified(SystemTime::now());
        }
        Some(bytes)
    })
    .await
    .ok()
    .flatten()
}

/// Account for a cache file of `added` bytes that replaced `removed` bytes in `dir`, evicting
/// the oldest files once the cache is over `limit`.
///
/// The directory is scanned once to learn its size and again only when the budget is
/// exceeded, so every write is checked without listing the cache each time.
fn enforce_budget(usage: &mut Option<u64>, dir: &Path, added: u64, removed: u64, limit: u64) {
    let total = match *usage {
        Some(total) => total.saturating_sub(removed).saturating_add(added),
        None => cache_files(dir).iter().map(|(_, size, _)| size).sum(),
    };
    *usage = Some(if total > limit {
        evict_oldest(dir, limit)
    } else {
        total
    });
}

fn cache_files(dir: &Path) -> Vec<(SystemTime, u64, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let metadata = entry.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            Some((metadata.modified().ok()?, metadata.len(), entry.path()))
        })
        .collect()
}

/// Remove the least recently used files until at most `limit` bytes remain (files that
/// cannot be removed are skipped). Returns the bytes left.
fn evict_oldest(dir: &Path, limit: u64) -> u64 {
    let mut files = cache_files(dir);
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    files.sort_by_key(|(modified, _, _)| *modified);
    for (_, size, path) in files {
        if total <= limit {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total -= size;
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn signature_params_do_not_change_the_key() {
        let first =
            Url::parse("https://cdn.discordapp.com/a/b.png?ex=1&is=2&hm=3&size=64").unwrap();
        let second = Url::parse("https://cdn.discordapp.com/a/b.png?size=64&ex=9&hm=8").unwrap();
        let other = Url::parse("https://cdn.discordapp.com/a/b.png?size=128").unwrap();
        assert_eq!(cache_key(&first), cache_key(&second));
        assert_ne!(cache_key(&first), cache_key(&other));
    }

    fn temp_cache(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tcord-budget-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(dir: &Path, name: &str, size: usize, age_secs: u64) {
        let path = dir.join(name);
        std::fs::write(&path, vec![0u8; size]).unwrap();
        let file = std::fs::File::options().append(true).open(&path).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(age_secs))
            .unwrap();
    }

    #[test]
    fn every_write_stays_within_the_budget() {
        let dir = temp_cache("each");
        let mut usage = None;
        write(&dir, "old", 600, 30);
        enforce_budget(&mut usage, &dir, 600, 0, 1000);
        assert_eq!(usage, Some(600)); // first write measures, no eviction
        write(&dir, "new", 600, 0);
        enforce_budget(&mut usage, &dir, 600, 0, 1000); // the second write already overflows
        assert!(!dir.join("old").exists());
        assert!(dir.join("new").exists());
        assert_eq!(usage, Some(600));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rewriting_a_file_counts_only_the_difference() {
        let dir = temp_cache("rewrite");
        let mut usage = Some(900);
        write(&dir, "a", 900, 0);
        enforce_budget(&mut usage, &dir, 900, 900, 1000);
        assert_eq!(usage, Some(900));
        assert!(dir.join("a").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn unremovable_files_do_not_fail_eviction() {
        let dir = temp_cache("missing");
        let mut usage = Some(5000); // stale count: the files are already gone
        enforce_budget(&mut usage, &dir, 10, 0, 1000);
        assert_eq!(usage, Some(0));
        let _ = std::fs::remove_dir_all(dir);
    }
}
