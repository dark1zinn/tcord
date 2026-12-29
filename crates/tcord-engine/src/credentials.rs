use std::sync::Mutex;

use keyring::Entry;
use secrecy::{ExposeSecret, SecretString};

use crate::error::{EngineError, Result};

/// Where an authenticated session token is persisted.
pub trait CredentialStore: Send + Sync {
    fn load(&self) -> Result<Option<SecretString>>;
    fn save(&self, token: &SecretString) -> Result<()>;
    fn delete(&self) -> Result<()>;
}

/// Operating-system credential store (Secret Service, Keychain, Credential Manager).
pub struct KeyringStore {
    service: String,
    user: String,
}

impl KeyringStore {
    pub fn new() -> Self {
        Self {
            service: "tcord".into(),
            user: "session".into(),
        }
    }

    fn entry(&self) -> Result<Entry> {
        // `Entry::new` only says that there is no store; this says why.
        if let Err(error) = Entry::store_status() {
            return Err(EngineError::CredentialStore(error.to_string()));
        }
        Entry::new(&self.service, &self.user).map_err(store_error)
    }
}

impl Default for KeyringStore {
    fn default() -> Self {
        Self::new()
    }
}

impl CredentialStore for KeyringStore {
    fn load(&self) -> Result<Option<SecretString>> {
        match self.entry()?.get_password() {
            Ok(token) => Ok(Some(SecretString::from(token))),
            // Several entries: which one is current is unknown, so ask for a new login.
            Err(keyring::Error::NoEntry | keyring::Error::Ambiguous(_)) => Ok(None),
            Err(error) => Err(store_error(error)),
        }
    }

    fn save(&self, token: &SecretString) -> Result<()> {
        let entry = self.entry()?;
        match entry.set_password(token.expose_secret()) {
            Err(keyring::Error::Ambiguous(_)) => {
                self.delete()?;
                entry.set_password(token.expose_secret())
            }
            result => result,
        }
        .map_err(store_error)
    }

    fn delete(&self) -> Result<()> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(keyring::Error::Ambiguous(entries)) => {
                // Try every entry before reporting a failure.
                let mut result = Ok(());
                for entry in &entries {
                    if let Err(error) = entry.delete_credential() {
                        result = Err(store_error(error));
                    }
                }
                result
            }
            Err(error) => Err(store_error(error)),
        }
    }
}

/// Process-local store: the session is forgotten when Tcord exits.
#[derive(Default)]
pub struct MemoryStore {
    token: Mutex<Option<SecretString>>,
}

impl CredentialStore for MemoryStore {
    fn load(&self) -> Result<Option<SecretString>> {
        Ok(self.token.lock().expect("memory store poisoned").clone())
    }

    fn save(&self, token: &SecretString) -> Result<()> {
        *self.token.lock().expect("memory store poisoned") = Some(token.clone());
        Ok(())
    }

    fn delete(&self) -> Result<()> {
        *self.token.lock().expect("memory store poisoned") = None;
        Ok(())
    }
}

fn store_error(error: keyring::Error) -> EngineError {
    EngineError::CredentialStore(error.to_string())
}
