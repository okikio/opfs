//! Prepare borrowed plaintext blocks on native threads and commit one BZh1 member in input order.

use super::{
    Bits, Block, Blocks, Counters, EMPTY_BYTES, EncodeError, EncodeLimits, EncodeProgress, INPUT_BLOCK_BYTES,
    PACKET_BYTES, footer, frame, transform_capacity,
};
use core::mem::size_of;
use std::{thread, vec::Vec};

mod streaming;
pub use streaming::ParallelWriter;

const MAX_LANES: usize = 4;
const STACK_BYTES: usize = 256 * 1024;

/// Failure to prepare or commit a complete member. Every started thread has joined before error returns.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParallelEncodeError {
    /// One of the member's limits was refused.
    Encode(EncodeError),
    /// The requested width is outside one through four.
    WorkerCount,
    /// An admitted native thread failed to start or panicked.
    Worker,
}

impl From<EncodeError> for ParallelEncodeError {
    fn from(error: EncodeError) -> Self {
        Self::Encode(error)
    }
}

/// A complete member and the workspace and concurrency used to produce it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParallelEncodeResult {
    /// Cumulative consumed bytes, encoded bytes, blocks, and work.
    pub progress: EncodeProgress,
    /// Logical allocated work arrays, packet, and requested worker stack bytes.
    pub workspace_bytes: usize,
    /// Greatest number of blocks prepared concurrently. Empty members use zero lanes.
    pub lanes: usize,
}

/// Encode one bounded BZh1 member into caller-owned storage.
///
/// Each lane prepares at most one block per batch. The caller owns bit continuity, CRC order and
/// destination publication. Tight grants use the caller thread and the exact remaining work.
/// # Errors
/// Refuses invalid worker counts, spans or limits, and worker failures. The destination is scratch on
/// failure. On success only the reported prefix was written.
pub fn encode_parallel(
    input: &[u8],
    output: &mut [u8],
    limits: EncodeLimits,
    workers: usize,
) -> Result<ParallelEncodeResult, ParallelEncodeError> {
    if !(1..=MAX_LANES).contains(&workers) {
        return Err(ParallelEncodeError::WorkerCount);
    }
    let count = input.len().div_ceil(INPUT_BLOCK_BYTES);
    if count > limits.blocks as usize || input.len() as u64 > limits.input_bytes.min(limits.decoded_bytes) {
        return Err(EncodeError::Budget.into());
    }

    let capacity = transform_capacity(input.len().min(INPUT_BLOCK_BYTES));
    let packet = if count == 0 { EMPTY_BYTES } else { PACKET_BYTES };
    let base = packet + size_of::<Bits>();
    let block_bytes = size_of::<Blocks>() + Blocks::heap_bytes(capacity);
    let workspace = |lanes: usize| base + lanes * block_bytes + if lanes > 1 { lanes * STACK_BYTES } else { 0 };
    let grant = preparation_grant(capacity);
    let framed_grant = framing_grant(grant, capacity);
    let remaining_memory = (1..=workers.min(count))
        .rev()
        .find(|&lanes| workspace(lanes) <= limits.memory_bytes)
        .unwrap_or(0);
    if workspace(0) > limits.memory_bytes || (count != 0 && remaining_memory == 0) {
        return Err(EncodeError::Budget.into());
    }
    let lanes = remaining_memory.min(batch_width(limits.steps.saturating_sub(32), framed_grant));
    let workspace_bytes = workspace(lanes);
    let mut slots = Vec::new();
    slots.try_reserve_exact(lanes).map_err(|_| EncodeError::Allocation)?;
    for _ in 0..lanes {
        slots.push(Blocks::new(capacity)?);
    }

    let mut bits = Bits::new(packet)?;
    let mut work = Counters {
        max_steps: limits.steps,
        ..Counters::default()
    };
    bits.write(32, 0x425a_6831, &mut work)?;
    let mut combined = 0u32;
    let mut output_at = 0;
    let mut peak = 0;
    let capacity = output
        .len()
        .min(usize::try_from(limits.output_bytes).unwrap_or(usize::MAX));
    let destination = &mut output[..capacity];
    let mut plain = input;
    while !plain.is_empty() {
        let remaining = work.max_steps - work.steps;
        let width = batch_width(remaining, framed_grant).min(lanes);
        let length = plain.len().min(width * INPUT_BLOCK_BYTES);
        let (batch, suffix) = plain.split_at(length);
        let count = batch.len().div_ceil(INPUT_BLOCK_BYTES);
        peak = peak.max(count);
        visit_prepared(batch, &mut slots[..count], grant, &mut work, |block, work| {
            emit(&mut bits, &block, work, &mut combined, destination, &mut output_at)
        })?;
        plain = suffix;
    }
    footer(&mut bits, combined, &mut work)?;
    drain(&mut bits, destination, &mut output_at)?;
    Ok(ParallelEncodeResult {
        progress: EncodeProgress {
            input_bytes: input.len() as u64,
            output_bytes: output_at as u64,
            blocks: count as u32,
            steps: work.steps,
        },
        workspace_bytes,
        lanes: peak,
    })
}

fn preparation_grant(capacity: usize) -> u64 {
    // First-stage RLE costs two steps per plaintext byte. The initial counting sort costs
    // 3 * capacity + 256, refinements cost at most 4 * capacity each, and each MTF rank costs at most 256.
    let passes = capacity.max(1).next_power_of_two().ilog2() as usize;
    (256 + capacity * (2 + 3 + 4 * passes + 256)) as u64
}

fn framing_grant(preparation: u64, capacity: usize) -> u64 {
    // The block framing includes at most nine bits per symbol, one selector bit per
    // 50 symbols, and fixed metadata. Hold this allowance before dispatching any batch.
    preparation + 2048 + 10 * capacity as u64
}

fn batch_width(remaining: u64, framed_grant: u64) -> usize {
    (remaining / framed_grant).clamp(1, MAX_LANES as u64) as usize
}

type Batch<'a> = [Option<(Block<'a>, u64)>; MAX_LANES];

fn prepare_batch<'a>(input: &[u8], slots: &'a mut [Blocks], grant: u64) -> Result<Batch<'a>, ParallelEncodeError> {
    thread::scope(|scope| {
        let mut handles = [const { None }; MAX_LANES];
        let mut failure = None;
        for ((handle, slot), span) in handles.iter_mut().zip(slots).zip(input.chunks(INPUT_BLOCK_BYTES)) {
            let task = thread::Builder::new()
                .stack_size(STACK_BYTES)
                .spawn_scoped(scope, move || {
                    let mut work = Counters {
                        max_steps: grant,
                        ..Counters::default()
                    };
                    let block = slot.prepare(span, &mut work)?;
                    Ok::<_, EncodeError>((block, work.steps))
                });
            match task {
                Ok(task) => *handle = Some(task),
                Err(_) => {
                    failure = Some(ParallelEncodeError::Worker);
                    break;
                }
            }
        }
        let mut prepared = [const { None }; MAX_LANES];
        for (slot, handle) in prepared.iter_mut().zip(handles.into_iter().flatten()) {
            match handle.join() {
                Ok(Ok(value)) => *slot = Some(value),
                Ok(Err(error)) => {
                    failure.get_or_insert(error.into());
                }
                Err(_) => {
                    failure.get_or_insert(ParallelEncodeError::Worker);
                }
            }
        }
        failure.map_or(Ok(prepared), Err)
    })
}

/// Visit the prepared blocks in wire order, charging work before handing each to the framer.
fn visit_prepared(
    input: &[u8],
    slots: &mut [Blocks],
    grant: u64,
    work: &mut Counters,
    mut visit: impl FnMut(Block<'_>, &mut Counters) -> Result<(), EncodeError>,
) -> Result<(), ParallelEncodeError> {
    if slots.len() == 1 {
        let block = slots[0].prepare(input, work)?;
        visit(block, work)?;
    } else {
        for (block, steps) in prepare_batch(input, slots, grant)?.into_iter().flatten() {
            work.step(steps).map_err(|_| EncodeError::Budget)?;
            visit(block, work)?;
        }
    }
    Ok(())
}

fn emit(
    bits: &mut Bits,
    block: &Block<'_>,
    work: &mut Counters,
    combined: &mut u32,
    output: &mut [u8],
    offset: &mut usize,
) -> Result<(), EncodeError> {
    frame(bits, block, work)?;
    *combined = combined.rotate_left(1) ^ block.checksum;
    drain(bits, output, offset)
}

fn drain(bits: &mut Bits, output: &mut [u8], offset: &mut usize) -> Result<(), EncodeError> {
    let end = *offset + bits.available();
    let span = output.get_mut(*offset..end).ok_or(EncodeError::Budget)?;
    bits.drain(span);
    *offset = end;
    Ok(())
}
