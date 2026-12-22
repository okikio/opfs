//! Replay CRC-verified blocks in disjoint output spans while one cursor parses the next block.

use super::{Bzip, Counters, Decoder, Error, Limits, Need, Progress, Status, check_kernel};
use alloc::vec::Vec;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::thread;

/// A buffered threaded read stopped before complete member verification.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParallelError {
    /// Framing, block verification or work admission failed.
    Decode(Error),
    /// The caller supplied fewer than the expanded bytes.
    Destination,
    /// The worker limit is outside 1..=4.
    WorkerLimit,
    /// A replay thread could not be started or joined.
    Worker,
}

impl From<Error> for ParallelError {
    fn from(error: Error) -> Self {
        Self::Decode(error)
    }
}

/// Completed member evidence after all replay work has joined.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParallelResult {
    /// Exact cumulative work for the completed member.
    pub progress: Progress,
    /// Admitted execution lanes, including the parser. Workspace can lower the requested width.
    pub lanes: usize,
    /// Conservative logical workspace admitted for those lanes.
    pub workspace_bytes: usize,
}

struct Job<'a> {
    block: Bzip,
    target: &'a mut [u8],
    visits: u64,
}

/// Each lane accepts one job. The cursor must receive that block back before sending another.
struct Lane<'a> {
    submit: SyncSender<Job<'a>>,
    done: Receiver<Result<Bzip, ParallelError>>,
    pending: bool,
}

impl Lane<'_> {
    fn take(&mut self) -> Result<Option<Bzip>, ParallelError> {
        if !self.pending {
            return Ok(None);
        }
        self.pending = false;
        self.done.recv().map_err(|_| ParallelError::Worker)?.map(Some)
    }
}

/// Read one complete member with bounded scoped threads. The caller thread parses and verifies
/// blocks in wire order. Verified blocks can replay concurrently while it verifies the next block.
/// A lane owns one transformed block and its disjoint output span until joined. The limit counts
/// the caller, and the workspace budget caps the chosen width. Bytes beyond the written prefix are untouched.
/// # Errors
/// Refuses bad framing, exceeded limits, short destinations and worker failures. On error the
/// destination may already hold an earlier verified prefix. All workers join before return.
pub fn decode_parallel(
    input: &[u8],
    output: &mut [u8],
    limits: Limits,
    workers: usize,
) -> Result<ParallelResult, ParallelError> {
    if !(1..=4).contains(&workers) {
        return Err(ParallelError::WorkerLimit);
    }
    let mut decoder = Decoder::new(limits)?;
    let mut lanes = 1;
    let mut input = input;
    let mut output = output;
    thread::scope(|scope| {
        let mut pool: Vec<Lane<'_>> = Vec::new();
        let mut handles = Vec::new();
        let mut next_lane = 0;
        let result = (|| {
            loop {
                let step = decoder.step_mode::<true>(input, &mut [], true)?;
                input = &input[step.read..];
                match step.need {
                    Need::Yield => {}
                    Need::Done => {
                        return Ok(ParallelResult {
                            progress: decoder.progress(),
                            lanes,
                            workspace_bytes: if decoder.progress.verified_blocks == 0 {
                                decoder.workspace_bytes()
                            } else {
                                lanes * decoder.block_workspace_bytes()
                            },
                        });
                    }
                    Need::Block { .. } => {
                        let bytes = decoder.prepare_block()?;
                        let size = usize::try_from(bytes).map_err(|_| ParallelError::Destination)?;
                        if size > output.len() {
                            return Err(ParallelError::Destination);
                        }
                        if decoder.progress.verified_blocks == 1 {
                            lanes = workers.min(limits.memory_bytes / decoder.block_workspace_bytes());
                        }
                        let (block, visits) = decoder.admit_replay(bytes)?;
                        let (target, rest) = core::mem::take(&mut output).split_at_mut(size);
                        output = rest;
                        if lanes == 1 {
                            decoder.block = Some(replay(block, target, visits)?);
                        } else {
                            if next_lane == pool.len() {
                                let (submit, jobs) = sync_channel::<Job<'_>>(1);
                                let (results, done) = sync_channel(1);
                                let handle = thread::Builder::new()
                                    .spawn_scoped(scope, move || {
                                        for job in jobs {
                                            if results.send(replay(job.block, job.target, job.visits)).is_err() {
                                                break;
                                            }
                                        }
                                    })
                                    .map_err(|_| ParallelError::Worker)?;
                                handles.push(handle);
                                pool.push(Lane {
                                    submit,
                                    done,
                                    pending: false,
                                });
                            }
                            let lane = &mut pool[next_lane];
                            decoder.block = lane.take()?;
                            lane.submit
                                .send(Job { block, target, visits })
                                .map_err(|_| ParallelError::Worker)?;
                            lane.pending = true;
                            next_lane = (next_lane + 1) % (lanes - 1);
                        }
                    }
                    // A complete final input cannot need another source span, and each verified
                    // block is detached for replay before the cursor can request output.
                    Need::Input | Need::Output => unreachable!("buffered parser stopped unexpectedly"),
                }
            }
        })();
        let mut joined = Ok(());
        for lane in &mut pool {
            joined = joined.and(lane.take().map(|_| ()));
        }
        drop(pool);
        for handle in handles {
            joined = joined.and(handle.join().map_err(|_| ParallelError::Worker));
        }
        result.and_then(|receipt| joined.map(|()| receipt))
    })
}

impl Decoder {
    /// Finish the transform of one entropy-decoded block with the remaining member budget.
    fn prepare_block(&mut self) -> Result<u64, Error> {
        debug_assert!(matches!(self.phase, super::Phase::Invert));
        let mut counters = self.counters(u64::MAX, false);
        let block = self.block.as_mut().expect("admitted block");
        prepare(block, &mut counters)?;
        self.progress.steps = counters.steps;
        self.progress.decoded_bytes += counters.decoded;
        self.finish_verification()?;
        Ok(self.remaining)
    }

    /// Reserve the exact work before moving a verified block to another thread. The reader will
    /// start the next marker on the same bit cursor while replay borrows its distinct output span.
    fn admit_replay(&mut self, bytes: u64) -> Result<(Bzip, u64), Error> {
        let visits = u64::from(self.block.as_ref().expect("verified block").replay_visits);
        if bytes > self.limits.output_bytes - self.progress.output_bytes
            || bytes > self.limits.decoded_bytes - self.progress.decoded_bytes
        {
            return Err(Error::Budget);
        }
        self.charge(bytes + visits)?;
        self.progress.output_bytes += bytes;
        self.progress.decoded_bytes += bytes;
        self.remaining = 0;
        self.phase = super::Phase::Magic;
        Ok((self.block.take().expect("verified block"), visits))
    }
}

/// Inverse transform and CRC only touch the selected block. The caller merges the
/// checksum and counters in wire order before this block can borrow an output span.
fn prepare(block: &mut Bzip, counters: &mut Counters) -> Result<(), Error> {
    let inverted = block.invert(counters);
    check_kernel(inverted)?;
    debug_assert_eq!(inverted, Status::Done);
    let verified = block.verify(counters);
    check_kernel(verified)?;
    debug_assert_eq!(verified, Status::Done);
    Ok(())
}

fn replay(mut block: Bzip, out: &mut [u8], visits: u64) -> Result<Bzip, ParallelError> {
    let mut counters = Counters {
        max_steps: visits,
        next_yield: u64::MAX,
        ..Counters::default()
    };
    let result = block.emit(out, &mut counters);
    check_kernel(result)?;
    if result != Status::Done || counters.steps != visits {
        return Err(Error::Block(super::super::REPLAY).into());
    }
    Ok(block)
}
