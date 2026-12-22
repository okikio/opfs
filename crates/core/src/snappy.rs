//! Raw Snappy blocks and verified chunks of a borrowed Snappy framed stream.

use core::ops::Range;

mod block;
pub use block::{block_size, decode_block};

#[cfg(test)]
mod tests;

/// Maximum decoded size of one data chunk in a Snappy framed stream.
pub const CHUNK_BYTES: usize = 65_536;

/// Work ceilings for one complete framed stream.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Maximum wire extent, including padding and skipped chunks.
    pub input_bytes: usize,
    /// Total decoded bytes across compressed and stored chunks.
    pub output_bytes: usize,
    /// Total headers, including empty data, identifiers and skipped chunks.
    pub chunks: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            input_bytes: 64 << 20,
            output_bytes: 64 << 20,
            chunks: 4096,
        }
    }
}

/// A refusal before the reader releases the affected chunk.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    /// A required header, field or payload is incomplete.
    Truncated,
    /// The frame has a missing, misplaced or invalid stream identifier.
    Identifier,
    /// The decoder does not recognize a mandatory frame chunk.
    Unsupported,
    /// The declared size or raw tag is invalid for this chunk.
    Size,
    /// A copy references missing history.
    Distance,
    /// The wire, decoded work or chunk count exceeds the configured budget.
    Limit,
    /// The caller's destination cannot hold the declared decoded chunk.
    Capacity,
    /// The masked CRC32C does not match the decoded chunk.
    Checksum,
}

/// One verified chunk. Its decoded bytes borrow the caller's scratch space.
#[derive(Debug, Eq, PartialEq)]
pub struct Chunk<'a> {
    /// Exact range of the chunk header, checksum and payload in the framed source.
    pub wire: Range<usize>,
    /// Decoded bytes in caller-owned storage.
    pub bytes: &'a [u8],
}

/// A cursor over one stable framed byte slice. No heap allocation is required.
#[derive(Debug)]
pub struct Frame<'a> {
    source: &'a [u8],
    at: usize,
    identified: bool,
    remaining: usize,
    chunks: usize,
}

impl<'a> Frame<'a> {
    /// Admit the complete wire extent. The first call to `next` checks the stream identifier.
    ///
    /// # Errors
    ///
    /// Refuses a source that exceeds the wire budget.
    pub fn new(source: &'a [u8], limits: Limits) -> Result<Self, Error> {
        if source.len() > limits.input_bytes {
            return Err(Error::Limit);
        }
        Ok(Self {
            source,
            at: 0,
            identified: false,
            remaining: limits.output_bytes,
            chunks: limits.chunks,
        })
    }

    /// Read one complete data chunk and verify its CRC32C. Stop between calls to leave the remainder unchecked.
    ///
    /// The same scratch space can serve every chunk. At most [`CHUNK_BYTES`] bytes are required. Clean EOF after a
    /// valid identifier returns `None`. Snappy has no terminal checksum or marker to distinguish a complete stream
    /// from one shortened at a chunk boundary.
    ///
    /// # Errors
    ///
    /// A failed data chunk does not advance the cursor. A caller can retry with more scratch after [`Error::Capacity`].
    /// After any error the scratch contents are provisional. Only a returned [`Chunk`] grants access to verified bytes.
    pub fn next<'out>(&mut self, scratch: &'out mut [u8]) -> Result<Option<Chunk<'out>>, Error> {
        while self.at < self.source.len() {
            if self.chunks == 0 {
                return Err(Error::Limit);
            }
            let (header, body) = self.source[self.at..].split_at_checked(4).ok_or(Error::Truncated)?;
            let kind = header[0];
            let width = u32::from_le_bytes([header[1], header[2], header[3], 0]) as usize;
            let bytes = body.get(..width).ok_or(Error::Truncated)?;
            let end = self.at + 4 + width;
            if !self.identified && kind != 0xff {
                return Err(Error::Identifier);
            }
            match kind {
                0xff => {
                    if bytes != b"sNaPpY" {
                        return Err(Error::Identifier);
                    }
                    self.identified = true;
                }
                0 | 1 => {
                    let (checksum, payload) = bytes.split_at_checked(4).ok_or(Error::Size)?;
                    let expected = u32::from_le_bytes(checksum.try_into().map_err(|_| Error::Size)?);
                    let (size, payload) = if kind == 0 {
                        block::split_block(payload)?
                    } else {
                        (payload.len(), payload)
                    };
                    if size > CHUNK_BYTES {
                        return Err(Error::Size);
                    }
                    if size > self.remaining {
                        return Err(Error::Limit);
                    }
                    let output = scratch.get_mut(..size).ok_or(Error::Capacity)?;
                    if kind == 0 {
                        block::decode_payload(payload, output)?;
                    } else {
                        output.copy_from_slice(payload);
                    }
                    if masked_crc(output) != expected {
                        return Err(Error::Checksum);
                    }
                    let wire = self.at..end;
                    self.at = end;
                    self.chunks -= 1;
                    self.remaining -= size;
                    return Ok(Some(Chunk { wire, bytes: output }));
                }
                2..=127 => return Err(Error::Unsupported),
                _ => {} // The wire contract treats padding and reserved skippable bodies as opaque.
            }
            self.at = end;
            self.chunks -= 1;
        }
        if self.identified {
            Ok(None)
        } else {
            Err(Error::Identifier)
        }
    }
}

const CRC_TABLE: [u32; 256] = crc_table();

const fn crc_table() -> [u32; 256] {
    let mut table = [0; 256];
    let mut index = 0;
    while index < table.len() {
        let mut state = index as u32;
        let mut bit = 0;
        while bit < 8 {
            state = (state >> 1) ^ (0x82f6_3b78 & 0u32.wrapping_sub(state & 1));
            bit += 1;
        }
        table[index] = state;
        index += 1;
    }
    table
}

/// Mask the finalized Castagnoli checksum using the framing format's wrapping addition.
fn masked_crc(bytes: &[u8]) -> u32 {
    let mut state = u32::MAX;
    for &byte in bytes {
        let index = ((state as u8) ^ byte) as usize;
        state = (state >> 8) ^ CRC_TABLE[index];
    }
    (!state).rotate_right(15).wrapping_add(0xa282_ead8)
}
