//! Native workers prepare whole fixed blocks. The calling thread commits them in stream order.

use alloc::{boxed::Box, vec, vec::Vec};
use core::num::NonZeroUsize;
use std::{
    sync::mpsc::{Receiver, SyncSender, sync_channel},
    thread,
};

use super::{
    EncodeError, EncodeLimits, FIXED_SCRATCH_BYTES, FixedEncoder, Format, Status,
    encode::{
        BLOCK_BYTES, BLOCK_HEADER, footer, footer_bytes, header, initial_checksum, update_checksum,
        write_aligned_stored, zlib_dictionary_header,
    },
    encode_fixed,
    frame::adler32,
    matches::{CANDIDATE_BYTES, Carry, FIXED_MATCH_SLOTS, fits, fixed_block},
};

const MAX_WORKERS: usize = 4;
const BATCH_BLOCKS: usize = 8;

/// A refusal from the native parallel fixed encoder.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParallelEncodeError {
    /// The source or destination exceeds the fixed encoder's limits.
    Encode(EncodeError),
    /// A scoped worker could not start or stopped before publishing its output.
    Worker,
}

impl From<EncodeError> for ParallelEncodeError {
    fn from(error: EncodeError) -> Self {
        Self::Encode(error)
    }
}

/// Write one fixed DEFLATE, zlib or gzip stream using up to four native worker threads.
///
/// Workers prepare batches of eight blocks without sharing mutable memory. The caller stitches
/// their bit ranges in source order and falls back to stored blocks using the same policy as
/// [`encode_fixed`]. It computes the wrapper checksum and joins every worker before returning.
/// Inputs with fewer than two full batches, or a one-worker request, use the ordinary fixed encoder.
///
/// # Errors
/// Budget and capacity failures and worker failures can leave partial bytes in the destination.
/// Discard the destination after any error.
pub fn encode_fixed_parallel(
    format: Format,
    input: &[u8],
    output: &mut [u8],
    limits: EncodeLimits,
    workers: NonZeroUsize,
) -> Result<usize, ParallelEncodeError> {
    encode_parallel(format, input, output, limits, workers, None)
}

/// Write one zlib stream using up to four native workers and a preset dictionary.
///
/// The first logical block sees the last 32 KiB of the supplied dictionary. The calling thread
/// writes the full dictionary identifier and computes the trailer over plaintext alone.
/// # Errors
/// Discard the destination on a budget, capacity, or worker failure.
pub fn encode_zlib_dictionary_parallel(
    input: &[u8],
    output: &mut [u8],
    dictionary: &[u8],
    limits: EncodeLimits,
    workers: NonZeroUsize,
) -> Result<usize, ParallelEncodeError> {
    let suffix = &dictionary[dictionary.len().saturating_sub(32768)..];
    encode_zlib_prepared_parallel(input, output, adler32(dictionary, 1), suffix, limits, workers)
}

pub(super) fn encode_zlib_prepared_parallel(
    input: &[u8],
    output: &mut [u8],
    id: u32,
    suffix: &[u8],
    limits: EncodeLimits,
    workers: NonZeroUsize,
) -> Result<usize, ParallelEncodeError> {
    let preset = (!suffix.is_empty()).then_some((id, suffix));
    encode_parallel(Format::Zlib, input, output, limits, workers, preset)
}

fn encode_parallel(
    format: Format,
    input: &[u8],
    output: &mut [u8],
    limits: EncodeLimits,
    workers: NonZeroUsize,
    preset: Option<(u32, &[u8])>,
) -> Result<usize, ParallelEncodeError> {
    limits.allows_input(input.len())?;
    let capacity = output.len().min(limits.output_bytes);
    let dictionary_header = preset.map(|(id, _)| zlib_dictionary_header(id));
    let prefix = dictionary_header
        .as_ref()
        .map_or_else(|| header(format), |bytes| &bytes[..]);
    let overhead = prefix.len() + footer_bytes(format);
    if capacity < overhead + 2 {
        return Err(EncodeError::OutputLimit.into());
    }

    let blocks = input.len() / BLOCK_BYTES + 1;
    // A final short batch alone does not justify starting another thread.
    let full_batches = input.len() / (BATCH_BLOCKS * BLOCK_BYTES);
    let workers = workers.get().min(MAX_WORKERS).min(full_batches.max(1));
    let output = &mut output[..capacity];
    if workers == 1 {
        if let Some((id, suffix)) = preset {
            let mut scratch = vec![0; FIXED_SCRATCH_BYTES + suffix.len() + BLOCK_BYTES];
            let mut positions = vec![0; FIXED_MATCH_SLOTS];
            let mut encoder = FixedEncoder::new_zlib_prepared(&mut scratch, &mut positions, id, suffix, limits)?;
            let step = encoder.step(input, output, true)?;
            if step.status != Status::Done {
                return Err(EncodeError::OutputLimit.into());
            }
            return Ok(step.written);
        }
        return Ok(encode_fixed(
            format,
            input,
            output,
            &mut vec![0; FIXED_SCRATCH_BYTES],
            &mut vec![0; FIXED_MATCH_SLOTS],
            limits,
        )?);
    }

    // Only the first worker needs this immutable view. Seed positions index it followed by block zero.
    let combined = preset.map(|(_, suffix)| [suffix, payload(input, 0)].concat());
    let history = combined.as_deref().zip(preset.map(|(_, suffix)| suffix.len()));

    thread::scope(|scope| {
        let mut lanes = Vec::with_capacity(workers);
        let mut handles = Vec::with_capacity(workers);
        let result = (|| {
            for lane in 0..workers {
                let (ready, completed) = sync_channel(0);
                let (recycle, spare) = sync_channel(0);
                let history = if lane == 0 { history } else { None };
                handles.push(
                    thread::Builder::new()
                        .spawn_scoped(scope, move || {
                            prepare(input, lane, workers, blocks, ready, spare, history)
                        })
                        .map_err(|_| ParallelEncodeError::Worker)?,
                );
                lanes.push((completed, recycle));
            }
            deliver(format, prefix, input, output, blocks, &lanes)
        })();
        // Closing both queues releases workers waiting to return a result or reuse a buffer.
        // A worker already at work finishes at most one bounded batch before leaving.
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

/// The candidate starts on a local byte boundary. Its trailing bits carry no padding.
struct Block {
    bytes: [u8; CANDIDATE_BYTES],
    length: usize,
    tail: Carry,
}

type Batch = Box<[Block]>;
type Lane = (Receiver<Batch>, SyncSender<Batch>);

fn payload(input: &[u8], index: usize) -> &[u8] {
    let start = index * BLOCK_BYTES;
    &input[start..][..(input.len() - start).min(BLOCK_BYTES)]
}

fn prepare(
    input: &[u8],
    lane: usize,
    workers: usize,
    blocks: usize,
    ready: SyncSender<Batch>,
    spare: Receiver<Batch>,
    mut history: Option<(&[u8], usize)>,
) {
    let mut positions = [0; FIXED_MATCH_SLOTS];
    let mut batch: Batch = core::iter::repeat_with(|| Block {
        bytes: [0; CANDIDATE_BYTES],
        length: 0,
        tail: Carry::default(),
    })
    .take(BATCH_BLOCKS)
    .collect();

    let batches = blocks.div_ceil(BATCH_BLOCKS);
    for index in (lane..batches).step_by(workers) {
        let start = index * BATCH_BLOCKS;
        for (block, offset) in batch.iter_mut().zip(start..blocks) {
            let plain = payload(input, offset);
            let (source, prefix) = history.take().unwrap_or((plain, 0));
            (block.length, block.tail) = fixed_block(
                source,
                &mut block.bytes,
                &mut positions,
                Carry::default(),
                offset + 1 == blocks,
                offset * BLOCK_BYTES + plain.len(),
                prefix,
            );
        }
        if ready.send(batch).is_err() || batches - index <= workers {
            return;
        }
        let Ok(next) = spare.recv() else { return };
        batch = next;
    }
}

fn deliver(
    format: Format,
    header: &[u8],
    input: &[u8],
    output: &mut [u8],
    blocks: usize,
    lanes: &[Lane],
) -> Result<usize, ParallelEncodeError> {
    let mut offset = header.len();
    output[..offset].copy_from_slice(header);
    let body_end = output.len() - footer_bytes(format);
    let mut checksum = initial_checksum(format);
    let mut carry = Carry::default();
    let batches = blocks.div_ceil(BATCH_BLOCKS);

    for index in 0..batches {
        let (completed, recycle) = &lanes[index % lanes.len()];
        let batch = completed.recv().map_err(|_| ParallelEncodeError::Worker)?;
        let start = index * BATCH_BLOCKS;
        for (block, block_index) in batch.iter().zip(start..blocks) {
            let plain = payload(input, block_index);
            let final_block = block_index + 1 == blocks;
            let destination = &mut output[offset..body_end];
            let (length, pending) = block.append(plain, destination, carry, final_block)?;
            offset += length;
            carry = pending;
            checksum = update_checksum(format, checksum, plain);
        }
        if batches - index > lanes.len() {
            recycle.send(batch).map_err(|_| ParallelEncodeError::Worker)?;
        }
    }
    footer(format, checksum, input.len(), &mut output[offset..]);
    Ok(offset + footer_bytes(format))
}

impl Block {
    /// Apply the serial block policy with the actual incoming bits before touching output.
    fn append(
        &self,
        plain: &[u8],
        output: &mut [u8],
        carry: Carry,
        final_block: bool,
    ) -> Result<(usize, Carry), EncodeError> {
        let width = carry.width + self.tail.width;
        let whole = self.length + usize::from(width / 8);
        let pending = width % 8;
        if !fits(plain.len(), whole, pending, carry.width) {
            let length = plain.len() + BLOCK_HEADER + usize::from(carry.width > 5);
            let out = output.get_mut(..length).ok_or(EncodeError::OutputLimit)?;
            return Ok((write_aligned_stored(out, plain, carry, final_block), Carry::default()));
        }

        let length = whole + usize::from(final_block && pending != 0);
        let out = output.get_mut(..length).ok_or(EncodeError::OutputLimit)?;
        let mut bits = shift(&self.bytes[..self.length], out, carry) | (self.tail.bits << carry.width);
        if width >= 8 {
            out[self.length] = bits as u8;
            bits >>= 8;
        }
        if final_block && pending != 0 {
            out[whole] = bits as u8;
            return Ok((length, Carry::default()));
        }
        Ok((length, Carry { bits, width: pending }))
    }
}

/// Insert the previous block's bits before the current byte range. The loop
/// retains at most seven bits between little-endian words.
fn shift(input: &[u8], output: &mut [u8], carry: Carry) -> u16 {
    let output = &mut output[..input.len()];
    if carry.width == 0 {
        output.copy_from_slice(input);
        return 0;
    }

    let width = u32::from(carry.width);
    let mut bits = u64::from(carry.bits);
    let mut words = input.chunks_exact(8);
    let mut destination = output.chunks_exact_mut(8);
    for (from, to) in words.by_ref().zip(destination.by_ref()) {
        let value = u64::from_le_bytes(from.try_into().expect("full shift word"));
        to.copy_from_slice(&((value << width) | bits).to_le_bytes());
        bits = value >> (64 - width);
    }
    for (&from, to) in words.remainder().iter().zip(destination.into_remainder()) {
        let value = u64::from(from) << width | bits;
        *to = value as u8;
        bits = value >> 8;
    }
    bits as u16
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deflate::{Limits, decode, matches::candidate, stored_size};

    fn random(seed: &mut u32) -> u8 {
        *seed ^= *seed << 13;
        *seed ^= *seed >> 17;
        *seed ^= *seed << 5;
        *seed as u8
    }

    #[test]
    fn preset_zlib_parallel_preserves_first_block_history_and_output_budget() {
        let dictionary = (0..40003).map(|at| ((at * 73) ^ (at >> 6)) as u8).collect::<Vec<_>>();
        let size = 4 * BATCH_BLOCKS * BLOCK_BYTES;
        let plain = (0..size)
            .map(|at| dictionary[dictionary.len() - 900 + at % 900])
            .collect::<Vec<_>>();
        let mut expected = vec![0; size + 1000];
        let limits = EncodeLimits {
            input_bytes: size,
            output_bytes: expected.len(),
            blocks: 65,
        };
        let written =
            encode_zlib_dictionary_parallel(&plain, &mut expected, &dictionary, limits, NonZeroUsize::MIN).unwrap();
        let output = &mut vec![0; written];
        for count in 2..=4 {
            let workers = NonZeroUsize::new(count).unwrap();
            assert_eq!(
                encode_zlib_dictionary_parallel(&plain, output, &dictionary, limits, workers),
                Ok(written)
            );
            assert_eq!(output.as_slice(), &expected[..written]);
            let mut decoded = vec![0; size];
            let mut history = vec![0; 32768];
            let allowed = super::super::Limits {
                input_bytes: written,
                output_bytes: size,
                blocks: 65,
            };
            assert_eq!(
                super::super::decode_zlib_with_dictionary(output, &mut decoded, &mut history, &dictionary, allowed),
                Ok(size)
            );
            assert_eq!(decoded, plain);
            assert_eq!(
                encode_zlib_dictionary_parallel(&plain, &mut output[..written - 1], &dictionary, limits, workers),
                Err(ParallelEncodeError::Encode(EncodeError::OutputLimit)),
            );
        }
    }

    #[test]
    fn stitching_matches_the_sequential_policy_at_each_bit_offset() {
        let mut seed = 0x1357_9bdf;
        let plain: Vec<u8> = (0..BLOCK_BYTES).map(|_| random(&mut seed)).collect();
        let mut prepared = Block {
            bytes: [0; CANDIDATE_BYTES],
            length: 0,
            tail: Carry::default(),
        };
        let mut expected = [0; CANDIDATE_BYTES];
        let mut actual = [0; CANDIDATE_BYTES];
        let mut positions = [0; FIXED_MATCH_SLOTS];
        for input in [&plain[..], &plain[..137], &plain[..2], &[][..], &[0x89; 248]] {
            for final_block in [false, true] {
                (prepared.length, prepared.tail) = fixed_block(
                    input,
                    &mut prepared.bytes,
                    &mut positions,
                    Carry::default(),
                    final_block,
                    input.len(),
                    0,
                );
                for width in 0..8 {
                    let carry = Carry {
                        bits: 0xab & ((1 << width) - 1),
                        width,
                    };
                    let (length, pending) =
                        candidate(input, &mut expected, &mut positions, carry, final_block, input.len(), 0)
                            .unwrap_or_else(|| {
                                (
                                    write_aligned_stored(&mut expected, input, carry, final_block),
                                    Carry::default(),
                                )
                            });
                    let (written, result) = prepared
                        .append(input, &mut actual[..length], carry, final_block)
                        .unwrap();
                    assert_eq!(written, length);
                    assert_eq!(&actual[..length], &expected[..length]);
                    assert_eq!((result.bits, result.width), (pending.bits, pending.width));
                    assert_eq!(
                        prepared
                            .append(input, &mut actual[..length - 1], carry, final_block)
                            .err(),
                        Some(EncodeError::OutputLimit),
                    );
                }
            }
        }
    }

    #[test]
    fn multiple_native_batches_keep_exact_wires_and_propagate_limits() {
        let mut seed = 0x1357_9bdf;
        let input: Vec<u8> = (0..(BLOCK_BYTES * 37 + 97))
            .map(|i| match (i / BLOCK_BYTES) % 4 {
                0 => i as u8,
                1 => random(&mut seed),
                2 => (i % 251) as u8,
                _ => 0x84,
            })
            .collect();
        let mut scratch = vec![0; FIXED_SCRATCH_BYTES];
        let mut positions = vec![0; FIXED_MATCH_SLOTS];
        for format in [Format::Raw, Format::Zlib, Format::Gzip] {
            for length in [0, BLOCK_BYTES * 8, BLOCK_BYTES * 16, BLOCK_BYTES * 37, input.len()] {
                let input = &input[..length];
                let max = stored_size(format, input.len()).unwrap();
                let limits = EncodeLimits {
                    input_bytes: input.len(),
                    output_bytes: max,
                    blocks: length / BLOCK_BYTES + 1,
                };
                let mut expected = vec![0; max];
                let size = encode_fixed(format, input, &mut expected, &mut scratch, &mut positions, limits).unwrap();
                let mut actual = vec![0xa5; max];
                for workers in [1, 2, 4, 9] {
                    let workers = NonZeroUsize::new(workers).unwrap();
                    let result = encode_fixed_parallel(
                        format,
                        input,
                        &mut actual,
                        EncodeLimits {
                            output_bytes: size,
                            ..limits
                        },
                        workers,
                    );
                    assert_eq!(result, Ok(size));
                    assert_eq!(&actual[..size], &expected[..size]);
                    assert!(actual[size..].iter().all(|&byte| byte == 0xa5));
                }
                let mut roundtrip = vec![0; length];
                decode(
                    format,
                    &actual[..size],
                    &mut roundtrip,
                    &mut [0; 32 * 1024],
                    Limits {
                        input_bytes: size,
                        output_bytes: length,
                        blocks: limits.blocks,
                    },
                )
                .unwrap();
                assert_eq!(roundtrip, input);

                let workers = NonZeroUsize::new(4).unwrap();
                assert_eq!(
                    encode_fixed_parallel(format, input, &mut actual[..size - 1], limits, workers),
                    Err(ParallelEncodeError::Encode(EncodeError::OutputLimit)),
                );
                if length >= BLOCK_BYTES * 16 {
                    // Fail while other lanes are still preparing or returning their first batch.
                    let early_limit = header(format).len() + footer_bytes(format) + 2;
                    assert_eq!(
                        encode_fixed_parallel(format, input, &mut actual[..early_limit], limits, workers,),
                        Err(ParallelEncodeError::Encode(EncodeError::OutputLimit)),
                    );
                }
                assert_eq!(
                    encode_fixed_parallel(
                        format,
                        input,
                        &mut actual,
                        EncodeLimits {
                            blocks: limits.blocks - 1,
                            ..limits
                        },
                        workers
                    ),
                    Err(ParallelEncodeError::Encode(EncodeError::BlockLimit)),
                );
            }
        }
    }
}
