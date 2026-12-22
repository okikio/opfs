//! Fixed-width receipts and bounded buffered reads for foreign XAR callers.

use alloc::{vec, vec::Vec};

use super::{ChecksumStatus, Entry, Error, Index, IndexError, IndexLimits, ReadLimits, ReadTarget, Receipt};

mod batch;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use batch::batch;
pub use batch::{BatchSession, MAX_BATCH_OUTPUT, MAX_BATCH_REQUEST, batch_at, batch_toc_width};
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
/// Maximum combined width of a path, separator and attribute name.
pub const MAX_SELECTOR: usize = 2 * MAX_PATH + 1;
const FLAG_ATTRIBUTE: u32 = 2;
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
    let (target, end, options) = request(path, offset, length, flags)?;
    let mut history = vec![0; 32 * 1024];
    let index = Index::open(source, &mut history, IndexLimits::default()).map_err(status)?;
    let target = target.resolve(index.entries())?;
    let mut output = vec![0; length];
    let receipt = index
        .read_target(target, offset..end, &mut output, &mut history, options)
        .map_err(status)?;
    Ok((output, receipt))
}

/// Name a regular file body or one opaque attribute on an entry.
struct NamedTarget<'a> {
    path: &'a str,
    attribute: Option<&'a str>,
}

impl<'a> NamedTarget<'a> {
    /// Admit the selector before the index can request archive bytes.
    fn parse(bytes: &'a [u8], flags: u32) -> Result<Self, i32> {
        if bytes.len() > MAX_SELECTOR {
            return Err(LIMIT);
        }
        if flags & !(1 | FLAG_ATTRIBUTE) != 0 {
            return Err(RANGE);
        }
        let text = core::str::from_utf8(bytes).map_err(|_| RANGE)?;
        let (path, attribute) = match text.split_once('\0') {
            Some((path, name)) if flags & FLAG_ATTRIBUTE != 0 && !name.is_empty() && !name.contains('\0') => {
                (path, Some(name))
            }
            Some(_) => return Err(RANGE),
            None => (text, None),
        };
        if path.is_empty() {
            return Err(RANGE);
        }
        if path.len() > MAX_PATH || attribute.is_some_and(|name| name.len() > MAX_PATH) {
            return Err(LIMIT);
        }
        Ok(Self { path, attribute })
    }

    /// Duplicate attribute names stay inspectable but cannot authorize a read by name.
    fn resolve(&self, entries: &[Entry]) -> Result<ReadTarget, i32> {
        let entry = entries
            .iter()
            .position(|entry| entry.path == self.path)
            .ok_or(NOT_FOUND)?;
        let Some(name) = self.attribute else {
            return Ok(ReadTarget::File(entry));
        };
        let mut matches = entries[entry]
            .attributes
            .iter()
            .enumerate()
            .filter(|(_, item)| item.name == name);
        let (attribute, _) = matches.next().ok_or(NOT_FOUND)?;
        if matches.next().is_some() {
            return Err(FORMAT);
        }
        Ok(ReadTarget::Attribute { entry, attribute })
    }
}

/// Admit a named range and its checksum policy before opening either input.
fn request(path: &[u8], offset: u64, length: usize, flags: u32) -> Result<(NamedTarget<'_>, u64, ReadLimits), i32> {
    if length > MAX_OUTPUT {
        return Err(LIMIT);
    }
    let target = NamedTarget::parse(path, flags)?;
    if flags & FLAG_ATTRIBUTE != 0 && target.attribute.is_none() {
        return Err(RANGE);
    }
    let end = offset.checked_add(length as u64).ok_or(RANGE)?;
    let limits = ReadLimits {
        verify_checksums: flags & 1 == 0,
        ..ReadLimits::default()
    };
    Ok((target, end, limits))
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
