//! Bounded buffered member contract shared by foreign hosts.

use alloc::vec::Vec;

use super::{AloneError, Error, WriteError, Writer, payload};
use crate::lzma::MAX_EXACT_DICTIONARY_BYTES;

/// Maximum compressed or decoded bytes per foreign call.
pub const MAX_BYTES: usize = 64 << 20;
/// Maximum member resets in a single synchronous foreign archive write.
pub const MAX_MEMBERS: usize = 1 << 16;

/// Invalid memory extent or a decoded length different from the destination extent.
pub const RANGE: i32 = -2;
/// Size, allocation, dictionary or decoder work limit.
pub const LIMIT: i32 = -10;
/// Invalid framing or LZMA payload.
pub const INVALID: i32 = -11;
/// Uncompressed CRC32 mismatch.
pub const CHECKSUM: i32 = -12;
/// Unsupported member version.
pub const VERSION: i32 = -14;
/// A native lane could not start.
pub const SPAWN: i32 = -13;
/// A native lane panicked before reporting its result.
pub const PANIC: i32 = -3;

/// Return an owned member only after verifying framing, termination and CRC.
///
/// # Errors
/// Returns a negative ABI status for a refused member.
pub fn read(source: &[u8], length: u32) -> Result<Vec<u8>, i32> {
    let length = length as usize;
    if source.len() > MAX_BYTES || length > MAX_BYTES {
        return Err(LIMIT);
    }
    let payload = payload(source).map_err(status)?;
    if payload.trailer.decoded_bytes != length as u64 {
        return Err(RANGE);
    }
    if payload.dictionary > MAX_EXACT_DICTIONARY_BYTES {
        return Err(LIMIT);
    }
    let mut decoded = Vec::new();
    decoded.try_reserve_exact(length).map_err(|_| LIMIT)?;
    decoded.resize(length, 0);
    payload.decode(&mut decoded).map_err(status)?;
    Ok(decoded)
}

/// Encode one complete member in private staging within the caller's capacity.
///
/// # Errors
/// Returns the limit status for refused input, capacity or allocation.
pub fn write(source: &[u8], capacity: u32) -> Result<Vec<u8>, i32> {
    if capacity as usize > MAX_BYTES {
        return Err(LIMIT);
    }
    Writer::default()
        .write_owned(source, capacity as usize)
        .map_err(|error| match error {
            WriteError::Input | WriteError::Output | WriteError::Allocation => LIMIT,
        })
}

fn status(error: Error) -> i32 {
    match error {
        Error::OutputSize | Error::Decode(AloneError::Size) => RANGE,
        Error::IndexLimit | Error::Decode(AloneError::Limit) => LIMIT,
        Error::Checksum => CHECKSUM,
        Error::Version => VERSION,
        Error::Framing | Error::Dictionary | Error::Decode(_) => INVALID,
    }
}

/// Stage a complete archive in ordered native lanes under one output budget.
///
/// # Errors
/// Rejects invalid member sizes, worker counts, oversized inputs and outputs,
/// or lane failures. The binding never returns a partial archive.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn write_parallel(source: &[u8], capacity: u32, member_bytes: u32, workers: u32) -> Result<Vec<u8>, i32> {
    use super::{BatchWriteError, MAX_MEMBER_INPUT, write::encode_owned};
    if source.len() > MAX_BYTES || capacity as usize > MAX_BYTES {
        return Err(LIMIT);
    }
    if !(1..=MAX_MEMBER_INPUT).contains(&(member_bytes as usize)) {
        return Err(RANGE);
    }
    if source.len().div_ceil(member_bytes as usize) > MAX_MEMBERS {
        return Err(LIMIT);
    }
    encode_owned(source, capacity as usize, member_bytes as usize, workers as usize).map_err(|error| match error {
        BatchWriteError::Lanes => RANGE,
        BatchWriteError::Allocation | BatchWriteError::Member { .. } => LIMIT,
        BatchWriteError::Spawn(_) => SPAWN,
        BatchWriteError::Panic(_) => PANIC,
    })
}
