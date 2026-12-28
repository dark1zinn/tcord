//! Transport encoding: the payload envelope and the shared zlib stream.

use flate2::{Decompress, FlushDecompress, Status};
use serde::Deserialize;
use serde_json::value::RawValue;

use crate::error::{EngineError, Result};

const ZLIB_SUFFIX: [u8; 4] = [0, 0, 0xff, 0xff];
/// Largest gateway message accepted, compressed and decompressed. READY for a very large
/// account is a few megabytes.
const MAX_COMPRESSED_BYTES: usize = 16 * 1024 * 1024;
const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
pub(super) struct Envelope<'a> {
    pub(super) op: u8,
    #[serde(borrow)]
    pub(super) d: Option<&'a RawValue>,
    pub(super) s: Option<u64>,
    pub(super) t: Option<&'a str>,
}

/// Shared zlib context for a `compress=zlib-stream` connection.
pub(super) struct Inflater {
    zlib: Decompress,
    pending: Vec<u8>,
    output: Vec<u8>,
}

impl Inflater {
    pub(super) fn new() -> Self {
        Self {
            zlib: Decompress::new(true),
            pending: Vec::new(),
            output: Vec::with_capacity(64 * 1024),
        }
    }

    /// Buffer `data`; once a full message (ending in the zlib flush suffix) is available,
    /// return its decompressed text.
    pub(super) fn push(&mut self, data: &[u8]) -> Result<Option<String>> {
        if self.pending.len() + data.len() > MAX_COMPRESSED_BYTES {
            return Err(EngineError::Protocol("gateway message too large".into()));
        }
        self.pending.extend_from_slice(data);
        if !self.pending.ends_with(&ZLIB_SUFFIX) {
            return Ok(None);
        }
        self.output.clear();
        let mut offset = 0;
        loop {
            if self.output.capacity() - self.output.len() < 16 * 1024 {
                self.output.reserve(64 * 1024);
            }
            let before = self.zlib.total_in();
            let status = self
                .zlib
                .decompress_vec(
                    &self.pending[offset..],
                    &mut self.output,
                    FlushDecompress::Sync,
                )
                .map_err(|error| EngineError::Protocol(error.to_string()))?;
            if self.output.len() > MAX_MESSAGE_BYTES {
                return Err(EngineError::Protocol("gateway message too large".into()));
            }
            offset += (self.zlib.total_in() - before) as usize;
            let output_full = self.output.len() == self.output.capacity();
            if (offset >= self.pending.len() && !output_full) || status == Status::StreamEnd {
                break;
            }
        }
        self.pending.clear();
        String::from_utf8(std::mem::take(&mut self.output))
            .map(Some)
            .map_err(|error| EngineError::Protocol(error.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_decompression_bomb_is_refused() {
        use flate2::{Compress, Compression, FlushCompress};
        let zeros = vec![b' '; MAX_MESSAGE_BYTES + 1024 * 1024];
        let mut bomb = Vec::with_capacity(1024 * 1024);
        Compress::new(Compression::default(), true)
            .compress_vec(&zeros, &mut bomb, FlushCompress::Sync)
            .unwrap();
        assert!(bomb.len() < 256 * 1024, "{}", bomb.len());
        assert!(Inflater::new().push(&bomb).is_err());
    }
}
