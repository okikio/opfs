//! Scoped writes of independent Lzip members on native threads.

use alloc::vec::Vec;
use core::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use super::{MIN_MEMBER_BYTES, WriteError, Writer};

const MAX_LANES: usize = 4;

/// Why a native batch could not be written.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BatchWriteError {
    /// The caller supplied more than four members at once.
    Lanes,
    /// Allocation of ordered results or the complete archive failed.
    Allocation,
    /// The operating system refused to start a lane.
    Spawn(usize),
    /// A lane panicked before it could report its result.
    Panic(usize),
    /// A member could not be encoded.
    Member {
        /// Zero-based position in the input batch.
        index: usize,
        /// The writer's admission or encoding error.
        error: WriteError,
    },
}

/// Write up to four independent members into disjoint caller buffers on scoped native threads.
///
/// Returns exact sizes in selection order. Every started thread joins before the
/// function returns. If several lanes fail, it reports the first in selection order.
///
/// # Errors
/// Rejects oversized batches and reports lane failures. All destinations are
/// scratch until the entire batch succeeds.
pub fn write_parallel(members: &mut [(&[u8], &mut [u8])]) -> Result<Vec<usize>, BatchWriteError> {
    if members.len() > MAX_LANES {
        return Err(BatchWriteError::Lanes);
    }
    scoped(members.iter_mut(), |(source, destination)| {
        Writer::default().write(source, destination)
    })
}

/// Partition the input by complete members. Each lane reuses one writer and
/// publishes only to its private staging until every lane joins.
pub(in crate::lzip) fn encode_owned(
    source: &[u8],
    capacity: usize,
    member_bytes: usize,
    workers: usize,
) -> Result<Vec<u8>, BatchWriteError> {
    if !(1..=MAX_LANES).contains(&workers) {
        return Err(BatchWriteError::Lanes);
    }
    let count = source.len().div_ceil(member_bytes).max(1);
    if count > capacity / MIN_MEMBER_BYTES {
        return Err(BatchWriteError::Member {
            index: 0,
            error: WriteError::Output,
        });
    }
    let remaining = AtomicUsize::new(capacity);
    let width = count.div_ceil(workers) * member_bytes;
    if width >= source.len() {
        return encode_lane(source, member_bytes, &remaining)
            .map_err(|error| BatchWriteError::Member { index: 0, error });
    }
    let results = scoped(source.chunks(width), |input| {
        encode_lane(input, member_bytes, &remaining)
    })?;
    let length = capacity - remaining.into_inner();
    let mut lanes = results.into_iter();
    let mut output = lanes.next().expect("a parallel source has at least one lane");
    output
        .try_reserve_exact(length - output.len())
        .map_err(|_| BatchWriteError::Allocation)?;
    for lane in lanes {
        output.extend_from_slice(&lane);
    }
    Ok(output)
}

fn encode_lane(source: &[u8], member_bytes: usize, remaining: &AtomicUsize) -> Result<Vec<u8>, WriteError> {
    let mut output = Vec::new();
    let mut writer = Writer::default();
    // Empty input still has one independently decodable member.
    for member in source.chunks(member_bytes).chain(source.is_empty().then_some(source)) {
        let before = output.len();
        let mut left = remaining.load(Ordering::Relaxed);
        writer.append(member, &mut output, left)?;
        let size = output.len() - before;
        // Relaxed ordering suffices for a numeric budget. The scoped joins
        // synchronize the contents of each lane's output.
        loop {
            let next = left.checked_sub(size).ok_or(WriteError::Output)?;
            match remaining.compare_exchange_weak(left, next, Ordering::Relaxed, Ordering::Relaxed) {
                Ok(_) => break,
                Err(current) => left = current,
            }
        }
    }
    Ok(output)
}

/// Start only the bounded batch of lanes and preserve result order across joins.
fn scoped<Input: Send, Output: Send>(
    jobs: impl ExactSizeIterator<Item = Input>,
    write: impl Fn(Input) -> Result<Output, WriteError> + Sync,
) -> Result<Vec<Output>, BatchWriteError> {
    let mut results = Vec::new();
    results
        .try_reserve_exact(jobs.len())
        .map_err(|_| BatchWriteError::Allocation)?;
    let write = &write;
    thread::scope(|scope| {
        let mut handles = [const { None }; MAX_LANES];
        let mut spawn_error = None;
        for (index, job) in jobs.enumerate() {
            match thread::Builder::new().spawn_scoped(scope, move || write(job)) {
                Ok(handle) => handles[index] = Some(handle),
                Err(_) => {
                    spawn_error = Some(BatchWriteError::Spawn(index));
                    break;
                }
            }
        }
        let mut first_error = None;
        for (index, handle) in handles.into_iter().flatten().enumerate() {
            let error = match handle.join() {
                Ok(Ok(result)) => {
                    results.push(result);
                    continue;
                }
                Ok(Err(error)) => BatchWriteError::Member { index, error },
                Err(_) => BatchWriteError::Panic(index),
            };
            first_error.get_or_insert(error);
        }
        first_error.or(spawn_error).map_or(Ok(results), Err)
    })
}
