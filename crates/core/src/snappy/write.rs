//! Frame and packet writers over borrowed buffers.

use super::{CHUNK_BYTES, Encoder, Error, masked_crc};

/// The first packet of every Snappy framed stream. It also represents empty input.
pub const STREAM_IDENTIFIER: &[u8; 10] = b"\xff\x06\x00\x00sNaPpY";

pub(super) const HEADER_BYTES: usize = 8;

/// Work ceilings for one complete framed write.
#[derive(Clone, Copy, Debug)]
pub struct WriteLimits {
    /// Maximum borrowed plaintext length.
    pub plain_bytes: usize,
    /// Maximum emitted wire bytes, including CRCs and the identifier.
    pub wire_bytes: usize,
    /// Maximum packets, including the identifier.
    pub chunks: usize,
}

impl Default for WriteLimits {
    fn default() -> Self {
        Self {
            plain_bytes: 64 << 20,
            wire_bytes: 16 << 20,
            chunks: 4096,
        }
    }
}

/// Writes a borrowed plaintext slice one complete, independently checked packet at a time.
///
/// Output storage and any compression scratch remain with the caller. The
/// writer owns only its cursor and remaining budgets.
#[derive(Debug)]
pub struct Writer<'a> {
    input: &'a [u8],
    at: usize,
    wire_bytes: usize,
    chunks: usize,
    identifier_pending: bool,
}

impl<'a> Writer<'a> {
    /// Admit the plaintext before writing any output.
    ///
    /// # Errors
    /// Returns [`Error::Limit`] if the plaintext exceeds the supplied budget.
    pub fn new(input: &'a [u8], limits: WriteLimits) -> Result<Self, Error> {
        if input.len() > limits.plain_bytes {
            return Err(Error::Limit);
        }
        Ok(Self {
            input,
            at: 0,
            wire_bytes: limits.wire_bytes,
            chunks: limits.chunks,
            identifier_pending: true,
        })
    }

    /// Write the identifier or the next data packet. Pass `None` to store plaintext.
    ///
    /// The returned slice is the written extent. EOF returns `None`.
    ///
    /// # Errors
    /// Refuses an exhausted wire or packet budget, a short destination, or
    /// insufficient compression scratch. The destination and cursor stay
    /// unchanged on refusal. Passing a larger buffer can recover a capacity error.
    pub fn next<'out>(
        &mut self,
        output: &'out mut [u8],
        encoder: Option<&mut Encoder<'_>>,
    ) -> Result<Option<&'out [u8]>, Error> {
        if !self.identifier_pending && self.at == self.input.len() {
            return Ok(None);
        }
        if self.chunks == 0 {
            return Err(Error::Limit);
        }
        if self.identifier_pending {
            if self.wire_bytes < STREAM_IDENTIFIER.len() {
                return Err(Error::Limit);
            }
            let result = output.get_mut(..STREAM_IDENTIFIER.len()).ok_or(Error::Capacity)?;
            result.copy_from_slice(STREAM_IDENTIFIER);
            self.identifier_pending = false;
            self.chunks -= 1;
            self.wire_bytes -= result.len();
            return Ok(Some(result));
        }
        let size = (self.input.len() - self.at).min(CHUNK_BYTES);
        let bytes = &self.input[self.at..self.at + size];
        let result = Packet::prepare(bytes, encoder)?.write(output, self.wire_bytes)?;
        self.at += size;
        self.chunks -= 1;
        self.wire_bytes -= result.len();
        Ok(Some(result))
    }
}

/// Write one complete data packet. Streaming callers emit [`STREAM_IDENTIFIER`] once
/// and submit at most [`CHUNK_BYTES`] plaintext bytes per packet.
///
/// # Errors
/// Refuses an empty or oversized plaintext chunk, a short destination, or
/// insufficient compression scratch. The destination stays unchanged on refusal.
pub fn write_chunk<'out>(
    bytes: &[u8],
    output: &'out mut [u8],
    encoder: Option<&mut Encoder<'_>>,
) -> Result<&'out [u8], Error> {
    Packet::prepare(bytes, encoder)?.write(output, usize::MAX)
}

/// Either scratch-backed compressed bytes or borrowed plaintext, with checksum still to be committed.
struct Packet<'a> {
    plain: &'a [u8],
    body: &'a [u8],
    kind: u32,
}

impl<'a> Packet<'a> {
    fn prepare(bytes: &'a [u8], encoder: Option<&'a mut Encoder<'_>>) -> Result<Self, Error> {
        if bytes.is_empty() || bytes.len() > CHUNK_BYTES {
            return Err(Error::Size);
        }
        let compressed = match encoder {
            Some(encoder) => encoder.smaller(bytes)?,
            None => None,
        };
        Ok(Self {
            plain: bytes,
            body: compressed.unwrap_or(bytes),
            kind: u32::from(compressed.is_none()),
        })
    }

    fn write(self, output: &mut [u8], remaining: usize) -> Result<&[u8], Error> {
        let size = HEADER_BYTES + self.body.len();
        if size > remaining {
            return Err(Error::Limit);
        }
        let output = output.get_mut(..size).ok_or(Error::Capacity)?;
        let head = (((self.body.len() + 4) as u32) << 8) | self.kind;
        output[..4].copy_from_slice(&head.to_le_bytes());
        output[4..8].copy_from_slice(&masked_crc(self.plain).to_le_bytes());
        output[8..].copy_from_slice(self.body);
        Ok(output)
    }
}
