//! Verify entropy-decoded blocks and replay their plaintext while one cursor parses the member.

use super::{Bzip, Counters, Decoder, Error, Limits, Need, Phase, Progress, QUANTUM, Status, check_kernel};
use alloc::{collections::VecDeque, vec::Vec};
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
    /// A block worker could not be started or joined.
    Worker,
}

impl From<Error> for ParallelError {
    fn from(error: Error) -> Self {
        Self::Decode(error)
    }
}

/// Completed member evidence after all block work has joined.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParallelResult {
    /// Exact cumulative work for the completed member.
    pub progress: Progress,
    /// Admitted execution lanes, including the parser. Workspace can lower the requested width.
    pub lanes: usize,
    /// Conservative logical workspace admitted for those lanes.
    pub workspace_bytes: usize,
    #[cfg(test)]
    pub(super) scheduled: u32,
}

/// A grant includes later replay, so the parser cannot consume work needed by an earlier block.
#[derive(Clone, Copy, Default)]
struct Work {
    steps: u64,
    decoded: u64,
}

impl Work {
    fn block(block: &Bzip, output: u64) -> Self {
        let bytes = u64::from(block.position());
        // Four literal visits and one repeat count expand to at most 259 plaintext bytes.
        let expanded = 52 * bytes;
        // Replay is refused before work begins if the expanded extent exceeds the output allowance.
        let replay = expanded.min(output);
        Self {
            steps: 3 * bytes + expanded + replay,
            decoded: expanded + replay,
        }
    }

    fn fits(self, decoder: &Decoder) -> bool {
        self.steps <= decoder.limits.steps - decoder.progress.steps
            && self.decoded <= decoder.limits.decoded_bytes - decoder.progress.decoded_bytes
    }

    fn with(self, work: Self) -> Self {
        // At most three grants plus one parser step. Transformed blocks are at most 900,000 bytes.
        Self {
            steps: self.steps + work.steps,
            decoded: self.decoded + work.decoded,
        }
    }

    fn release(&mut self, work: Self) {
        self.steps -= work.steps;
        self.decoded -= work.decoded;
    }
}

enum Job<'a> {
    Verify {
        block: Bzip,
        grant: Work,
    },
    Replay {
        block: Bzip,
        target: &'a mut [u8],
        visits: u64,
    },
}

enum Finished {
    Verified(Bzip, Counters),
    Replayed(Bzip),
}

impl Job<'_> {
    fn replay(self) -> Result<Bzip, ParallelError> {
        let Self::Replay { block, target, visits } = self else {
            unreachable!("caller received verification in place of admitted output")
        };
        replay(block, target, visits)
    }

    fn run(self) -> Result<Finished, ParallelError> {
        match self {
            Self::Verify { mut block, grant } => {
                let mut counters = Counters {
                    max_steps: grant.steps,
                    decoded_left: grant.decoded,
                    next_yield: u64::MAX,
                    ..Counters::default()
                };
                prepare(&mut block, &mut counters)?;
                Ok(Finished::Verified(block, counters))
            }
            Self::Replay { block, target, visits } => replay(block, target, visits).map(Finished::Replayed),
        }
    }
}

#[derive(Clone, Copy)]
enum Pending {
    Verify { crc: u32, grant: Work },
    Replay,
}

/// A lane owns at most one block across its request and reply. The parser owns one additional block.
struct Lane<'a> {
    submit: SyncSender<Job<'a>>,
    done: Receiver<Result<Finished, ParallelError>>,
    pending: Option<Pending>,
}

impl<'a> Lane<'a> {
    fn send(&mut self, job: Job<'a>, pending: Pending) -> Result<(), ParallelError> {
        debug_assert!(self.pending.is_none());
        self.submit.send(job).map_err(|_| ParallelError::Worker)?;
        self.pending = Some(pending);
        Ok(())
    }

    fn take(&mut self) -> Result<Finished, ParallelError> {
        debug_assert!(self.pending.is_some());
        self.pending = None;
        self.done.recv().map_err(|_| ParallelError::Worker)?
    }
}

struct Pool<'a, 'scope, 'env> {
    scope: &'scope thread::Scope<'scope, 'env>,
    lanes: Vec<Lane<'a>>,
    handles: Vec<thread::ScopedJoinHandle<'scope, ()>>,
    /// Verification results commit in request order, irrespective of when a worker finishes.
    waiting: VecDeque<usize>,
    reserved: Work,
    #[cfg(test)]
    scheduled: u32,
}

impl<'a: 'scope, 'scope, 'env> Pool<'a, 'scope, 'env> {
    fn new(scope: &'scope thread::Scope<'scope, 'env>) -> Self {
        Self {
            scope,
            lanes: Vec::new(),
            handles: Vec::new(),
            waiting: VecDeque::new(),
            reserved: Work::default(),
            #[cfg(test)]
            scheduled: 0,
        }
    }

    fn available(&mut self, max: usize, decoder: &mut Decoder) -> Result<Option<usize>, ParallelError> {
        if let Some(index) = self.lanes.iter().position(|lane| lane.pending.is_none()) {
            return Ok(Some(index));
        }
        if self.lanes.len() < max {
            let (submit, jobs) = sync_channel::<Job<'a>>(1);
            let (results, done) = sync_channel(1);
            let handle = thread::Builder::new()
                .spawn_scoped(self.scope, move || {
                    for job in jobs {
                        if results.send(job.run()).is_err() {
                            break;
                        }
                    }
                })
                .map_err(|_| ParallelError::Worker)?;
            let index = self.lanes.len();
            self.handles.push(handle);
            self.lanes.push(Lane {
                submit,
                done,
                pending: None,
            });
            return Ok(Some(index));
        }
        for (index, lane) in self.lanes.iter_mut().enumerate() {
            if matches!(lane.pending, Some(Pending::Replay)) {
                let Finished::Replayed(block) = lane.take()? else {
                    unreachable!("replay lane returned verification")
                };
                // The current block might already be partly parsed. Recycle only an empty slot.
                if decoder.block.is_none() {
                    decoder.block = Some(block);
                }
                return Ok(Some(index));
            }
        }
        Ok(None)
    }

    fn dispatch(&mut self, lane: usize, block: Bzip, crc: u32, grant: Work) -> Result<(), ParallelError> {
        self.lanes[lane].send(Job::Verify { block, grant }, Pending::Verify { crc, grant })?;
        self.waiting.push_back(lane);
        self.reserved = self.reserved.with(grant);
        #[cfg(test)]
        {
            self.scheduled += 1;
        }
        Ok(())
    }

    fn verified(
        &mut self,
        decoder: &mut Decoder,
        output: &mut &'a mut [u8],
    ) -> Result<(usize, Job<'a>), ParallelError> {
        let index = self.waiting.pop_front().expect("queued verification");
        let lane = &mut self.lanes[index];
        let Some(Pending::Verify { crc, grant }) = lane.pending else {
            unreachable!("queued lane must own verification")
        };
        self.reserved.release(grant);
        let Finished::Verified(block, counters) = lane.take()? else {
            unreachable!("verification lane returned replay")
        };
        let job = commit(decoder, output, block, crc, counters)?;
        Ok((index, job))
    }

    fn commit_next(&mut self, decoder: &mut Decoder, output: &mut &'a mut [u8]) -> Result<(), ParallelError> {
        let (index, job) = self.verified(decoder, output)?;
        self.lanes[index].send(job, Pending::Replay)
    }

    fn drain(&mut self, decoder: &mut Decoder, output: &mut &'a mut [u8]) -> Result<(), ParallelError> {
        while !self.waiting.is_empty() {
            self.commit_next(decoder, output)?;
        }
        Ok(())
    }

    fn close(self) -> Result<(), ParallelError> {
        let mut result = Ok(());
        for mut lane in self.lanes {
            // If a call failed, later verification errors do not replace the first refusal.
            if lane.pending.is_some() {
                result = result.and(lane.take().map(|_| ()));
            }
        }
        for handle in self.handles {
            result = result.and(handle.join().map_err(|_| ParallelError::Worker));
        }
        result
    }
}

/// Read one complete member with bounded scoped threads. One cursor parses the member while
/// workers verify independent blocks and replay them into disjoint output spans. Checksums and
/// the expanded output extent commit in wire order. Tight work limits use the caller thread.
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
    thread::scope(|scope| {
        let mut pool = Pool::new(scope);
        let result = decode(input, output, limits, workers, &mut pool);
        let joined = pool.close();
        result.and_then(|receipt| joined.map(|()| receipt))
    })
}

fn decode<'a: 'scope, 'scope, 'env>(
    mut input: &[u8],
    mut output: &'a mut [u8],
    limits: Limits,
    workers: usize,
    pool: &mut Pool<'a, 'scope, 'env>,
) -> Result<ParallelResult, ParallelError> {
    let mut decoder = Decoder::new(limits)?;
    let mut lanes = 1;
    loop {
        // One parser step stops at a block boundary or a checkpoint. The largest charge
        // past a checkpoint comes from tree construction or a run fill and its queued symbols.
        // Decoded transform bytes for a step cannot exceed one advertised block.
        let parser = Work {
            steps: QUANTUM + 8192,
            decoded: u64::from(decoder.progress.block_bytes),
        };
        while !pool.waiting.is_empty() && !pool.reserved.with(parser).fits(&decoder) {
            pool.commit_next(&mut decoder, &mut output)?;
        }
        let footer = matches!(decoder.phase, Phase::StreamCrc);
        if footer {
            pool.drain(&mut decoder, &mut output)?;
        }
        let step = match decoder.step_mode::<true>(input, &mut [], true) {
            Ok(step) => step,
            Err(error) => {
                pool.drain(&mut decoder, &mut output)?;
                return Err(error.into());
            }
        };
        input = &input[step.read..];
        match step.need {
            Need::Yield => {}
            Need::Done => {
                debug_assert!(pool.waiting.is_empty());
                let workspace_bytes = if decoder.progress.verified_blocks == 0 {
                    decoder.workspace_bytes()
                } else {
                    lanes * decoder.block_workspace_bytes()
                };
                return Ok(ParallelResult {
                    progress: decoder.progress(),
                    lanes,
                    workspace_bytes,
                    #[cfg(test)]
                    scheduled: pool.scheduled,
                });
            }
            Need::Block { .. } => {
                let block = decoder.block.take().expect("entropy-decoded block");
                let crc = decoder.crc;
                lanes = workers.min(limits.memory_bytes / decoder.block_workspace_bytes());
                decoder.phase = Phase::Magic;
                let output_limit = (output.len() as u64).min(limits.output_bytes - decoder.progress.output_bytes);
                let grant = Work::block(&block, output_limit);
                if lanes > 1 && pool.reserved.with(grant).fits(&decoder) {
                    if pool.waiting.len() == lanes - 1 {
                        // Keep the freed worker on verification while the caller replays the earlier block.
                        let (index, job) = pool.verified(&mut decoder, &mut output)?;
                        pool.dispatch(index, block, crc, grant)?;
                        decoder.block = Some(job.replay()?);
                    } else {
                        let index = pool
                            .available(lanes - 1, &mut decoder)?
                            .expect("admitted verification lane");
                        pool.dispatch(index, block, crc, grant)?;
                    }
                } else {
                    pool.drain(&mut decoder, &mut output)?;
                    let mut block = block;
                    let mut counters = decoder.counters(u64::MAX, false);
                    // The parser's work is already charged to the member, so reset the base for this job.
                    counters.max_steps -= counters.steps;
                    counters.steps = 0;
                    prepare(&mut block, &mut counters)?;
                    let job = commit(&mut decoder, &mut output, block, crc, counters)?;
                    if let Some(index) = pool.available(lanes - 1, &mut decoder)? {
                        pool.lanes[index].send(job, Pending::Replay)?;
                    } else {
                        decoder.block = Some(job.replay()?);
                    }
                }
            }
            Need::Input | Need::Output => unreachable!("buffered parser stopped unexpectedly"),
        }
    }
}

/// Admit a verified block and allocate its output in wire order before any worker can write it.
fn commit<'a>(
    decoder: &mut Decoder,
    output: &mut &'a mut [u8],
    block: Bzip,
    crc: u32,
    counters: Counters,
) -> Result<Job<'a>, ParallelError> {
    decoder.charge(counters.steps)?;
    if counters.decoded > decoder.limits.decoded_bytes - decoder.progress.decoded_bytes {
        return Err(Error::Budget.into());
    }
    decoder.progress.decoded_bytes += counters.decoded;
    decoder.commit_checksum(crc, block.checksum())?;
    let bytes = block.expanded();
    let size = usize::try_from(bytes).map_err(|_| ParallelError::Destination)?;
    if size > output.len() {
        return Err(ParallelError::Destination);
    }
    if bytes > decoder.limits.output_bytes - decoder.progress.output_bytes
        || bytes > decoder.limits.decoded_bytes - decoder.progress.decoded_bytes
    {
        return Err(Error::Budget.into());
    }
    let visits = u64::from(block.replay_visits);
    decoder.charge(bytes + visits)?;
    decoder.progress.output_bytes += bytes;
    decoder.progress.decoded_bytes += bytes;
    let (target, rest) = core::mem::take(output).split_at_mut(size);
    *output = rest;
    Ok(Job::Replay { block, target, visits })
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
