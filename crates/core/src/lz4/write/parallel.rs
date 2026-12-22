//! Native workers search blocks against known plaintext history. The caller commits the ordered frame.

use super::{
    EncodeDictionary, EncodeError, EncodeLimits, EncodeOptions, EncodeProgress, EncodeStrategy, FrameEncoder, Packet,
    footer, header, legacy_options,
};
use crate::lz4::{
    FrameStatus, MATCH_SLOTS, XxHash32,
    encode::{dictionary_suffix, encode_legacy_block},
    encode_block_with_dictionary,
};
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
    encode_frame_parallel_mode(
        input,
        output,
        options,
        limits,
        workers,
        Mode::Modern {
            dictionary,
            linked: false,
        },
    )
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
    encode_frame_parallel_mode(
        input,
        output,
        options,
        limits,
        workers,
        Mode::Modern {
            dictionary,
            linked: true,
        },
    )
}

/// Write one complete legacy frame into caller-owned output using scoped native workers.
/// Each lane encodes independent blocks, while the caller commits the packets in input order.
/// # Errors
/// Refuses exceeded limits, insufficient space, and worker failures. Treat output as scratch on failure.
pub fn encode_legacy_frame_parallel(
    input: &[u8],
    output: &mut [u8],
    limits: EncodeLimits,
    workers: usize,
) -> Result<EncodeProgress, ParallelEncodeError> {
    encode_frame_parallel_mode(input, output, legacy_options(), limits, workers, Mode::Legacy)
}

enum Mode<'a> {
    Modern {
        dictionary: EncodeDictionary<'a>,
        linked: bool,
    },
    Legacy,
}

fn encode_frame_parallel_mode(
    input: &[u8],
    output: &mut [u8],
    options: EncodeOptions,
    limits: EncodeLimits,
    workers: usize,
    mode: Mode<'_>,
) -> Result<EncodeProgress, ParallelEncodeError> {
    if !(1..=MAX_WORKERS).contains(&workers) {
        return Err(ParallelEncodeError::WorkerCount);
    }
    let (packet, history, linked, legacy) = match mode {
        Mode::Modern { dictionary, linked } => (
            header(options, limits.input_bytes, dictionary.id, linked)?,
            dictionary_suffix(dictionary.bytes),
            linked,
            false,
        ),
        Mode::Legacy => (Packet::legacy_header(), &[][..], false, true),
    };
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
    let minimum_packet = 5 + usize::from(legacy) + 4 * usize::from(options.block_checksum);
    let overhead = packet.len()
        + if legacy {
            0
        } else {
            4 + 4 * usize::from(options.content_checksum)
        };
    if capacity < overhead || blocks > (capacity - overhead) / minimum_packet {
        return Err(EncodeError::OutputLimit.into());
    }
    let output = &mut output[..capacity];
    // A final short block does not justify adding a worker. Jobs remain evenly distributed.
    let workers = workers.min((input.len() / options.block_bytes).max(1));
    if options.strategy == EncodeStrategy::Stored || workers == 1 {
        let mut encoder = match mode {
            Mode::Modern {
                dictionary,
                linked: true,
            } => FrameEncoder::owned_linked(options, limits, dictionary)?,
            Mode::Modern {
                dictionary,
                linked: false,
            } => FrameEncoder::owned_with_dictionary(options, limits, dictionary)?,
            Mode::Legacy => FrameEncoder::owned_legacy(limits)?,
        };
        if encoder.step(input, output, true)?.status != FrameStatus::Done {
            return Err(EncodeError::OutputLimit.into());
        }
        return Ok(encoder.progress());
    }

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
                        .spawn_scoped(scope, move || prepare(blocks, scratch, ready, spare, legacy))
                        .map_err(|_| ParallelEncodeError::Worker)?,
                );
                lanes.push((completed, recycle));
            }
            deliver(input, output, options, packet, &lanes, legacy)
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
    legacy: bool,
) {
    let (positions, _) = positions.split_first_chunk_mut().expect("admitted positions");
    for (plain, history) in blocks {
        let written = if legacy {
            encode_legacy_block(plain, &mut candidate, positions)
        } else {
            encode_block_with_dictionary(plain, &mut candidate, positions, history)
        };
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
    legacy: bool,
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
        let packet = if let Some(length) = written {
            compressed_blocks += 1;
            Packet::block(&candidate[..length], true, options.block_checksum)
        } else if legacy {
            compressed_blocks += 1;
            Packet::legacy_literal(plain.len())
        } else {
            stored_blocks += 1;
            Packet::block(plain, false, options.block_checksum)
        };
        output = write(output, packet, plain, &candidate)?;
        recycle.send(candidate).map_err(|_| ParallelEncodeError::Worker)?;
    }
    if !legacy {
        output = write(output, footer(options.content_checksum, &hash), &[], &[])?;
    }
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
