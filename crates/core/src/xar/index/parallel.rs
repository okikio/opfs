//! Bounded native batching over one verified, immutable XAR index.

use alloc::{vec, vec::Vec};
use std::thread;

use super::{Index, IndexError, ReadLimits, Receipt, SourceError, read::ReadPlan, source};

const MAX_WORKERS: usize = 4;
const MAX_REQUESTS: usize = 64;

/// One logical selection from an entry in the opened index.
#[derive(Clone, Copy, Debug)]
pub struct Selection {
    /// Position in the index's document-order entry array.
    pub entry: usize,
    /// Offset within the decoded member.
    pub offset: u64,
    /// Number of bytes to return.
    pub length: usize,
}

/// Work limits for a complete native batch.
#[derive(Clone, Copy, Debug)]
pub struct BatchLimits {
    /// Per-member decode and verification policy.
    pub member: ReadLimits,
    /// Total stored bytes across all selections, counting repeated reads.
    pub packed: usize,
    /// Total decoded bytes, including complete checksummed or zlib members.
    pub decoded: usize,
    /// Total bytes retained in the returned previews.
    pub output: usize,
    /// Number of lanes to schedule, from one through four.
    pub workers: usize,
}

impl Default for BatchLimits {
    fn default() -> Self {
        Self {
            member: ReadLimits::default(),
            packed: 64 << 20,
            decoded: 64 << 20,
            output: 16 << 20,
            workers: 1,
        }
    }
}

/// A complete selection and its normal per-member receipt.
#[derive(Debug, Eq, PartialEq)]
pub struct BatchRead {
    /// Owned preview bytes.
    pub bytes: Vec<u8>,
    /// Read work and separate checksum scopes.
    pub receipt: Receipt,
}

/// A native batch failure. Partial outputs are dropped.
#[derive(Debug, Eq, PartialEq)]
pub enum BatchError {
    /// The request count or worker count is outside the batch profile.
    Width,
    /// Aggregate work exceeded a limit at this request.
    Limit(usize),
    /// An individual request was refused.
    Read {
        /// Position in the batch, independent of the entry ordinal.
        request: usize,
        /// The error that a corresponding individual read returns.
        error: IndexError,
    },
    /// Could not start the lane beginning at this request.
    Spawn(usize),
    /// The lane beginning at this request did not return normally.
    Panic(usize),
}

impl Index<'_> {
    /// Read up to 64 selections from one borrowed archive using up to four
    /// scoped lanes. One lane runs inline. Each lane reuses a history window
    /// and all lanes borrow the already admitted immutable index.
    ///
    /// # Errors
    ///
    /// Preflight refuses the batch before reading any payload if a selection
    /// or aggregate limit fails. The first failed lane in request order is
    /// reported after all started lanes join. No partial results are returned.
    pub fn read_parallel(&self, selections: &[Selection], limits: BatchLimits) -> Result<Vec<BatchRead>, BatchError> {
        if !(1..=MAX_REQUESTS).contains(&selections.len()) || !(1..=MAX_WORKERS).contains(&limits.workers) {
            return Err(BatchError::Width);
        }
        let mut packed = limits.packed.min(64 << 20);
        let mut decoded = limits.decoded.min(64 << 20);
        let mut output = limits.output.min(64 << 20);
        let mut plans = Vec::with_capacity(selections.len());
        for (request, selection) in selections.iter().enumerate() {
            let error = |error| BatchError::Read { request, error };
            let end = selection
                .offset
                .checked_add(selection.length as u64)
                .ok_or(error(IndexError::Extent))?;
            let plan = self
                .data
                .plan(selection.entry, selection.offset..end, selection.length, limits.member)
                .map_err(error)?;
            if plan.packed > packed || plan.decoded > decoded || selection.length > output {
                return Err(BatchError::Limit(request));
            }
            packed -= plan.packed;
            decoded -= plan.decoded;
            output -= selection.length;
            plans.push(plan);
        }

        if limits.workers == 1 || plans.len() == 1 {
            return read_lane(self.archive, &plans, 0);
        }

        let width = plans.len().div_ceil(limits.workers);
        thread::scope(|scope| {
            let mut lanes = Vec::with_capacity(limits.workers);
            let mut spawn_error = None;
            for (at, plans) in plans.chunks(width).enumerate() {
                let first = at * width;
                let archive = self.archive;
                match thread::Builder::new().spawn_scoped(scope, move || read_lane(archive, plans, first)) {
                    Ok(lane) => lanes.push((first, lane)),
                    Err(_) => {
                        spawn_error = Some(BatchError::Spawn(first));
                        break;
                    }
                }
            }

            let mut results = Vec::with_capacity(selections.len());
            let mut failure = None;
            for (first, lane) in lanes {
                // Join even after a failure, so a later thread cannot unwind the scope.
                match lane.join() {
                    Ok(Ok(mut values)) if failure.is_none() => results.append(&mut values),
                    Ok(Err(error)) if failure.is_none() => failure = Some(error),
                    Err(_) if failure.is_none() => failure = Some(BatchError::Panic(first)),
                    _ => {}
                }
            }
            failure.or(spawn_error).map_or(Ok(results), Err)
        })
    }
}

/// Complete one contiguous section in request order with private outputs.
fn read_lane(archive: &[u8], plans: &[ReadPlan<'_>], first: usize) -> Result<Vec<BatchRead>, BatchError> {
    let mut history = vec![0; 32 * 1024];
    let mut read = source::slice(archive);
    let mut results = Vec::with_capacity(plans.len());
    for (at, plan) in plans.iter().enumerate() {
        let mut bytes = vec![0; plan.output.len()];
        let receipt = plan
            .read(&mut bytes, &mut history, &mut read)
            .map_err(|error| BatchError::Read {
                request: first + at,
                error: SourceError::format_only(error),
            })?;
        results.push(BatchRead { bytes, receipt });
    }
    Ok(results)
}
