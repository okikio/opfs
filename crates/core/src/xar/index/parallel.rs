//! Bounded native batching over one verified, immutable XAR index.

use alloc::vec::Vec;
use std::thread;

use super::{
    Index,
    batch::{BatchError, BatchLimits, BatchRead, BatchSourceError, MAX_WORKERS, Selection, TargetSelection, read_lane},
    read::ReadPlan,
    source,
};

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
        self.read_parallel_selections(selections.iter().copied().map(TargetSelection::from), limits)
    }

    /// Dispatch whole-file or attribute previews on scoped lanes.
    ///
    /// # Errors
    /// Applies the same admission, ordering and failure rules as `read_parallel`.
    pub fn read_parallel_targets(
        &self,
        selections: &[TargetSelection],
        limits: BatchLimits,
    ) -> Result<Vec<BatchRead>, BatchError> {
        self.read_parallel_selections(selections.iter().copied(), limits)
    }

    fn read_parallel_selections(
        &self,
        selections: impl ExactSizeIterator<Item = TargetSelection>,
        limits: BatchLimits,
    ) -> Result<Vec<BatchRead>, BatchError> {
        if !(1..=MAX_WORKERS).contains(&limits.workers) {
            return Err(BatchError::Width);
        }
        let plans = self.data.plan_batch(selections, limits)?;
        if limits.workers == 1 || plans.len() == 1 {
            return read_buffered(self.archive, &plans, 0);
        }

        let width = plans.len().div_ceil(limits.workers);
        thread::scope(|scope| {
            let mut lanes = Vec::with_capacity(limits.workers);
            let mut spawn_error = None;
            for (at, plans) in plans.chunks(width).enumerate() {
                let first = at * width;
                let archive = self.archive;
                match thread::Builder::new().spawn_scoped(scope, move || read_buffered(archive, plans, first)) {
                    Ok(lane) => lanes.push((first, lane)),
                    Err(_) => {
                        spawn_error = Some(BatchError::Spawn(first));
                        break;
                    }
                }
            }

            let mut results = Vec::with_capacity(plans.len());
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

/// Adapt a slice-backed lane, whose transport cannot fail, to its existing batch error.
fn read_buffered(archive: &[u8], plans: &[ReadPlan<'_>], first: usize) -> Result<Vec<BatchRead>, BatchError> {
    read_lane(plans, first, source::slice(archive)).map_err(|error| match error {
        BatchSourceError::Batch(error) => error,
        BatchSourceError::Source { error, .. } => match error {},
    })
}
