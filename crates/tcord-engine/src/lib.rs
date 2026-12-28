//! Discord engine for Tcord: authentication, REST and gateway work.
//! This crate has no Python dependency; `pkgs/tcord-core` exposes it to Python.

pub mod auth;
pub mod discord;
pub mod error;
pub mod gateway;
pub mod identity;
mod limits;
pub mod media;
pub mod models;
mod rest;
mod session;

pub use auth::{
    AuthController, AuthFailure, AuthKind, AuthSnapshot, CredentialStore, KeyringStore,
    MemoryStore, MfaMethod, QrUser,
};
pub use discord::{
    Attachment, Channel, Embed, EmbedMedia, Guild, Member, Message, MessageReference,
    PermissionOverwrite, Role, Sticker, ThreadMetadata, Timestamp,
};
pub use error::{EngineError, Result};
pub use media::HostPolicy;
pub use models::User;
pub use rest::{DiscordHttp, MAX_MESSAGE_CHARS, ThreadPage, generate_nonce};
pub use session::{Session, SessionConfig};
