//! Discord engine for Tcord: authentication, REST and gateway work.
//! This crate has no Python dependency; `pkgs/tcord-core` exposes it to Python.

pub mod auth;
pub mod credentials;
pub mod discord;
pub mod error;
pub mod gateway;
pub mod http;
pub mod identity;
mod limits;
pub mod media;
pub mod models;
mod outbox;
mod remote_auth;
mod session;

pub use auth::AuthController;
pub use credentials::{CredentialStore, KeyringStore, MemoryStore};
pub use discord::{
    Attachment, Channel, Embed, EmbedMedia, Guild, Member, Message, MessageReference,
    PermissionOverwrite, Role, Sticker, ThreadMetadata, Timestamp,
};
pub use error::{EngineError, Result};
pub use http::DiscordHttp;
pub use media::HostPolicy;
pub use models::{AuthFailure, AuthKind, AuthSnapshot, MfaMethod, QrUser, User};
pub use session::{Session, SessionConfig, ThreadPage};
