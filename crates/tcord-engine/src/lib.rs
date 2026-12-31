//! Discord engine for Tcord: authentication, REST and gateway work.
//! This crate does not know what draws the interface; `tcord-node` makes it callable.

pub mod auth;
pub mod chat;
mod clipboard;
mod copy;
pub mod error;
pub mod gateway;
pub mod identity;
mod limits;
pub mod media;
pub mod model;
mod notify;
mod rest;
mod session;
mod tls;

pub use auth::{
    AuthController, AuthFailure, AuthKind, AuthSnapshot, CredentialStore, KeyringStore,
    MemoryStore, MfaMethod, QrUser,
};
pub use chat::{Change, Chat};
pub use clipboard::{Clipboard, read_clipboard};
pub use error::{EngineError, ErrorCode, ErrorReport, Result};
pub use media::{HostPolicy, ImageFrame, ImageRequest, PreparedImage};
pub use model::{
    Attachment, Channel, ChannelKind, Embed, EmbedMedia, Guild, Member, Message, MessageReference,
    PermissionOverwrite, Role, Sticker, ThreadMetadata, Timestamp, User,
};
pub use notify::Notifier;
pub use rest::{
    DiscordHttp, MAX_FILES, MAX_MESSAGE_CHARS, OutgoingFile, SearchOrder, SearchPage,
    SearchRequest, ThreadPage, UploadedFile, generate_nonce,
};
pub use session::{Session, SessionConfig};
