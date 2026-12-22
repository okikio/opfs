//! Scoped native decoding of complete modern LZ4 frames.

use super::frame::{
    MAGIC, admit_decoded, admit_legacy_block, block_length, check_size, descriptor, descriptor_length,
    legacy_block_length, legacy_header, preset_bytes,
};
use super::{
    FrameDecoder, FrameError, FrameHeader, FrameLimits, FrameProgress, FrameStatus, LEGACY_MAGIC, Lz4Error, XxHash32,
    sequences, xxh32,
};
use std::thread;

const MAX_WORKERS: usize = 4;
const BATCH_BLOCKS: usize = 16;

/// A format refusal or failure to finish a native batch.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParallelFrameError {
    /// An ordinary frame refusal. The caller's destination is scratch after failure.
    Frame(FrameError),
    /// The requested thread count is outside one to four.
    WorkerCount,
    /// A native thread could not start or panicked. All started threads were joined.
    Worker,
}

impl From<FrameError> for ParallelFrameError {
    fn from(error: FrameError) -> Self {
        Self::Frame(error)
    }
}

/// Decode a complete modern LZ4 frame into caller-owned output on up to four native threads.
///
/// Linked frames and requests for one worker use [`FrameDecoder`]. Independent frames admit up
/// to sixteen blocks at a time. Each worker writes a disjoint output range and the caller hashes
/// completed ranges in order. A successful receipt verifies the footer and physical EOF. Only its
/// `decoded_bytes` prefix belongs to the frame. The rest of the destination is left untouched.
///
/// # Errors
/// Returns an error for an invalid frame, insufficient output, exceeded limits or a failed worker.
/// Some earlier batches may have written bytes. Treat the entire destination as scratch on failure.
pub fn decode_frame_parallel(
    input: &[u8],
    output: &mut [u8],
    limits: FrameLimits,
    workers: usize,
) -> Result<FrameProgress, ParallelFrameError> {
    decode_frame_parallel_with_dictionary(input, output, limits, workers, |_| None)
}

/// Decode a complete frame with one external preset shared by all independent block lanes.
///
/// The resolver receives the optional ID after descriptor validation. Independent lanes borrow
/// the final 64 KiB of the same preset, while a linked frame extends it in sequential order.
///
/// # Errors
/// Refuses a missing tagged dictionary or any failure reported by [decode_frame_parallel].
pub fn decode_frame_parallel_with_dictionary<'d>(
    input: &[u8],
    output: &mut [u8],
    limits: FrameLimits,
    workers: usize,
    mut resolve: impl FnMut(Option<u32>) -> Option<&'d [u8]>,
) -> Result<FrameProgress, ParallelFrameError> {
    if !(1..=MAX_WORKERS).contains(&workers) {
        return Err(ParallelFrameError::WorkerCount);
    }
    if workers == 1 {
        return sequential(input, output, limits, resolve);
    }
    let (header, position) = read_header(input, limits)?;
    let history = preset_bytes(header, resolve(header.dictionary_id))?;
    if !header.independent {
        return sequential(input, output, limits, |_| Some(history));
    }
    let scan = Scan {
        input,
        position,
        header,
        history_length: history.len(),
        limits,
        decoded: 0,
        blocks: 0,
        legacy: false,
    };
    decode_scanned(scan, output, workers, history)
}

/// Decode one complete legacy frame into disjoint caller-owned spans on up to four native workers.
/// Scans and admits each batch before the workers can write it. EOF or a final Linux zero word ends the frame.
/// # Errors
/// Refuses invalid legacy framing, exceeded limits, and worker failures. Treat the destination as scratch on failure.
pub fn decode_legacy_frame_parallel(
    input: &[u8],
    output: &mut [u8],
    limits: FrameLimits,
    workers: usize,
) -> Result<FrameProgress, ParallelFrameError> {
    if !(1..=MAX_WORKERS).contains(&workers) {
        return Err(ParallelFrameError::WorkerCount);
    }
    if input.len() > limits.input_bytes {
        return Err(FrameError::Budget.into());
    }
    if input.get(..4).ok_or(FrameError::Truncated)? != LEGACY_MAGIC {
        return Err(FrameError::Magic.into());
    }
    let scan = Scan {
        input,
        position: 4,
        header: legacy_header(),
        history_length: 0,
        limits,
        decoded: 0,
        blocks: 0,
        legacy: true,
    };
    decode_scanned(scan, output, workers, &[])
}

fn decode_scanned(
    mut scan: Scan<'_>,
    output: &mut [u8],
    workers: usize,
    history: &[u8],
) -> Result<FrameProgress, ParallelFrameError> {
    let header = scan.header;
    let mut content = XxHash32::new();
    let output_length = output.len();
    let mut tail = output;
    loop {
        let mut batch = [Block::default(); BATCH_BLOCKS];
        let start = scan.decoded;
        let mut done = false;
        let mut count = 0;
        for entry in &mut batch {
            let Some(block) = scan.next(output_length)? else {
                done = true;
                break;
            };
            *entry = block;
            count += 1;
        }
        let (decoded, remaining) = tail.split_at_mut(scan.decoded - start);
        tail = remaining;
        decode_batch(&batch[..count], decoded, workers, history)?;
        if header.content_checksum {
            content.update(decoded);
        }
        if done {
            scan.finish(&content)?;
            return Ok(FrameProgress {
                header: Some(header),
                input_bytes: scan.position,
                decoded_bytes: scan.decoded,
                blocks: scan.blocks,
                verified_blocks: if header.block_checksum { scan.blocks } else { 0 },
            });
        }
    }
}

fn sequential<'d>(
    input: &[u8],
    output: &mut [u8],
    limits: FrameLimits,
    resolve: impl FnMut(Option<u32>) -> Option<&'d [u8]>,
) -> Result<FrameProgress, ParallelFrameError> {
    let mut frame = FrameDecoder::owned(limits);
    if frame.step_with_dictionary(input, output, true, resolve)?.status != FrameStatus::Done {
        return Err(FrameError::Scratch.into());
    }
    Ok(frame.progress())
}

fn read_header(input: &[u8], limits: FrameLimits) -> Result<(FrameHeader, usize), FrameError> {
    if input.len() > limits.input_bytes {
        return Err(FrameError::Budget);
    }
    if input.get(..4).ok_or(FrameError::Truncated)? != MAGIC {
        return Err(FrameError::Magic);
    }
    let fixed = input.get(4..6).ok_or(FrameError::Truncated)?;
    let length = descriptor_length(fixed[0], fixed[1], limits.block_bytes)?;
    let header = descriptor(input.get(..length).ok_or(FrameError::Truncated)?, limits.decoded_bytes)?;
    Ok((header, length))
}

/// A borrowed immutable payload and its exact admitted destination length.
#[derive(Clone, Copy, Default)]
struct Block<'a> {
    input: &'a [u8],
    size: usize,
    stored: bool,
}

/// The scanner alone advances the wire cursor and counts each admitted batch.
struct Scan<'a> {
    input: &'a [u8],
    position: usize,
    header: FrameHeader,
    history_length: usize,
    limits: FrameLimits,
    decoded: usize,
    blocks: usize,
    legacy: bool,
}

impl<'a> Scan<'a> {
    fn read(&mut self, length: usize) -> Result<&'a [u8], FrameError> {
        let bytes = self
            .input
            .get(self.position..)
            .and_then(|rest| rest.get(..length))
            .ok_or(FrameError::Truncated)?;
        self.position += length;
        Ok(bytes)
    }

    fn word(&mut self) -> Result<u32, FrameError> {
        Ok(u32::from_le_bytes(self.read(4)?.try_into().expect("complete LZ4 word")))
    }

    fn next(&mut self, output_length: usize) -> Result<Option<Block<'a>>, FrameError> {
        if self.legacy && self.position == self.input.len() {
            return Ok(None);
        }
        let encoded = self.word()?;
        if encoded == 0 {
            return Ok(None);
        }
        let remaining = self.limits.input_bytes - self.position;
        let length = if self.legacy {
            legacy_block_length(encoded, self.decoded, self.blocks, self.limits, remaining)?
        } else {
            block_length(encoded, self.header, self.blocks, self.limits.blocks, remaining)?
        };
        let input = self.read(length)?;
        if self.header.block_checksum && self.word()? != xxh32(input) {
            return Err(FrameError::BlockChecksum);
        }
        let stored = !self.legacy && encoded >> 31 != 0;
        let size = if stored {
            length
        } else {
            sequences(input, self.history_length, self.header.block_bytes, None).map_err(FrameError::Block)?
        };
        if self.legacy {
            admit_legacy_block(size, self.limits.block_bytes)?;
        }
        admit_decoded(self.header, self.decoded, self.limits.decoded_bytes, size)?;
        if size > output_length - self.decoded {
            return Err(FrameError::Scratch);
        }
        self.decoded += size;
        self.blocks += 1;
        Ok(Some(Block { input, size, stored }))
    }

    fn finish(&mut self, content: &XxHash32) -> Result<(), FrameError> {
        if self.header.content_checksum && self.word()? != content.digest() {
            return Err(FrameError::ContentChecksum);
        }
        check_size(self.header, self.decoded)?;
        if self.position != self.input.len() {
            return Err(FrameError::Trailing);
        }
        Ok(())
    }
}

fn decode_batch(
    blocks: &[Block<'_>],
    output: &mut [u8],
    workers: usize,
    history: &[u8],
) -> Result<(), ParallelFrameError> {
    if blocks.len() <= 1 || blocks.iter().all(|block| block.stored) {
        return decode_lane(blocks, output, history).map_err(Into::into);
    }
    let per_lane = blocks.len().div_ceil(workers);
    thread::scope(|scope| {
        let mut threads = [const { None }; MAX_WORKERS - 1];
        let mut tail = output;
        let groups = blocks.chunks(per_lane);
        let last = groups.len() - 1;
        let mut result = Ok(());
        for (index, group) in groups.enumerate() {
            let length = group.iter().map(|block| block.size).sum();
            let (target, remaining) = tail.split_at_mut(length);
            tail = remaining;
            if index == last {
                result = decode_lane(group, target, history).map_err(Into::into);
                break;
            }
            match thread::Builder::new().spawn_scoped(scope, move || decode_lane(group, target, history)) {
                Ok(child) => threads[index] = Some(child),
                Err(_) => {
                    result = Err(ParallelFrameError::Worker);
                    break;
                }
            }
        }
        for child in threads.into_iter().flatten() {
            let joined = child
                .join()
                .map_err(|_| ParallelFrameError::Worker)
                .and_then(|result| result.map_err(Into::into));
            result = result.and(joined);
        }
        result
    })
}

fn decode_lane(blocks: &[Block<'_>], mut output: &mut [u8], history: &[u8]) -> Result<(), FrameError> {
    for block in blocks {
        let (target, tail) = output.split_at_mut(block.size);
        if block.stored {
            target.copy_from_slice(block.input);
        } else if sequences(block.input, history.len(), target.len(), Some((target, history)))
            .map_err(FrameError::Block)?
            != block.size
        {
            return Err(FrameError::Block(Lz4Error::Output));
        }
        output = tail;
    }
    Ok(())
}
