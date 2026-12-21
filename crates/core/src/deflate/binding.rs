//! Buffered and streaming codec contracts shared by the C ABI, Node-API and Wasm.

use alloc::vec::Vec;

use super::encode::Writer;
use super::{
    EncodeError, EncodeLimits, Error, FIXED_MATCH_SLOTS, FIXED_SCRATCH_BYTES, Format, FrameDecoder, Limits,
    STORED_SCRATCH_BYTES, Status, Step, decode, encode_fixed, encode_stored, stored_size,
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

/// Decode raw (0), zlib (1) or gzip (2) into private memory and return only after exact verification.
///
/// # Errors
///
/// Returns the shared binding status for an invalid selector, size, frame or allocation.
pub fn read(input: &[u8], format: u32, length: u32) -> Result<Vec<u8>, i32> {
    let length = length as usize;
    if input.len() > MAX_INPUT || length > MAX_OUTPUT {
        return Err(BUDGET);
    }
    let format = framing(format)?;
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(length).map_err(|_| BUDGET)?;
    bytes.resize(length, 0);
    let mut history = [0; 32768];
    let limits = Limits {
        input_bytes: MAX_INPUT,
        output_bytes: length.saturating_add(1),
        blocks: 1_048_576,
    };
    let written = decode(format, input, &mut bytes, &mut history, limits).map_err(|error| match error {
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
    fixed_output(input, format, capacity, |format, output, limits| {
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
    fixed_output(input, format, capacity, |format, output, limits| {
        super::encode_fixed_parallel(format, input, output, limits, workers).map_err(|error| match error {
            super::ParallelEncodeError::Encode(error) => encode_status(error),
            super::ParallelEncodeError::Worker => WORKER,
        })
    })
}

fn fixed_output(
    input: &[u8],
    format: u32,
    capacity: u32,
    encode: impl FnOnce(Format, &mut [u8], EncodeLimits) -> Result<usize, i32>,
) -> Result<Vec<u8>, i32> {
    let capacity = capacity as usize;
    if input.len() > MAX_OUTPUT || capacity > MAX_INPUT {
        return Err(BUDGET);
    }
    let format = framing(format)?;
    let bound = stored_size(format, input.len()).ok_or(BUDGET)?.min(capacity);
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
        let decoder = FrameDecoder::owned(framing(format)?, limits).map_err(|_| BUDGET)?;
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
            self.writer
                .step_fixed(&mut self.scratch, positions, input, target, final_input)
        } else {
            let scratch = self.scratch.first_chunk_mut().ok_or(BUDGET)?;
            self.writer.step_stored(scratch, input, target, final_input)
        }
        .map_err(encode_status)?;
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
