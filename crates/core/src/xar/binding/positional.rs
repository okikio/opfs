//! Host-neutral adapter for exact positional XAR input.

use alloc::{vec, vec::Vec};

use super::{NOT_FOUND, index, request, status};
use crate::xar::{IndexLimits, RangeIndex, Receipt, SourceError};

/// A foreign archive status or the original positional source failure.
#[derive(Debug, Eq, PartialEq)]
pub enum AtError<E> {
    /// One of the XAR format, range, or budget status values.
    Status(i32),
    /// The transport failed to fill an exact range.
    Source(E),
}

impl<E> From<SourceError<E>> for AtError<E> {
    fn from(error: SourceError<E>) -> Self {
        match error {
            SourceError::Archive(error) => Self::Status(status(error)),
            SourceError::Read(reason) => Self::Source(reason),
        }
    }
}

/// Verify a positional archive's index and return the standard XARI packet.
/// The reader is called synchronously with exact spans of at most 64 KiB.
///
/// # Errors
/// Returns a foreign archive status or the original source failure.
pub fn index_at<E>(source_len: u64, read: impl FnMut(u64, &mut [u8]) -> Result<(), E>) -> Result<Vec<u8>, AtError<E>> {
    let mut history = vec![0; 32 * 1024];
    let index = RangeIndex::open(source_len, read, &mut history, IndexLimits::default())?;
    index::encode(index.checksum(), index.heap_offset(), index.entries()).map_err(AtError::Status)
}

/// Read a named selection from one stable snapshot using exact positional reads.
/// The reader only borrows the requested span for each synchronous call.
///
/// # Errors
/// The call preserves the original source failure and returns no output on error.
pub fn read_at<E>(
    source_len: u64,
    read: impl FnMut(u64, &mut [u8]) -> Result<(), E>,
    path: &[u8],
    offset: u64,
    length: usize,
    flags: u32,
) -> Result<(Vec<u8>, Receipt), AtError<E>> {
    let (path, end, options) = request(path, offset, length, flags).map_err(AtError::Status)?;
    let mut history = vec![0; 32 * 1024];
    let mut index = RangeIndex::open(source_len, read, &mut history, IndexLimits::default())?;
    let entry = index
        .entries()
        .iter()
        .position(|entry| entry.path == path)
        .ok_or(AtError::Status(NOT_FOUND))?;
    let mut output = vec![0; length];
    let receipt = index.read(entry, offset..end, &mut output, &mut history, options)?;
    Ok((output, receipt))
}
