//! Preflight and lane execution shared by buffered and positional XAR batches.

use alloc::{borrow::Cow, vec, vec::Vec};

use super::{Catalog, IndexError, ReadLimits, ReadTarget, Receipt, SourceError, read::ReadPlan};

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub(super) const MAX_WORKERS: usize = 4;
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

/// A decoded range in a file body or an extended attribute.
#[derive(Clone, Copy, Debug)]
pub struct TargetSelection {
    /// Logical value selected from the index.
    pub target: ReadTarget,
    /// First decoded byte requested.
    pub offset: u64,
    /// Number of bytes to return.
    pub length: usize,
}

impl From<Selection> for TargetSelection {
    fn from(selection: Selection) -> Self {
        Self {
            target: ReadTarget::File(selection.entry),
            offset: selection.offset,
            length: selection.length,
        }
    }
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
    /// Number of native lanes for a buffered batch, from one through four.
    /// A caller-thread positional batch requires one lane.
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

/// Positional batch failure with the original transport error, if one occurred.
#[derive(Debug, Eq, PartialEq)]
pub enum BatchSourceError<E> {
    /// Request admission or archive validation failed.
    Batch(BatchError),
    /// A specific selection could not retrieve an exact source span.
    Source {
        /// Position in the batch.
        request: usize,
        /// Error returned by the caller's source.
        error: E,
    },
}

impl Catalog {
    /// Admit every selection and aggregate work before reading any payload.
    pub(in crate::xar) fn plan_batch(
        &self,
        selections: impl ExactSizeIterator<Item = TargetSelection>,
        limits: BatchLimits,
    ) -> Result<Vec<ReadPlan<'_>>, BatchError> {
        if !(1..=MAX_REQUESTS).contains(&selections.len()) {
            return Err(BatchError::Width);
        }
        let mut packed = limits.packed.min(64 << 20);
        let mut decoded = limits.decoded.min(64 << 20);
        let mut output = limits.output.min(64 << 20);
        let mut plans = Vec::with_capacity(selections.len());
        for (request, selection) in selections.enumerate() {
            let error = |error| BatchError::Read { request, error };
            let end = selection
                .offset
                .checked_add(selection.length as u64)
                .ok_or(error(IndexError::Extent))?;
            let plan = self
                .plan(selection.target, selection.offset..end, selection.length, limits.member)
                .map_err(error)?;
            if plan.packed > packed || plan.decoded > decoded || selection.length > output {
                return Err(BatchError::Limit(request));
            }
            packed -= plan.packed;
            decoded -= plan.decoded;
            output -= selection.length;
            plans.push(plan);
        }
        Ok(plans)
    }
}

/// Complete a contiguous lane with private outputs and one reusable history window.
pub(super) fn read_lane<'src, E>(
    plans: &[ReadPlan<'_>],
    first: usize,
    mut read: impl FnMut(u64, usize) -> Result<Cow<'src, [u8]>, SourceError<E>>,
) -> Result<Vec<BatchRead>, BatchSourceError<E>> {
    let mut history = vec![0; 32 * 1024];
    let mut results = Vec::with_capacity(plans.len());
    for (at, plan) in plans.iter().enumerate() {
        let request = first + at;
        let mut bytes = vec![0; plan.output.len()];
        let receipt = plan
            .read(&mut bytes, &mut history, &mut read)
            .map_err(|error| match error {
                SourceError::Archive(error) => BatchSourceError::Batch(BatchError::Read { request, error }),
                SourceError::Read(error) => BatchSourceError::Source { request, error },
            })?;
        results.push(BatchRead { bytes, receipt });
    }
    Ok(results)
}
