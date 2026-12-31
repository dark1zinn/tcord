//! The files of messages that are not sent yet.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use tokio_util::sync::CancellationToken;

use crate::rest::{OutgoingFile, UploadedFile};

/// What a message still needs to be sent.
#[derive(Clone, Default)]
pub(super) struct Waiting {
    pub files: Vec<OutgoingFile>,
    /// Set once they are in Discord's storage, so that another try does not send them again.
    pub uploaded: Option<Vec<UploadedFile>>,
    /// Ends the upload that runs now.
    pub cancel: CancellationToken,
}

/// By the nonce of the message.
#[derive(Default)]
pub(super) struct WaitingFiles(Mutex<HashMap<String, Waiting>>);

impl WaitingFiles {
    fn all(&self) -> MutexGuard<'_, HashMap<String, Waiting>> {
        self.0.lock().expect("waiting files poisoned")
    }

    pub fn put(&self, nonce: String, files: Vec<OutgoingFile>) {
        let waiting = Waiting {
            files,
            ..Waiting::default()
        };
        self.all().insert(nonce, waiting);
    }

    pub fn get(&self, nonce: &str) -> Option<Waiting> {
        self.all().get(nonce).cloned()
    }

    /// Before a new attempt is visible: from then on it can be stopped, also before it runs.
    pub fn renew(&self, nonce: &str) {
        if let Some(waiting) = self.all().get_mut(nonce) {
            waiting.cancel = CancellationToken::new();
        }
    }

    pub fn of(&self, nonce: &str) -> Vec<OutgoingFile> {
        let all = self.all();
        all.get(nonce)
            .map_or_else(Vec::new, |waiting| waiting.files.clone())
    }

    pub fn set_uploaded(&self, nonce: &str, uploaded: Option<Vec<UploadedFile>>) {
        if let Some(waiting) = self.all().get_mut(nonce) {
            waiting.uploaded = uploaded;
        }
    }

    pub fn cancel(&self, nonce: &str) {
        if let Some(waiting) = self.all().get(nonce) {
            waiting.cancel.cancel();
        }
    }

    /// The message was sent or dropped. Files made for it are deleted.
    pub fn forget(&self, nonce: &str) {
        let waiting = self.all().remove(nonce);
        waiting.into_iter().for_each(delete_temporary);
    }

    pub fn clear(&self) {
        let all = std::mem::take(&mut *self.all());
        all.into_values().for_each(delete_temporary);
    }
}

fn delete_temporary(waiting: Waiting) {
    waiting.cancel.cancel();
    for file in waiting.files.iter().filter(|file| file.temporary) {
        // One that is gone already is as good.
        let _ = std::fs::remove_file(&file.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_counts_from_the_moment_the_message_is_visible() {
        let files = WaitingFiles::default();
        files.put("1".into(), Vec::new());
        files.cancel("1");
        assert!(files.get("1").unwrap().cancel.is_cancelled());
        files.renew("1");
        assert!(!files.get("1").unwrap().cancel.is_cancelled());
        files.cancel("1");
        assert!(files.get("1").unwrap().cancel.is_cancelled());
    }
}
