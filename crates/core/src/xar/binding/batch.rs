//! Native batch wire contract shared by the C ABI and Node-API.

use alloc::{vec, vec::Vec};

use super::{LIMIT, MAX_INPUT, MAX_OUTPUT, MAX_PATH, NOT_FOUND, RANGE, RECEIPT_BYTES, encode_receipt, status};
use crate::xar::{BatchError, BatchLimits, Index, IndexLimits, ReadLimits, Selection};

const MAX_SELECTIONS: usize = 64;
const RECORD_BYTES: usize = 16;
/// Largest request packet, including the count and every path.
pub const MAX_BATCH_REQUEST: usize = 4 + MAX_SELECTIONS * (RECORD_BYTES + MAX_PATH);
/// Largest result packet, including one receipt per selection.
pub const MAX_BATCH_OUTPUT: usize = MAX_OUTPUT + MAX_SELECTIONS * RECEIPT_BYTES;

/// Read bounded selections against one verified index. See `opfs_xar_batch` in
/// the C header for the request and response layouts. An exact capacity, when
/// supplied by a caller-owned buffer, is checked before the archive is opened.
///
/// # Errors
/// Returns the stable foreign status of a refused batch.
pub fn batch(
    archive: &[u8],
    request: &[u8],
    workers: u32,
    flags: u32,
    capacity: Option<usize>,
) -> Result<Vec<u8>, i32> {
    if archive.len() > MAX_INPUT || request.len() > MAX_BATCH_REQUEST {
        return Err(LIMIT);
    }
    if !(1..=4).contains(&workers) || flags & !1 != 0 {
        return Err(RANGE);
    }
    let (count, mut remaining) = request.split_first_chunk::<4>().ok_or(RANGE)?;
    let count = u32::from_le_bytes(*count) as usize;
    if !(1..=MAX_SELECTIONS).contains(&count) {
        return Err(RANGE);
    }
    let mut requests = Vec::with_capacity(count);
    let mut payload = 0;
    for _ in 0..count {
        let (record, rest) = remaining.split_first_chunk::<RECORD_BYTES>().ok_or(RANGE)?;
        let offset = u64::from_le_bytes(record[..8].try_into().unwrap());
        let length = u32::from_le_bytes(record[8..12].try_into().unwrap()) as usize;
        let path_len = u32::from_le_bytes(record[12..].try_into().unwrap()) as usize;
        if path_len > MAX_PATH || length > MAX_OUTPUT - payload {
            return Err(LIMIT);
        }
        let (path, rest) = rest.split_at_checked(path_len).ok_or(RANGE)?;
        let path = core::str::from_utf8(path).map_err(|_| RANGE)?;
        if path.is_empty() || offset.checked_add(length as u64).is_none() {
            return Err(RANGE);
        }
        payload += length;
        requests.push((path, offset, length));
        remaining = rest;
    }
    let width = payload + count * RECEIPT_BYTES;
    if !remaining.is_empty() || capacity.is_some_and(|capacity| capacity != width) {
        return Err(RANGE);
    }

    let index = Index::open(archive, &mut vec![0; 32 * 1024], IndexLimits::default()).map_err(status)?;
    let selections = requests
        .into_iter()
        .map(|(path, offset, length)| {
            let entry = index
                .entries()
                .iter()
                .position(|entry| entry.path == path)
                .ok_or(NOT_FOUND)?;
            Ok(Selection { entry, offset, length })
        })
        .collect::<Result<Vec<_>, i32>>()?;
    let limits = BatchLimits {
        workers: workers as usize,
        member: ReadLimits {
            verify_checksums: flags == 0,
            ..ReadLimits::default()
        },
        ..BatchLimits::default()
    };
    let results = index.read_parallel(&selections, limits).map_err(|error| match error {
        BatchError::Width => RANGE,
        BatchError::Limit(_) => LIMIT,
        BatchError::Read { error, .. } => status(error),
        BatchError::Spawn(_) | BatchError::Panic(_) => -3,
    })?;
    let mut packet = Vec::with_capacity(width);
    for result in results {
        packet.extend_from_slice(&encode_receipt(&result.receipt));
        packet.extend_from_slice(&result.bytes);
    }
    Ok(packet)
}
