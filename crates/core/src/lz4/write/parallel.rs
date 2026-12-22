//! Native workers search blocks against known plaintext history. The caller commits the ordered frame.

use super::{
    EncodeDictionary, EncodeError, EncodeLimits, EncodeOptions, EncodeProgress, EncodeStrategy, FrameEncoder, Packet,
    footer, header,
};
use crate::lz4::{FrameStatus, MATCH_SLOTS, XxHash32, encode::dictionary_suffix, encode_block_with_dictionary};
use std::{
    sync::mpsc::{Receiver, SyncSender, sync_channel},
    thread,
    vec::Vec,
};

pub(super) const MAX_WORKERS: usize = 4;

/// A frame refusal or failure of its native workers.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParallelEncodeError {
    /// A descriptor, scratch or cumulative work refusal.
    Frame(EncodeError),
    /// Workers must be in the range one to four.
    WorkerCount,
    /// A worker failed to start or to finish. Every started worker was joined.
    Worker,
}

impl From<EncodeError> for ParallelEncodeError {
    fn from(error: EncodeError) -> Self {
        Self::Frame(error)
    }
}

/// Encode one modern LZ4 frame into caller-owned output, using up to four native workers.
///
/// Each worker prepares one candidate at a time and cannot move on until the caller releases it.
/// The caller writes packets, computes checksums and charges the exact output in frame order.
/// Empty input, stored mode, and work with only one full block use the sequential writer.
/// # Errors
/// Rejects invalid options, spans that exceed their limits, and worker failures. The entire
/// destination is scratch on failure. On success only `progress.output_bytes` bytes were changed.
pub fn encode_frame_parallel(
    input: &[u8],
    output: &mut [u8],
    options: EncodeOptions,
    limits: EncodeLimits,
    workers: usize,
) -> Result<EncodeProgress, ParallelEncodeError> {
    encode_frame_parallel_with_dictionary(
        input,
        output,
        options,
        limits,
        workers,
        EncodeDictionary { id: None, bytes: &[] },
    )
}

/// Encode independent blocks concurrently using the same borrowed history in each lane.
/// # Errors
/// Refuses the same limits and worker failures as [encode_frame_parallel].
pub fn encode_frame_parallel_with_dictionary(
    input: &[u8],
    output: &mut [u8],
    options: EncodeOptions,
    limits: EncodeLimits,
    workers: usize,
    dictionary: EncodeDictionary<'_>,
) -> Result<EncodeProgress, ParallelEncodeError> {
    encode_frame_parallel_mode(input, output, options, limits, workers, dictionary, false)
}

/// Encode a complete linked frame in scoped threads. Each lane borrows the previous plaintext
/// window directly from the input. A preset is consulted only for the first block.
/// # Errors
/// Refuses the same limits and worker failures as [encode_frame_parallel].
pub fn encode_frame_parallel_linked(
    input: &[u8],
    output: &mut [u8],
    options: EncodeOptions,
    limits: EncodeLimits,
    workers: usize,
    dictionary: EncodeDictionary<'_>,
) -> Result<EncodeProgress, ParallelEncodeError> {
    encode_frame_parallel_mode(input, output, options, limits, workers, dictionary, true)
}

fn encode_frame_parallel_mode(
    input: &[u8],
    output: &mut [u8],
    options: EncodeOptions,
    limits: EncodeLimits,
    workers: usize,
    dictionary: EncodeDictionary<'_>,
    linked: bool,
) -> Result<EncodeProgress, ParallelEncodeError> {
    if !(1..=MAX_WORKERS).contains(&workers) {
        return Err(ParallelEncodeError::WorkerCount);
    }
    let packet = header(options, limits.input_bytes, dictionary.id, linked)?;
    if input.len() > limits.input_bytes {
        return Err(EncodeError::InputLimit.into());
    }
    if options.content_size.is_some_and(|size| size != input.len()) {
        return Err(EncodeError::ContentSize.into());
    }
    let blocks = input.len().div_ceil(options.block_bytes);
    if blocks > limits.blocks {
        return Err(EncodeError::BlockLimit.into());
    }

    let capacity = output.len().min(limits.output_bytes);
    let minimum_packet = 5 + 4 * usize::from(options.block_checksum);
    let overhead = packet.len() + 4 + 4 * usize::from(options.content_checksum);
    if capacity < overhead || blocks > (capacity - overhead) / minimum_packet {
        return Err(EncodeError::OutputLimit.into());
    }
    let output = &mut output[..capacity];
    // A final short block does not justify adding a worker. Jobs remain evenly distributed.
    let workers = workers.min((input.len() / options.block_bytes).max(1));
    if options.strategy == EncodeStrategy::Stored || workers == 1 {
        let mut encoder = if linked {
            FrameEncoder::owned_linked(options, limits, dictionary)?
        } else {
            FrameEncoder::owned_with_dictionary(options, limits, dictionary)?
        };
        if encoder.step(input, output, true)?.status != FrameStatus::Done {
            return Err(EncodeError::OutputLimit.into());
        }
        return Ok(encoder.progress());
    }

    let history = dictionary_suffix(dictionary.bytes);
    thread::scope(|scope| {
        let mut lanes = Vec::with_capacity(workers);
        let mut handles = Vec::with_capacity(workers);
        let result = (|| {
            for index in 0..workers {
                let scratch = Scratch::new(options.block_bytes)?;
                let (ready, completed) = sync_channel(0);
                let (recycle, spare) = sync_channel(0);
                let blocks = input
                    .chunks(options.block_bytes)
                    .enumerate()
                    .skip(index)
                    .step_by(workers)
                    .map(|(block, plain)| {
                        let previous = if linked && block > 0 {
                            let start = block * options.block_bytes;
                            &input[start - 65536..start]
                        } else {
                            history
                        };
                        (plain, previous)
                    });
                handles.push(
                    thread::Builder::new()
                        .spawn_scoped(scope, move || prepare(blocks, scratch, ready, spare))
                        .map_err(|_| ParallelEncodeError::Worker)?,
                );
                lanes.push((completed, recycle));
            }
            deliver(input, output, options, packet, &lanes)
        })();
        // Close the queues first. A failing consumer cannot leave a worker blocked on send or recycle.
        drop(lanes);
        let mut joined = result;
        for handle in handles {
            if handle.join().is_err() && joined.is_ok() {
                joined = Err(ParallelEncodeError::Worker);
            }
        }
        joined
    })
}

/// Scratch is allocated before spawning. A candidate is loaned to the caller while the worker
/// waits to reuse it, so neither a growing queue nor a second candidate allocation is needed.
#[derive(Debug)]
pub(super) struct Scratch {
    pub(super) candidate: Vec<u8>,
    positions: Vec<u32>,
}

impl Scratch {
    pub(super) fn new(block_bytes: usize) -> Result<Self, EncodeError> {
        let mut candidate = Vec::new();
        candidate
            .try_reserve_exact(block_bytes - 1)
            .map_err(|_| EncodeError::Scratch)?;
        candidate.resize(block_bytes - 1, 0);
        let mut positions = Vec::new();
        positions
            .try_reserve_exact(MATCH_SLOTS)
            .map_err(|_| EncodeError::Scratch)?;
        positions.resize(MATCH_SLOTS, 0);
        Ok(Self { candidate, positions })
    }
    pub(super) fn encode(&mut self, plain: &[u8], history: &[u8]) -> Option<usize> {
        let (positions, _) = self.positions.split_first_chunk_mut().expect("admitted positions");
        encode_block_with_dictionary(plain, &mut self.candidate, positions, history)
    }
}

type Candidate = (Vec<u8>, Option<usize>);
type Lane = (Receiver<Candidate>, SyncSender<Vec<u8>>);

fn prepare<'a>(
    blocks: impl Iterator<Item = (&'a [u8], &'a [u8])>,
    Scratch {
        mut candidate,
        mut positions,
    }: Scratch,
    ready: SyncSender<Candidate>,
    spare: Receiver<Vec<u8>>,
) {
    let (positions, _) = positions.split_first_chunk_mut().expect("admitted positions");
    for (plain, history) in blocks {
        let written = encode_block_with_dictionary(plain, &mut candidate, positions, history);
        if ready.send((candidate, written)).is_err() {
            return;
        }
        let Ok(returned) = spare.recv() else { return };
        candidate = returned;
    }
}

fn deliver(
    input: &[u8],
    mut output: &mut [u8],
    options: EncodeOptions,
    header: Packet,
    lanes: &[Lane],
) -> Result<EncodeProgress, ParallelEncodeError> {
    let capacity = output.len();
    output = write(output, header, &[], &[])?;
    let mut hash = XxHash32::new();
    let mut compressed_blocks = 0;
    let mut stored_blocks = 0;
    for (index, plain) in input.chunks(options.block_bytes).enumerate() {
        let (ready, recycle) = &lanes[index % lanes.len()];
        let (candidate, written) = ready.recv().map_err(|_| ParallelEncodeError::Worker)?;
        if options.content_checksum {
            hash.update(plain);
        }
        let bytes = if let Some(length) = written {
            compressed_blocks += 1;
            &candidate[..length]
        } else {
            stored_blocks += 1;
            plain
        };
        let packet = Packet::block(bytes, written.is_some(), options.block_checksum);
        output = write(output, packet, plain, &candidate)?;
        recycle.send(candidate).map_err(|_| ParallelEncodeError::Worker)?;
    }
    output = write(output, footer(options.content_checksum, &hash), &[], &[])?;
    Ok(EncodeProgress {
        input_bytes: input.len(),
        output_bytes: capacity - output.len(),
        compressed_blocks,
        stored_blocks,
    })
}

/// Admit a complete packet before changing the destination.
fn write<'a>(
    output: &'a mut [u8],
    mut packet: Packet,
    plain: &[u8],
    candidate: &[u8],
) -> Result<&'a mut [u8], EncodeError> {
    if packet.len() > output.len() {
        return Err(EncodeError::OutputLimit);
    }
    let written = packet.drain(plain, candidate, output);
    Ok(&mut output[written..])
}
