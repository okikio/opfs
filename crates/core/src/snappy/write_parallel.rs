//! Scoped native writers over disjoint ranges of one staging buffer.

use alloc::vec::Vec;
use std::thread;

use super::write::HEADER_BYTES;
use super::{CHUNK_BYTES, Encoder, Error, STREAM_IDENTIFIER, WriteLimits, write_chunk};

/// Select match search or store every plaintext chunk.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WriteStrategy {
    /// Compress each chunk when doing so makes its packet smaller.
    Fast,
    /// Store each chunk with its masked CRC32C.
    Stored,
}

/// Refusal of a complete native Snappy write.
#[derive(Debug, Eq, PartialEq)]
pub enum ParallelWriteError {
    /// The requested lane count lies outside one to four.
    Workers,
    /// A limit, capacity or lane preparation refusal.
    Frame(Error),
    /// A lane could not be started. The offset is its first plaintext byte.
    Spawn(usize),
    /// A lane panicked. The offset is its first plaintext byte.
    Panic(usize),
}

/// Encode a complete frame into caller-owned storage using up to four scoped native lanes.
///
/// Each lane stages fixed input chunks privately. Only a complete frame is copied
/// to the caller, in the same order and representation as the serial writer.
/// Successful writes leave trailing destination bytes untouched.
///
/// # Errors
/// Refuses an invalid Worker count, an exhausted budget, a short destination or
/// a lane failure. Every started lane is joined and the destination is unchanged.
pub fn encode_frame_parallel(
    source: &[u8],
    output: &mut [u8],
    limits: WriteLimits,
    strategy: WriteStrategy,
    workers: usize,
) -> Result<usize, ParallelWriteError> {
    let frame = encode_owned(source, output.len(), limits, strategy, workers)?;
    output[..frame.len()].copy_from_slice(&frame);
    Ok(frame.len())
}

/// Reserve at most stored-frame length plus one compression scratch per lane.
/// Keep headroom distinct from the exact wire length admitted for publication.
pub(super) fn encode_owned(
    source: &[u8],
    capacity: usize,
    limits: WriteLimits,
    strategy: WriteStrategy,
    workers: usize,
) -> Result<Vec<u8>, ParallelWriteError> {
    if !(1..=4).contains(&workers) {
        return Err(ParallelWriteError::Workers);
    }
    let chunks = source.len().div_ceil(CHUNK_BYTES);
    let overflow = ParallelWriteError::Frame(Error::Limit);
    if source.len() > limits.plain_bytes || chunks >= limits.chunks {
        return Err(overflow);
    }
    let overhead = chunks
        .checked_mul(HEADER_BYTES)
        .and_then(|bytes| bytes.checked_add(STREAM_IDENTIFIER.len()))
        .ok_or(overflow)?;
    let maximum = overhead
        .checked_add(source.len())
        .ok_or(ParallelWriteError::Frame(Error::Limit))?;
    let minimum = match strategy {
        WriteStrategy::Fast => overhead + chunks,
        WriteStrategy::Stored => maximum,
    };
    admit(minimum, capacity, limits.wire_bytes)?;
    let mut stage = allocate(maximum)?;
    let (header, packets) = stage.split_at_mut(STREAM_IDENTIFIER.len());
    header.copy_from_slice(STREAM_IDENTIFIER);
    if source.is_empty() {
        return Ok(stage);
    }

    let width = chunks.div_ceil(workers) * CHUNK_BYTES;
    let lengths = if width >= source.len() {
        [encode_lane(source, packets, strategy)?, 0, 0, 0]
    } else {
        dispatch(source, packets, width, strategy)?
    };
    let written = STREAM_IDENTIFIER.len() + lengths.iter().sum::<usize>();
    admit(written, capacity, limits.wire_bytes)?;
    let mut from = STREAM_IDENTIFIER.len();
    let mut to = from;
    for (plain, length) in source.chunks(width).zip(lengths) {
        if from != to {
            stage.copy_within(from..from + length, to);
        }
        from += lane_capacity(plain);
        to += length;
    }
    stage.truncate(written);
    Ok(stage)
}

fn admit(bytes: usize, capacity: usize, limit: usize) -> Result<(), ParallelWriteError> {
    if bytes > limit {
        return Err(ParallelWriteError::Frame(Error::Limit));
    }
    if bytes > capacity {
        return Err(ParallelWriteError::Frame(Error::Capacity));
    }
    Ok(())
}

fn allocate(bytes: usize) -> Result<Vec<u8>, ParallelWriteError> {
    let mut output = Vec::new();
    output
        .try_reserve_exact(bytes)
        .map_err(|_| ParallelWriteError::Frame(Error::Limit))?;
    output.resize(bytes, 0);
    Ok(output)
}

fn lane_capacity(plain: &[u8]) -> usize {
    plain.len() + plain.len().div_ceil(CHUNK_BYTES) * HEADER_BYTES
}

fn dispatch(
    source: &[u8],
    output: &mut [u8],
    width: usize,
    strategy: WriteStrategy,
) -> Result<[usize; 4], ParallelWriteError> {
    let stride = lane_capacity(&source[..width]);
    thread::scope(|scope| {
        let mut lanes = Vec::with_capacity(4);
        let mut spawn_error = None;
        for (lane, (plain, slot)) in source.chunks(width).zip(output.chunks_mut(stride)).enumerate() {
            match thread::Builder::new().spawn_scoped(scope, move || encode_lane(plain, slot, strategy)) {
                Ok(handle) => lanes.push(handle),
                Err(_) => {
                    spawn_error = Some(ParallelWriteError::Spawn(lane * width));
                    break;
                }
            }
        }
        let mut failure = None;
        let mut lengths = [0; 4];
        for (lane, handle) in lanes.into_iter().enumerate() {
            match handle.join() {
                Ok(Ok(written)) => lengths[lane] = written,
                Ok(Err(error)) => failure = failure.or(Some(error)),
                Err(_) => failure = failure.or(Some(ParallelWriteError::Panic(lane * width))),
            }
        }
        failure.or(spawn_error).map_or(Ok(lengths), Err)
    })
}

/// A lane writes its own contiguous packet prefix and reuses one encoder scratch.
fn encode_lane(plain: &[u8], output: &mut [u8], strategy: WriteStrategy) -> Result<usize, ParallelWriteError> {
    let mut scratch = match strategy {
        WriteStrategy::Fast if plain.len() >= 8 => Some(allocate(plain.len().min(CHUNK_BYTES))?),
        _ => None,
    };
    let mut encoder = scratch.as_deref_mut().map(Encoder::new);
    let mut written = 0;
    for chunk in plain.chunks(CHUNK_BYTES) {
        written += write_chunk(chunk, &mut output[written..], encoder.as_mut())
            .map_err(ParallelWriteError::Frame)?
            .len();
    }
    Ok(written)
}
