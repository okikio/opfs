//! Native scoped lanes over one admitted Snappy frame.

use alloc::vec::Vec;
use core::ops::Range;
use std::thread;

use super::{Error, Frame, Limits, Plan};

/// Refusal of one complete native Snappy frame.
#[derive(Debug, Eq, PartialEq)]
pub enum ParallelError {
    /// The requested lane count lies outside one to four.
    Workers,
    /// The frame or its cumulative budgets failed admission before dispatch.
    Frame(Error),
    /// A data chunk failed verification. The range includes its wire header.
    Chunk {
        /// Chunk bytes in the supplied source.
        wire: Range<usize>,
        /// Decode or integrity refusal.
        error: Error,
    },
    /// The lane whose first chunk starts at this offset could not be started.
    Spawn(usize),
    /// A lane panicked. The offset refers to that lane's first chunk.
    Panic(usize),
}

/// Decode a complete framed stream into caller-owned storage using up to four native lanes.
///
/// Admission checks the frame before any write or thread start. Verified bodies are written in source order into
/// disjoint destination ranges. The return value is the decoded width. Trailing destination bytes are untouched.
///
/// # Errors
///
/// Refuses malformed metadata, exhausted limits, an inadequate destination or a chunk that fails decoding or CRC32C.
/// All started lanes are joined on failure. Destination bytes are provisional unless the call returns success.
pub fn decode_frame_parallel(
    source: &[u8],
    output: &mut [u8],
    limits: Limits,
    workers: usize,
) -> Result<usize, ParallelError> {
    let frame = FramePlan::new(source, limits, workers)?;
    frame.decode(output)
}

/// Frame admission is reused by the foreign adapter so it allocates only the decoded extent.
pub(super) struct FramePlan<'a> {
    chunks: Vec<Plan<'a>>,
    workers: usize,
    pub(super) size: usize,
}

impl<'a> FramePlan<'a> {
    pub(super) fn new(source: &'a [u8], limits: Limits, workers: usize) -> Result<Self, ParallelError> {
        if !(1..=4).contains(&workers) {
            return Err(ParallelError::Workers);
        }
        let mut reader = Frame::new(source, limits).map_err(ParallelError::Frame)?;
        let mut chunks = Vec::new();
        while let Some(plan) = reader.plan_next().map_err(ParallelError::Frame)? {
            reader.advance(&plan);
            chunks.try_reserve(1).map_err(|_| ParallelError::Frame(Error::Limit))?;
            chunks.push(plan);
        }
        Ok(Self {
            chunks,
            workers,
            size: limits.output_bytes - reader.remaining,
        })
    }

    pub(super) fn decode(&self, output: &mut [u8]) -> Result<usize, ParallelError> {
        let mut output = output
            .get_mut(..self.size)
            .ok_or(ParallelError::Frame(Error::Capacity))?;
        if self.workers == 1 || self.chunks.len() < 2 {
            decode_lane(&self.chunks, output)?;
            return Ok(self.size);
        }

        let width = self.chunks.len().div_ceil(self.workers);
        thread::scope(|scope| {
            let mut lanes = Vec::with_capacity(self.workers);
            let mut spawn_error = None;
            for chunks in self.chunks.chunks(width) {
                let first = chunks[0].wire.start;
                let length = chunks.iter().map(|plan| plan.chunk.size).sum();
                let (slot, rest) = output.split_at_mut(length);
                output = rest;
                match thread::Builder::new().spawn_scoped(scope, move || decode_lane(chunks, slot)) {
                    Ok(lane) => lanes.push((first, lane)),
                    Err(_) => {
                        spawn_error = Some(ParallelError::Spawn(first));
                        break;
                    }
                }
            }

            let mut failure = None;
            for (first, lane) in lanes {
                // Join in wire order and keep the earliest failure, including one before a failed spawn.
                let error = match lane.join() {
                    Ok(result) => result.err(),
                    Err(_) => Some(ParallelError::Panic(first)),
                };
                failure = failure.or(error);
            }
            failure.or(spawn_error).map_or(Ok(self.size), Err)
        })
    }
}

/// Each lane owns the contiguous plaintext extent for its wire-ordered chunks.
fn decode_lane(chunks: &[Plan<'_>], mut output: &mut [u8]) -> Result<(), ParallelError> {
    for plan in chunks {
        let (slot, rest) = output.split_at_mut(plan.chunk.size);
        plan.chunk.verify(slot).map_err(|error| ParallelError::Chunk {
            wire: plan.wire.clone(),
            error,
        })?;
        output = rest;
    }
    Ok(())
}
