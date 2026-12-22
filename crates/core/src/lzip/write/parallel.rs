//! One bounded wave of independent Lzip member writes on native threads.

use alloc::vec::Vec;
use std::thread;

use super::{WriteError, Writer};

const MAX_LANES: usize = 4;

/// Why a native batch could not be written.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BatchWriteError {
    /// The caller supplied more than four members at once.
    Lanes,
    /// Allocation of the ordered lengths failed.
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
    let mut lengths = Vec::new();
    lengths
        .try_reserve_exact(members.len())
        .map_err(|_| BatchWriteError::Allocation)?;
    thread::scope(|scope| {
        let mut handles = [const { None }; MAX_LANES];
        let mut spawn_error = None;
        for (index, (source, destination)) in members.iter_mut().enumerate() {
            match thread::Builder::new().spawn_scoped(scope, || Writer::default().write(source, destination)) {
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
                Ok(Ok(length)) => {
                    lengths.push(length);
                    continue;
                }
                Ok(Err(error)) => BatchWriteError::Member { index, error },
                Err(_) => BatchWriteError::Panic(index),
            };
            first_error.get_or_insert(error);
        }
        first_error.or(spawn_error).map_or(Ok(lengths), Err)
    })
}
