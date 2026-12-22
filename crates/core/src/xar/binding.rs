//! Fixed-width receipts and bounded buffered reads for foreign XAR callers.

use alloc::{vec, vec::Vec};

use super::{ChecksumStatus, Error, Index, IndexError, IndexLimits, ReadLimits, Receipt};

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod batch;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use batch::{MAX_BATCH_OUTPUT, MAX_BATCH_REQUEST, batch};
mod index;
mod positional;
pub use index::{MAX_INDEX, index};
pub use positional::{AtError, index_at, read_at};

/// Maximum buffered archive bytes accepted by this contract.
pub const MAX_INPUT: usize = 64 << 20;
/// Maximum output bytes returned by one selection.
pub const MAX_OUTPUT: usize = 16 << 20;
/// Maximum bytes in the UTF-8 path selector.
pub const MAX_PATH: usize = 4096;
/// Width of the little-endian receipt including two reserved zero bytes.
pub const RECEIPT_BYTES: usize = 16;

/// Invalid pointer, flags, path or selected range.
pub const RANGE: i32 = -2;
/// A source, output, or index limit was exceeded.
pub const LIMIT: i32 = -4;
/// The XAR framing, metadata, or compressed payload is invalid.
pub const FORMAT: i32 = -5;
/// An archive or payload checksum did not match.
pub const CHECKSUM: i32 = -6;
/// An unsupported profile, encoding, checksum or entry type.
pub const PROFILE: i32 = -7;
/// The named entry is absent.
pub const NOT_FOUND: i32 = -8;
/// The positional reader failed to fill the exact request.
pub const SOURCE: i32 = -9;

/// Read a complete selection by its exact logical path. Flags bit 0 disables
/// member checksums. The TOC checksum is verified whenever present.
///
/// # Errors
///
/// Returns a documented ABI status. No output is returned on failure.
pub fn read(source: &[u8], path: &[u8], offset: u64, length: usize, flags: u32) -> Result<(Vec<u8>, Receipt), i32> {
    if source.len() > MAX_INPUT {
        return Err(LIMIT);
    }
    let (path, end, options) = request(path, offset, length, flags)?;
    let mut history = vec![0; 32 * 1024];
    let index = Index::open(source, &mut history, IndexLimits::default()).map_err(status)?;
    let entry = index
        .entries()
        .iter()
        .position(|entry| entry.path == path)
        .ok_or(NOT_FOUND)?;
    let mut output = vec![0; length];
    let receipt = index
        .read(entry, offset..end, &mut output, &mut history, options)
        .map_err(status)?;
    Ok((output, receipt))
}

/// Admit a named range and its checksum policy before opening either input.
fn request(path: &[u8], offset: u64, length: usize, flags: u32) -> Result<(&str, u64, ReadLimits), i32> {
    if path.len() > MAX_PATH || length > MAX_OUTPUT {
        return Err(LIMIT);
    }
    if flags & !1 != 0 || path.is_empty() {
        return Err(RANGE);
    }
    let path = core::str::from_utf8(path).map_err(|_| RANGE)?;
    let end = offset.checked_add(length as u64).ok_or(RANGE)?;
    let limits = ReadLimits {
        verify_checksums: flags & 1 == 0,
        ..ReadLimits::default()
    };
    Ok((path, end, limits))
}

/// Encode packed, decoded, and written counts as little-endian u32 values,
/// followed by archived and extracted status bytes and two zero bytes.
#[must_use]
pub fn encode_receipt(receipt: &Receipt) -> [u8; RECEIPT_BYTES] {
    let mut output = [0; RECEIPT_BYTES];
    for (slot, count) in output[..12]
        .chunks_exact_mut(4)
        .zip([receipt.packed, receipt.decoded, receipt.written])
    {
        slot.copy_from_slice(&(count as u32).to_le_bytes());
    }
    output[12] = checksum_status(receipt.archived);
    output[13] = checksum_status(receipt.extracted);
    output
}

fn checksum_status(status: ChecksumStatus) -> u8 {
    match status {
        ChecksumStatus::Absent => 0,
        ChecksumStatus::Pending => 1,
        ChecksumStatus::Verified => 2,
    }
}

/// Use a stable foreign status regardless of Rust enum layout.
fn status(error: IndexError) -> i32 {
    use crate::deflate::Error as Deflate;
    match error {
        IndexError::Extent => RANGE,
        IndexError::Limit
        | IndexError::Frame(Error::Limit | Error::Deflate(Deflate::BlockLimit | Deflate::InputLimit)) => LIMIT,
        IndexError::Checksum | IndexError::Frame(Error::Deflate(Deflate::Checksum)) => CHECKSUM,
        IndexError::Profile | IndexError::Frame(Error::Profile) => PROFILE,
        _ => FORMAT,
    }
}
