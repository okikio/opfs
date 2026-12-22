//! Native batch wire contract shared by the C ABI and Node-API.

use alloc::{vec, vec::Vec};

use super::{
    AtError, FLAG_ATTRIBUTE, LIMIT, MAX_OUTPUT, MAX_SELECTOR, NamedTarget, RANGE, RECEIPT_BYTES, encode_receipt, status,
};
use crate::xar::{
    BatchError, BatchLimits, BatchRead, BatchSourceError, Entry, IndexLimits, RangeIndex, ReadLimits, TargetSelection,
};
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
use {super::MAX_INPUT, crate::xar::Index};

mod session;
pub use session::{BatchSession, batch_toc_width};

const MAX_SELECTIONS: usize = 64;
const RECORD_BYTES: usize = 16;
/// Largest request packet, including the count and every path.
pub const MAX_BATCH_REQUEST: usize = 4 + MAX_SELECTIONS * (RECORD_BYTES + MAX_SELECTOR);
/// Largest result packet, including one receipt per selection.
pub const MAX_BATCH_OUTPUT: usize = MAX_OUTPUT + MAX_SELECTIONS * RECEIPT_BYTES;

/// Read bounded selections against one verified index. See `opfs_xar_batch` in
/// the C header for the request and response layouts. An exact capacity, when
/// supplied by a caller-owned buffer, is checked before the archive is opened.
///
/// # Errors
/// Returns the stable foreign status of a refused batch.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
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
    if !(1..=4).contains(&workers) {
        return Err(RANGE);
    }
    let (requests, width) = requests(request, flags, capacity)?;
    let index = Index::open(archive, &mut vec![0; 32 * 1024], IndexLimits::default()).map_err(status)?;
    let selections = resolve(requests, index.entries())?;
    let results = index
        .read_parallel_targets(&selections, limits(flags, workers))
        .map_err(batch_status)?;
    Ok(packet(results, width))
}

/// Read an ordered batch from one positional snapshot. The source callback stays
/// on the caller's thread, and all reads use the same verified index.
///
/// # Errors
/// Returns an archive status or the exact source failure without publishing output.
pub fn batch_at<E>(
    source_len: u64,
    read: impl FnMut(u64, &mut [u8]) -> Result<(), E>,
    request: &[u8],
    flags: u32,
    capacity: Option<usize>,
) -> Result<Vec<u8>, AtError<E>> {
    let (requests, width) = requests(request, flags, capacity).map_err(AtError::Status)?;
    let mut index = RangeIndex::open(source_len, read, &mut vec![0; 32 * 1024], IndexLimits::default())?;
    let selections = resolve(requests, index.entries()).map_err(AtError::Status)?;
    let results = index
        .read_targets(&selections, limits(flags, 1))
        .map_err(|error| match error {
            BatchSourceError::Batch(error) => AtError::Status(batch_status(error)),
            BatchSourceError::Source { error, .. } => AtError::Source(error),
        })?;
    Ok(packet(results, width))
}

type Request<'a> = (NamedTarget<'a>, u64, usize);

/// Validate the entire wire packet and exact destination width before opening an archive.
fn requests(request: &[u8], flags: u32, capacity: Option<usize>) -> Result<(Vec<Request<'_>>, usize), i32> {
    if request.len() > MAX_BATCH_REQUEST {
        return Err(LIMIT);
    }
    if flags & !(1 | FLAG_ATTRIBUTE) != 0 {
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
        if path_len > MAX_SELECTOR || length > MAX_OUTPUT - payload {
            return Err(LIMIT);
        }
        let (path, rest) = rest.split_at_checked(path_len).ok_or(RANGE)?;
        let target = NamedTarget::parse(path, flags)?;
        if offset.checked_add(length as u64).is_none() {
            return Err(RANGE);
        }
        payload += length;
        requests.push((target, offset, length));
        remaining = rest;
    }
    let width = payload + count * RECEIPT_BYTES;
    if !remaining.is_empty()
        || capacity.is_some_and(|capacity| capacity != width)
        || (flags & FLAG_ATTRIBUTE != 0 && !requests.iter().any(|(target, ..)| target.attribute.is_some()))
    {
        return Err(RANGE);
    }

    Ok((requests, width))
}

/// Resolve all names before the batch planner reads any payload.
fn resolve(requests: Vec<Request<'_>>, entries: &[Entry]) -> Result<Vec<TargetSelection>, i32> {
    requests
        .into_iter()
        .map(|(target, offset, length)| {
            Ok(TargetSelection {
                target: target.resolve(entries)?,
                offset,
                length,
            })
        })
        .collect()
}

fn limits(flags: u32, workers: u32) -> BatchLimits {
    BatchLimits {
        workers: workers as usize,
        member: ReadLimits {
            verify_checksums: flags & 1 == 0,
            ..ReadLimits::default()
        },
        ..BatchLimits::default()
    }
}

fn batch_status(error: BatchError) -> i32 {
    match error {
        BatchError::Width => RANGE,
        BatchError::Limit(_) => LIMIT,
        BatchError::Read { error, .. } => status(error),
        BatchError::Spawn(_) | BatchError::Panic(_) => -3,
    }
}

/// Publish the same wire layout for buffered and positional batches.
fn packet(results: Vec<BatchRead>, width: usize) -> Vec<u8> {
    let mut packet = Vec::with_capacity(width);
    for result in results {
        packet.extend_from_slice(&encode_receipt(&result.receipt));
        packet.extend_from_slice(&result.bytes);
    }
    packet
}
