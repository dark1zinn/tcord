//! Discord-hosted media: download, a private cache on disk, and decoding within limits.
//!
//! Only Discord's CDN and media proxy hosts are fetched, so message content can never make
//! the client contact arbitrary servers (which would leak the user's IP address).

mod avatar;
mod cache;
mod decode;
mod fetch;
mod frames;

use std::sync::Arc;

use serde::Deserialize;

pub use fetch::{HostPolicy, MAX_MEDIA_BYTES, MediaCache};

use crate::error::{EngineError, Result};
use decode::{Picture, decode};
use frames::Frame;

/// Longest side of a prepared picture. Larger than any terminal needs.
const MAX_SIDE: u32 = 2048;

/// How a picture fills the box asked for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum Fit {
    /// All of it, at most as large as the box and never enlarged.
    #[default]
    Contain,
    /// Exactly the box; what sticks out is cut off.
    Cover,
}

/// A picture the interface wants to draw.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(
    test,
    derive(ts_rs::TS),
    ts(export, rename_all = "camelCase", optional_fields)
)]
pub struct ImageRequest {
    pub url: String,
    /// Size of the box in pixels.
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<Fit>"))]
    pub fit: Fit,
    /// Return every frame of an animation instead of the first one.
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>"))]
    pub animate: bool,
    /// An avatar decoration. The picture is then a round avatar with the decoration over it.
    #[serde(default)]
    pub decoration: Option<String>,
}

/// One frame as rows of RGBA bytes.
#[derive(Clone, Debug, PartialEq)]
pub struct ImageFrame {
    pub rgba: Vec<u8>,
    /// How long it stays on screen; 0 for a still picture.
    pub milliseconds: u32,
}

/// A picture ready to be drawn. All frames have the same size.
#[derive(Clone, Debug, PartialEq)]
pub struct PreparedImage {
    pub width: u32,
    pub height: u32,
    pub source_width: u32,
    pub source_height: u32,
    pub frames: Vec<ImageFrame>,
}

impl MediaCache {
    /// Fetch and decode a picture. See [`Self::fetch`] for `epoch`.
    pub async fn prepare(
        &self,
        request: ImageRequest,
        epoch: Option<u64>,
    ) -> Result<PreparedImage> {
        let prepared = self.fetch_and_prepare(request, epoch).await;
        // Only the code: the text can name a host from a message.
        prepared
            .inspect_err(|error| tracing::debug!(code = ?error.report().code, "image not shown"))
    }

    async fn fetch_and_prepare(
        &self,
        request: ImageRequest,
        epoch: Option<u64>,
    ) -> Result<PreparedImage> {
        let sides = [request.width, request.height];
        if sides.iter().any(|side| !(1..=MAX_SIDE).contains(side)) {
            return Err(EngineError::InvalidInput("image size out of range".into()));
        }
        let decoration = async {
            // An avatar without its decoration is better than none.
            self.fetch(request.decoration.as_deref()?, epoch).await.ok()
        };
        let (picture, decoration) = tokio::join!(self.fetch(&request.url, epoch), decoration);
        let picture = picture?;
        let permit = Arc::clone(&self.decoders).acquire_owned().await;
        tokio::task::spawn_blocking(move || {
            // Held to the end, also when nobody waits for the picture anymore.
            let _permit = permit;
            prepare(&request, &picture, decoration.as_deref())
        })
        .await
        // A decoder panicked on a broken file.
        .unwrap_or_else(|_| Err(unreadable()))
    }
}

fn prepare(
    request: &ImageRequest,
    picture: &[u8],
    decoration: Option<&[u8]>,
) -> Result<PreparedImage> {
    let (width, height) = (request.width, request.height);
    let whole = width.min(height);
    let decoration =
        decoration.and_then(|bytes| decode(bytes, request.animate, Fit::Cover, whole, whole).ok());
    let Picture { source, frames } = match decoration {
        Some(decoration) => {
            let side = avatar::side(width, height);
            // Two animations at once would need every combination of their frames.
            let animate = request.animate && decoration.frames.len() == 1;
            let avatar = decode(picture, animate, Fit::Cover, side, side)?;
            avatar::decorate(avatar, decoration, width, height)
        }
        None => decode(picture, request.animate, request.fit, width, height)?,
    };
    let (width, height) = frames
        .first()
        .map(|frame| frame.pixels.dimensions())
        .ok_or_else(unreadable)?;
    Ok(PreparedImage {
        width,
        height,
        source_width: source.0,
        source_height: source.1,
        frames: frames
            .into_iter()
            .map(|Frame { pixels, duration }| ImageFrame {
                rgba: pixels.into_raw(),
                milliseconds: u32::try_from(duration.as_millis()).unwrap_or(u32::MAX),
            })
            .collect(),
    })
}

fn unreadable() -> EngineError {
    EngineError::InvalidInput("unreadable image".into())
}
