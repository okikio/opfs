//! Buffered and streaming codec contracts shared by the C ABI, Node-API and Wasm.

use alloc::vec::Vec;

use super::encode::{BLOCK_BYTES, Writer};
use super::matches::{CANDIDATE_BYTES, Carry, fixed_block};
use super::{
    EncodeError, EncodeLimits, Error, FIXED_MATCH_SLOTS, FIXED_SCRATCH_BYTES, Format, FrameDecoder, Limits,
    STORED_SCRATCH_BYTES, Status, Step, decode, decode_gzip_members, encode_fixed, encode_stored, stored_size,
};

/// Maximum admitted compressed bytes per binding call.
pub const MAX_INPUT: usize = 32 * 1024 * 1024;
/// Maximum admitted decoded bytes per binding call.
pub const MAX_OUTPUT: usize = 16 * 1024 * 1024;
/// The shared status for a bad byte range or a format selector outside this ABI.
pub const RANGE: i32 = -2;
/// Input, output, block or allocation admission failed.
pub const BUDGET: i32 = -10;
/// The bitstream, framing or exact output size was invalid.
pub const INVALID: i32 = -11;
/// A header or payload checksum disagreed with the data.
pub const CHECKSUM: i32 = -12;
/// A framed preset dictionary was requested.
pub const DICTIONARY: i32 = -13;
/// A native worker could not finish the encoding job.
pub const WORKER: i32 = -14;

/// Decoder-only selector for consecutive gzip members.
pub const GZIP_MEMBERS: u32 = 3;

/// Decode raw (0), zlib (1), single-member gzip (2) or concatenated gzip (3) into private memory.
/// Output is returned only after exact verification.
///
/// # Errors
///
/// Returns the shared binding status for an invalid selector, size, frame or allocation.
pub fn read(input: &[u8], format: u32, length: u32) -> Result<Vec<u8>, i32> {
    let length = length as usize;
    if input.len() > MAX_INPUT || length > MAX_OUTPUT {
        return Err(BUDGET);
    }
    let frame = if format == GZIP_MEMBERS {
        None
    } else {
        Some(framing(format)?)
    };
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(length).map_err(|_| BUDGET)?;
    bytes.resize(length, 0);
    let mut history = [0; 32768];
    let limits = Limits {
        input_bytes: MAX_INPUT,
        output_bytes: length.saturating_add(1),
        blocks: 1_048_576,
    };
    let written = match frame {
        Some(frame) => decode(frame, input, &mut bytes, &mut history, limits),
        None => decode_gzip_members(input, &mut bytes, &mut history, limits),
    }
    .map_err(|error| match error {
        Error::InputLimit | Error::BlockLimit => BUDGET,
        Error::Checksum => CHECKSUM,
        Error::Dictionary => DICTIONARY,
        _ => INVALID,
    })?;
    if written != length {
        return Err(INVALID);
    }
    Ok(bytes)
}

/// Encode one stored stream into private memory with the exact declared output length.
///
/// This caps plaintext at 16 MiB. Callers can compute the output length with `stored_size`.
/// # Errors
/// Rejects an invalid selector, length, or allocation before returning any encoded bytes.
pub fn write(input: &[u8], format: u32, length: u32) -> Result<Vec<u8>, i32> {
    let length = length as usize;
    if input.len() > MAX_OUTPUT || length > MAX_INPUT {
        return Err(BUDGET);
    }
    let format = framing(format)?;
    if stored_size(format, input.len()) != Some(length) {
        return Err(INVALID);
    }
    let mut output = Vec::new();
    output.try_reserve_exact(length).map_err(|_| BUDGET)?;
    output.resize(length, 0);
    let limits = EncodeLimits {
        input_bytes: input.len(),
        output_bytes: length,
        blocks: MAX_BLOCKS as usize,
    };
    encode_stored(format, input, &mut output, limits).map_err(|_| BUDGET)?;
    Ok(output)
}

/// Encode one fixed or stored stream into private memory, up to the supplied capacity.
/// # Errors
/// Rejects an invalid selector, budget or allocation before publishing bytes.
pub fn write_fixed(input: &[u8], format: u32, capacity: u32) -> Result<Vec<u8>, i32> {
    fixed_output(input, format, capacity, 0, |format, output, limits| {
        let mut scratch = zeros(FIXED_SCRATCH_BYTES)?;
        let mut index = zeros(FIXED_MATCH_SLOTS)?;
        encode_fixed(format, input, output, &mut scratch, &mut index, limits).map_err(encode_status)
    })
}

/// Encode one complete stream through bounded native workers and publish only on success.
///
/// # Errors
/// Rejects a zero worker limit, invalid selector, budget, allocation or worker failure.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn write_fixed_parallel(input: &[u8], format: u32, capacity: u32, workers: u32) -> Result<Vec<u8>, i32> {
    let workers = core::num::NonZeroUsize::new(workers as usize).ok_or(RANGE)?;
    fixed_output(input, format, capacity, 0, |format, output, limits| {
        super::encode_fixed_parallel(format, input, output, limits, workers).map_err(parallel_status)
    })
}

/// Encode one preset zlib stream using native workers. The caller computed the identifier
/// over the full dictionary and passes only its last 32 KiB.
/// # Errors
/// Refuses invalid dictionary or worker extents, budgets and worker failures.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn write_fixed_dictionary_parallel(
    input: &[u8],
    id: u32,
    suffix: &[u8],
    capacity: u32,
    workers: u32,
) -> Result<Vec<u8>, i32> {
    if suffix.len() > 32768 {
        return Err(RANGE);
    }
    let workers = core::num::NonZeroUsize::new(workers as usize).ok_or(RANGE)?;
    let extra_header = if suffix.is_empty() { 0 } else { 4 };
    fixed_output(input, 1, capacity, extra_header, |_, output, limits| {
        super::parallel::encode_zlib_prepared_parallel(input, output, id, suffix, limits, workers)
            .map_err(parallel_status)
    })
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn parallel_status(error: super::ParallelEncodeError) -> i32 {
    match error {
        super::ParallelEncodeError::Encode(error) => encode_status(error),
        super::ParallelEncodeError::Worker => WORKER,
    }
}

fn fixed_output(
    input: &[u8],
    format: u32,
    capacity: u32,
    extra_header: usize,
    encode: impl FnOnce(Format, &mut [u8], EncodeLimits) -> Result<usize, i32>,
) -> Result<Vec<u8>, i32> {
    let capacity = capacity as usize;
    if input.len() > MAX_OUTPUT || capacity > MAX_INPUT {
        return Err(BUDGET);
    }
    let format = framing(format)?;
    let bound = (stored_size(format, input.len()).ok_or(BUDGET)? + extra_header).min(capacity);
    let mut output = zeros(bound)?;
    let limits = EncodeLimits {
        input_bytes: input.len(),
        output_bytes: bound,
        blocks: MAX_BLOCKS as usize,
    };
    let written = encode(format, &mut output, limits)?;
    output.truncate(written);
    Ok(output)
}

const FIXED_BATCH_BLOCKS: usize = 8;
/// Maximum plaintext extent of one fixed candidate batch.
pub const FIXED_BATCH_BYTES: usize = FIXED_BATCH_BLOCKS * BLOCK_BYTES;
/// Maximum destination for one batch of eight fixed candidates and their four-byte headers.
pub const FIXED_BATCH_CAPACITY: usize = FIXED_BATCH_BLOCKS * (CANDIDATE_BYTES + 4);

/// Prepare a bounded batch of fixed blocks without padding or selecting stored blocks.
///
/// Each result contains a little-endian u16 count of whole bytes, one byte for the remaining
/// bit count, one byte for those bits, then the whole bytes. The host joins these records in
/// source order and selects stored blocks with the actual incoming carry. Bit 0 of `flags`
/// marks the last batch and bit 1 marks the first. A terminal batch includes the empty block
/// after an exact block boundary. Nonterminal batches have exactly eight full blocks.
///
/// # Errors
/// Refuses invalid flags, input or destination capacity before writing any bytes.
pub fn prepare_fixed_batch(input: &[u8], flags: u32, output: &mut [u8]) -> Result<usize, i32> {
    prepare_batch(input, flags, output, None)
}

/// Prepare the first fixed batch with a preset dictionary suffix of at most 32 KiB.
/// Subsequent blocks depend only on their own plaintext, so other batches run independently.
/// # Errors
/// Refuses a non-first batch, oversized dictionary or invalid input or output extent.
pub fn prepare_fixed_dictionary_batch(
    input: &[u8],
    flags: u32,
    suffix: &[u8],
    output: &mut [u8],
) -> Result<usize, i32> {
    if flags & 2 == 0 || suffix.len() > 32768 {
        return Err(RANGE);
    }
    let mut combined = [0; 32768 + BLOCK_BYTES];
    combined[..suffix.len()].copy_from_slice(suffix);
    prepare_batch(input, flags, output, Some((&mut combined, suffix.len())))
}

fn prepare_batch(
    input: &[u8],
    flags: u32,
    output: &mut [u8],
    mut preset: Option<(&mut [u8], usize)>,
) -> Result<usize, i32> {
    let final_batch = flags & 1 != 0;
    let first_batch = flags & 2 != 0;
    if flags > 3
        || (final_batch && input.len() >= FIXED_BATCH_BYTES)
        || (!final_batch && input.len() != FIXED_BATCH_BYTES)
    {
        return Err(RANGE);
    }
    let blocks = input.len() / BLOCK_BYTES + usize::from(final_batch);
    let reserved = blocks * (CANDIDATE_BYTES + 4);
    if output.len() < reserved {
        return Err(BUDGET);
    }

    let mut scratch = [0; CANDIDATE_BYTES];
    let mut positions = [0; FIXED_MATCH_SLOTS];
    let mut offset = 0;
    for index in 0..blocks {
        let from = index * BLOCK_BYTES;
        let plain = &input[from..][..(input.len() - from).min(BLOCK_BYTES)];
        let total = if first_batch && index == 0 {
            plain.len()
        } else {
            BLOCK_BYTES
        };
        let (source, start) = match preset.take() {
            Some((combined, start)) if !plain.is_empty() => {
                let end = start + plain.len();
                combined[start..end].copy_from_slice(plain);
                (&combined[..end], start)
            }
            _ => (plain, 0),
        };
        let (length, pending) = fixed_block(
            source,
            &mut scratch,
            &mut positions,
            Carry::default(),
            final_batch && index + 1 == blocks,
            total,
            start,
        );
        output[offset..offset + 2].copy_from_slice(&(length as u16).to_le_bytes());
        output[offset + 2] = pending.width;
        output[offset + 3] = pending.bits as u8;
        output[offset + 4..offset + 4 + length].copy_from_slice(&scratch[..length]);
        offset += 4 + length;
    }
    Ok(offset)
}

fn zeros<T: Copy + Default>(length: usize) -> Result<Vec<T>, i32> {
    let mut values = Vec::new();
    values.try_reserve_exact(length).map_err(|_| BUDGET)?;
    values.resize(length, T::default());
    Ok(values)
}

fn encode_status(error: EncodeError) -> i32 {
    match error {
        EncodeError::Scratch | EncodeError::InputLimit | EncodeError::OutputLimit | EncodeError::BlockLimit => BUDGET,
        EncodeError::FinalInput | EncodeError::Failed => INVALID,
    }
}

/// Largest input or output span in one foreign call.
pub const QUANTUM: usize = 65536;

/// Maximum count of DEFLATE blocks a foreign stream can admit.
pub const MAX_BLOCKS: u32 = 1_048_576;

/// One foreign stream owns its history and reusable staging buffer.
#[derive(Clone, Debug)]
pub struct Streaming {
    decoder: FrameDecoder<Vec<u8>>,
    staging: Vec<u8>,
}

impl Streaming {
    /// Open an independent stream using the shared format selector and cumulative limits.
    ///
    /// # Errors
    ///
    /// Rejects an unsupported format selector, block budget or allocation.
    pub fn new(format: u32, input: u32, output: u32, blocks: u32) -> Result<Self, i32> {
        if blocks > MAX_BLOCKS {
            return Err(BUDGET);
        }
        let limits = Limits {
            input_bytes: input as usize,
            output_bytes: output as usize,
            blocks: blocks as usize,
        };
        let decoder = if format == GZIP_MEMBERS {
            FrameDecoder::owned_gzip_members(limits)
        } else {
            FrameDecoder::owned(framing(format)?, limits)
        }
        .map_err(|_| BUDGET)?;
        Ok(Self {
            decoder,
            staging: Vec::new(),
        })
    }

    /// Open zlib with an identifier computed over the full dictionary and its retained suffix.
    /// # Errors
    /// Rejects a suffix larger than 32 KiB, an invalid block budget, or allocation failure.
    pub fn zlib_dictionary(id: u32, suffix: &[u8], input: u32, output: u32, blocks: u32) -> Result<Self, i32> {
        if suffix.len() > 32768 || blocks > MAX_BLOCKS {
            return Err(BUDGET);
        }
        let limits = Limits {
            input_bytes: input as usize,
            output_bytes: output as usize,
            blocks: blocks as usize,
        };
        let decoder = FrameDecoder::owned_zlib_prepared(id, suffix, limits).map_err(|_| BUDGET)?;
        Ok(Self {
            decoder,
            staging: Vec::new(),
        })
    }

    /// Decode at most one admitted span. The returned bytes borrow this state until its next step.
    ///
    /// # Errors
    ///
    /// On a decoding error, the stream is terminal and staging bytes are not returned.
    pub fn step(&mut self, input: &[u8], capacity: u32, final_input: bool) -> Result<(Step, &[u8]), i32> {
        let capacity = capacity as usize;
        if input.len() > QUANTUM || capacity > QUANTUM {
            return Err(RANGE);
        }
        if capacity > self.staging.len() {
            self.staging
                .try_reserve_exact(capacity - self.staging.len())
                .map_err(|_| BUDGET)?;
            self.staging.resize(capacity, 0);
        }
        let step = self
            .decoder
            .step(input, &mut self.staging[..capacity], final_input)
            .map_err(|error| match error {
                Error::InputLimit | Error::OutputLimit | Error::BlockLimit => BUDGET,
                Error::Checksum => CHECKSUM,
                Error::Dictionary => DICTIONARY,
                _ => INVALID,
            })?;
        Ok((step, &self.staging[..step.written]))
    }
}

/// A foreign encoder with private scratch and reusable output staging.
#[derive(Clone, Debug)]
pub struct StreamingWriter {
    writer: Writer,
    scratch: Vec<u8>,
    staging: Vec<u8>,
    positions: Option<Vec<u16>>,
    preset: Option<(Vec<u8>, usize)>,
}

impl StreamingWriter {
    /// Open a stored writer with the shared format selector and cumulative limits.
    /// # Errors
    /// Rejects an invalid format or budgets that cannot admit an empty stream.
    pub fn new(format: u32, input: u32, output: u32, blocks: u32) -> Result<Self, i32> {
        Self::with_mode(format, input, output, blocks, false)
    }

    /// Open a fixed-match writer with the shared format selector and cumulative limits.
    /// # Errors
    /// Rejects invalid framing, insufficient budgets or allocation failure.
    pub fn fixed(format: u32, input: u32, output: u32, blocks: u32) -> Result<Self, i32> {
        Self::with_mode(format, input, output, blocks, true)
    }

    /// Open a fixed zlib writer with a prepared dictionary. Copies the suffix into owned scratch.
    /// # Errors
    /// Rejects an oversized suffix, insufficient budgets or allocation failure.
    pub fn zlib_dictionary(id: u32, suffix: &[u8], input: u32, output: u32, blocks: u32) -> Result<Self, i32> {
        if suffix.is_empty() {
            return Self::fixed(1, input, output, blocks);
        }
        if suffix.len() > 32768 {
            return Err(RANGE);
        }
        if blocks > MAX_BLOCKS {
            return Err(BUDGET);
        }
        let limits = EncodeLimits {
            input_bytes: input as usize,
            output_bytes: output as usize,
            blocks: blocks as usize,
        };
        let writer = Writer::new_zlib_dictionary(id, limits).map_err(encode_status)?;
        let mut history = zeros(suffix.len() + BLOCK_BYTES)?;
        history[..suffix.len()].copy_from_slice(suffix);
        Ok(Self {
            writer,
            scratch: zeros(FIXED_SCRATCH_BYTES)?,
            staging: Vec::new(),
            positions: Some(zeros(FIXED_MATCH_SLOTS)?),
            preset: Some((history, suffix.len())),
        })
    }

    fn with_mode(format: u32, input: u32, output: u32, blocks: u32, fixed: bool) -> Result<Self, i32> {
        if blocks > MAX_BLOCKS {
            return Err(BUDGET);
        }
        let limits = EncodeLimits {
            input_bytes: input as usize,
            output_bytes: output as usize,
            blocks: blocks as usize,
        };
        let format = framing(format)?;
        let (writer, scratch, positions) = if fixed {
            (
                Writer::new_fixed(format, limits).map_err(encode_status)?,
                zeros(FIXED_SCRATCH_BYTES)?,
                Some(zeros(FIXED_MATCH_SLOTS)?),
            )
        } else {
            (
                Writer::new(format, limits).map_err(encode_status)?,
                zeros(STORED_SCRATCH_BYTES)?,
                None,
            )
        };
        Ok(Self {
            writer,
            scratch,
            staging: Vec::new(),
            positions,
            preset: None,
        })
    }

    /// Encode one admitted span. Return only the written prefix from a successful call.
    /// # Errors
    /// Rejects a span wider than 64 KiB, an allocation or limit failure, or an altered final span.
    pub fn step(&mut self, input: &[u8], capacity: u32, final_input: bool) -> Result<(Step, &[u8]), i32> {
        let capacity = capacity as usize;
        if input.len() > QUANTUM || capacity > QUANTUM {
            return Err(RANGE);
        }
        if capacity > self.staging.len() {
            self.staging
                .try_reserve_exact(capacity - self.staging.len())
                .map_err(|_| BUDGET)?;
            self.staging.resize(capacity, 0);
        }
        let target = &mut self.staging[..capacity];
        let step = if let Some(positions) = &mut self.positions {
            self.writer.step_fixed(
                &mut self.scratch,
                positions,
                self.preset
                    .as_mut()
                    .map(|(bytes, length)| (bytes.as_mut_slice(), *length)),
                input,
                target,
                final_input,
            )
        } else {
            let scratch = self.scratch.first_chunk_mut().ok_or(BUDGET)?;
            self.writer.step_stored(scratch, input, target, final_input)
        }
        .map_err(encode_status)?;
        if self.preset.is_some() && self.writer.preset_finished() {
            self.preset = None;
        }
        Ok((step, &self.staging[..step.written]))
    }
}

/// The ABI encodes input, output and complete as 0, 1 and 2 respectively.
pub const fn stream_status(status: Status) -> i32 {
    match status {
        Status::Input => 0,
        Status::Output => 1,
        Status::Done => 2,
    }
}

fn framing(mode: u32) -> Result<Format, i32> {
    match mode {
        0 => Ok(Format::Raw),
        1 => Ok(Format::Zlib),
        2 => Ok(Format::Gzip),
        _ => Err(RANGE),
    }
}
