//! Fixed-header admission and exact TOC inflation for Apple-profile XAR1.
//!
//! The header is independent of the XML index. A caller can read only the first
//! 28 bytes, check the announced extents, then fetch just the compressed TOC.

use core::{ops::Range, str};

use crate::deflate;

#[cfg(feature = "xar")]
pub mod binding;
#[cfg(feature = "xar")]
mod index;
#[cfg(feature = "xar")]
pub use index::{
    Attribute, ChecksumStatus, Data, Digest, Encoding, Entry, Index, IndexError, IndexLimits, RangeIndex, ReadLimits,
    Receipt, SourceError,
};
#[cfg(all(feature = "xar", feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use index::{BatchError, BatchLimits, BatchRead, Selection};

/// Width of the fixed Apple-profile header.
pub const HEADER_BYTES: usize = 28;
/// Maximum compressed and decoded TOC size, matching the TypeScript reader.
const MAX_TOC_BYTES: usize = 8 * 1024 * 1024;

/// Algorithm declared for the digest of the compressed TOC.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Checksum {
    /// The archive has no TOC digest.
    None,
    /// A 20-byte SHA-1 digest.
    Sha1,
    /// A 32-byte SHA-256 digest.
    Sha256,
    /// A 64-byte SHA-512 digest.
    Sha512,
}

/// Bounds applied before reading or allocating TOC buffers.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Maximum bytes in the compressed TOC.
    pub packed: usize,
    /// Maximum bytes in the decoded XML.
    pub xml: usize,
    /// Maximum DEFLATE blocks, including empty blocks.
    pub blocks: usize,
}

/// A framing, limit, or decode error.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    /// The source or supplied span ends before the declared extent.
    Truncated,
    /// The first four bytes are not XAR magic.
    Magic,
    /// The header width, version, or checksum code is outside the Apple profile.
    Profile,
    /// An announced TOC size exceeds a caller or implementation ceiling.
    Limit,
    /// The compressed span or decoded size disagrees with the fixed header.
    Size,
    /// The TOC is not valid UTF-8.
    Utf8,
    /// The zlib stream failed framing, integrity, or block-budget validation.
    Deflate(deflate::Error),
}

/// Admitted TOC framing. The TOC checksum and XML still require index validation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Header {
    packed: usize,
    xml: usize,
    blocks: usize,
    checksum: Checksum,
}

impl Header {
    /// Admit a fixed header against the full source length without reading the heap.
    ///
    /// # Errors
    ///
    /// Refuses short sources, unsupported profiles, policy excesses and TOCs beyond EOF.
    pub fn read(prefix: &[u8], source_bytes: u64, limits: Limits) -> Result<Self, Error> {
        let prefix = prefix.first_chunk::<HEADER_BYTES>().ok_or(Error::Truncated)?;
        if source_bytes < HEADER_BYTES as u64 {
            return Err(Error::Truncated);
        }
        if prefix[..4] != *b"xar!" {
            return Err(Error::Magic);
        }
        if prefix[4..8] != [0, HEADER_BYTES as u8, 0, 1] {
            return Err(Error::Profile);
        }
        let checksum = match prefix[24..28] {
            [0, 0, 0, 0] => Checksum::None,
            [0, 0, 0, 1] => Checksum::Sha1,
            [0, 0, 0, 3] => Checksum::Sha256,
            [0, 0, 0, 4] => Checksum::Sha512,
            _ => return Err(Error::Profile),
        };
        let packed = toc_size(&prefix[8..16], limits.packed)?;
        let xml = toc_size(&prefix[16..24], limits.xml)?;
        if packed as u64 > source_bytes - HEADER_BYTES as u64 {
            return Err(Error::Truncated);
        }
        Ok(Self {
            packed,
            xml,
            blocks: limits.blocks,
            checksum,
        })
    }

    /// Source range to fetch for the compressed TOC. Its end is the heap base.
    #[must_use]
    pub fn toc_range(self) -> Range<usize> {
        HEADER_BYTES..HEADER_BYTES + self.packed
    }

    /// Exact output buffer width required by `decode_toc`.
    #[must_use]
    pub fn xml_bytes(self) -> usize {
        self.xml
    }

    /// Checksum algorithm to reconcile with the eventual TOC index.
    #[must_use]
    pub fn checksum(self) -> Checksum {
        self.checksum
    }

    /// Decode exactly one zlib frame into caller-owned XML storage.
    ///
    /// Pass exactly the bytes from `toc_range` and an output of `xml_bytes`
    /// bytes. Reuse a 32 KiB history buffer across calls. The returned text
    /// borrows output only. It is ready for XML parsing after zlib validation.
    ///
    /// # Errors
    ///
    /// Refuses spans of the wrong width, zlib errors, decoded size mismatch,
    /// or invalid UTF-8. When decoding fails, the output is scratch.
    pub fn decode_toc<'a>(self, packed: &[u8], output: &'a mut [u8], history: &mut [u8]) -> Result<&'a str, Error> {
        if packed.len() != self.packed || output.len() != self.xml {
            return Err(Error::Size);
        }
        let written = deflate::decode(
            deflate::Format::Zlib,
            packed,
            output,
            history,
            deflate::Limits {
                input_bytes: self.packed,
                output_bytes: self.xml,
                blocks: self.blocks,
            },
        )
        .map_err(Error::Deflate)?;
        if written != self.xml {
            return Err(Error::Size);
        }
        str::from_utf8(output).map_err(|_| Error::Utf8)
    }
}

/// Compare the big-endian size to the policy before narrowing to a host index.
fn toc_size(field: &[u8], limit: usize) -> Result<usize, Error> {
    let width = u64::from_be_bytes(field.try_into().expect("fixed TOC size field"));
    if width > limit.min(MAX_TOC_BYTES) as u64 {
        return Err(Error::Limit);
    }
    Ok(width as usize)
}

#[cfg(test)]
mod tests;
