//! Authentication: the state machine, the login flows and the stored token.

mod controller;
mod login;
mod qr;
mod state;
mod store;

pub use controller::{AuthController, Cleanup, DEFAULT_REMOTE_AUTH_URL, Op};
pub use state::{AuthFailure, AuthKind, AuthSnapshot, MfaMethod, QrUser};
pub use store::{CredentialStore, KeyringStore, MemoryStore};
