//! The whole-member BZip2 protocol shared by C ABI, Node-API and Wasm.

use super::stream::{Decoder, Error, Limits, Need};
use super::write::{
    EncodeError, EncodeLimits, EncodeNeed, EncodeProgress, EncodeStep, INPUT_BLOCK_BYTES, Writer, zeroed,
};
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
use super::write::{ParallelEncodeError, ParallelWriter};
use alloc::{vec, vec::Vec};

/// Maximum input or output span.
pub const SPAN: usize = 65536;
/// Eight little-endian u64 limits.
pub const LIMIT_BYTES: usize = 64;
/// Nine little-endian u64 fields describing a successful step.
pub const RECEIPT_BYTES: usize = 72;

/// Own the Rust cursor and one output span. A failed step publishes neither output nor a receipt.
#[derive(Clone, Debug)]
pub struct Streaming {
    decoder: Decoder,
    staging: Vec<u8>,
}

impl Streaming {
    /// Open with limits ordered as source, decoded work, output, block size/count, workspace, steps and output span.
    /// # Errors
    /// Refuses malformed limits or insufficient workspace.
    pub fn new(packed: &[u8]) -> Result<Self, i32> {
        let (mut limits, span) = unpack_limits(packed)?;
        let span = usize::try_from(span).map_err(|_| -2)?;
        if span > SPAN {
            return Err(-2);
        }
        limits.memory_bytes = limits.memory_bytes.checked_sub(span).ok_or(-10)?;
        Ok(Self {
            decoder: Decoder::new(limits).map_err(error_status)?,
            staging: vec![0; span],
        })
    }

    /// Step over a finite input and output span. Return verified bytes and the receipt together.
    /// # Errors
    /// Refuses invalid span sizes, invalid source framing and exhausted work.
    pub fn step(
        &mut self,
        input: &[u8],
        capacity: usize,
        final_input: bool,
    ) -> Result<(i32, [u8; RECEIPT_BYTES], &[u8]), i32> {
        if input.len() > SPAN || capacity > self.staging.len() {
            return Err(-2);
        }
        let step = self
            .decoder
            .step(input, &mut self.staging[..capacity], final_input)
            .map_err(error_status)?;
        let progress = self.decoder.progress();
        let (status, block_output) = match step.need {
            Need::Input => (0, 0),
            Need::Output => (1, 0),
            Need::Done => (2, 0),
            Need::Yield => (3, 0),
            Need::Block { bytes } => (4, bytes),
        };
        let words = [
            step.read as u64,
            step.written as u64,
            progress.decoded_bytes,
            progress.steps,
            (self.decoder.workspace_bytes() + self.staging.len()) as u64,
            u64::from(progress.block_bytes),
            u64::from(progress.blocks),
            u64::from(progress.verified_blocks),
            block_output,
        ];
        Ok((status, pack_receipt(words), &self.staging[..step.written]))
    }
}

/// Own a BZh1 writer and stage each call before exposing its output to a foreign host.
#[derive(Clone, Debug)]
pub struct Writing<Cursor = Writer> {
    writer: Cursor,
    staging: Vec<u8>,
}

impl Writing<Writer> {
    /// Open using the reader's limit layout with a fixed 64 KiB plaintext block size.
    /// # Errors
    /// Refuses an unsupported block size, invalid span or insufficient workspace.
    pub fn new(packed: &[u8]) -> Result<Self, i32> {
        let (limits, span) = unpack_writer_limits(packed)?;
        let writer = Writer::new(limits).map_err(write_status)?;
        Ok(Self {
            writer,
            staging: zeroed(span).map_err(write_status)?,
        })
    }

    /// Return bytes and their receipt together. The borrow expires before the next step.
    /// # Errors
    /// Invalid spans are rejected before stepping. A writer refusal retires the cursor.
    pub fn step(
        &mut self,
        input: &[u8],
        capacity: usize,
        final_input: bool,
    ) -> Result<(i32, [u8; RECEIPT_BYTES], &[u8]), i32> {
        if input.len() > SPAN || capacity > self.staging.len() {
            return Err(-2);
        }
        let step = self
            .writer
            .step(input, &mut self.staging[..capacity], final_input)
            .map_err(write_status)?;
        let (status, receipt) = write_receipt(
            step,
            self.writer.progress(),
            self.writer.workspace_bytes() + self.staging.len(),
            0,
        );
        Ok((status, receipt, &self.staging[..step.written]))
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
impl Writing<ParallelWriter> {
    /// Open a threaded cursor with the same per-call span layout as the scalar BZh1 writer.
    /// # Errors
    /// Refuses invalid limits, a worker count outside one to four or an allocation failure.
    pub fn threaded(packed: &[u8], workers: u32) -> Result<Self, i32> {
        let (limits, span) = unpack_writer_limits(packed)?;
        let writer = ParallelWriter::new(limits, workers as usize).map_err(write_parallel_status)?;
        Ok(Self {
            writer,
            staging: zeroed(span).map_err(write_status)?,
        })
    }

    /// Advance one threaded step with transactional output and a peak-lane count in receipt word eight.
    /// # Errors
    /// Refuses oversized spans or a terminal codec or thread failure.
    pub fn step(
        &mut self,
        input: &[u8],
        capacity: usize,
        final_input: bool,
    ) -> Result<(i32, [u8; RECEIPT_BYTES], &[u8]), i32> {
        if input.len() > SPAN || capacity > self.staging.len() {
            return Err(-2);
        }
        let step = self
            .writer
            .step(input, &mut self.staging[..capacity], final_input)
            .map_err(write_parallel_status)?;
        let (status, receipt) = write_receipt(
            step,
            self.writer.progress(),
            self.writer.workspace_bytes() + self.staging.len(),
            self.writer.lanes(),
        );
        Ok((status, receipt, &self.staging[..step.written]))
    }
}

fn unpack_writer_limits(packed: &[u8]) -> Result<(EncodeLimits, usize), i32> {
    let (limits, span) = unpack_limits(packed)?;
    let span = usize::try_from(span).map_err(|_| -2)?;
    if span > SPAN || limits.block_bytes as usize != INPUT_BLOCK_BYTES {
        return Err(-2);
    }
    Ok((
        EncodeLimits {
            input_bytes: limits.input_bytes,
            decoded_bytes: limits.decoded_bytes,
            output_bytes: limits.output_bytes,
            blocks: limits.blocks,
            memory_bytes: limits.memory_bytes.checked_sub(span).ok_or(-10)?,
            steps: limits.steps,
        },
        span,
    ))
}

fn write_receipt(
    step: EncodeStep,
    progress: EncodeProgress,
    memory: usize,
    lanes: usize,
) -> (i32, [u8; RECEIPT_BYTES]) {
    let status = match step.need {
        EncodeNeed::Input => 0,
        EncodeNeed::Output => 1,
        EncodeNeed::Done => 2,
        EncodeNeed::Yield => 3,
    };
    let words = [
        step.read as u64,
        step.written as u64,
        progress.input_bytes,
        progress.steps,
        memory as u64,
        INPUT_BLOCK_BYTES as u64,
        u64::from(progress.blocks),
        progress.output_bytes,
        lanes as u64,
    ];
    (status, pack_receipt(words))
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn write_parallel_status(error: ParallelEncodeError) -> i32 {
    match error {
        ParallelEncodeError::Encode(error) => write_status(error),
        ParallelEncodeError::WorkerCount => -2,
        ParallelEncodeError::Worker => -3,
    }
}

fn write_status(error: EncodeError) -> i32 {
    match error {
        EncodeError::Budget | EncodeError::Allocation => -10,
        EncodeError::FinalInput => -2,
        EncodeError::Failed => -1,
    }
}

fn pack_receipt(words: [u64; 9]) -> [u8; RECEIPT_BYTES] {
    let mut receipt = [0; RECEIPT_BYTES];
    for (chunk, word) in receipt.chunks_exact_mut(8).zip(words) {
        chunk.copy_from_slice(&word.to_le_bytes());
    }
    receipt
}

fn unpack_limits(packed: &[u8]) -> Result<(Limits, u64), i32> {
    if packed.len() != LIMIT_BYTES {
        return Err(-2);
    }
    let mut limits = [0; 8];
    for (word, bytes) in limits.iter_mut().zip(packed.chunks_exact(8)) {
        *word = u64::from_le_bytes(bytes.try_into().expect("exact word width"));
    }
    let [
        input_bytes,
        decoded_bytes,
        output_bytes,
        block_bytes,
        blocks,
        memory_bytes,
        steps,
        span,
    ] = limits;
    let limits = Limits {
        input_bytes,
        decoded_bytes,
        output_bytes,
        block_bytes: u32::try_from(block_bytes).map_err(|_| -2)?,
        blocks: u32::try_from(blocks).map_err(|_| -2)?,
        memory_bytes: usize::try_from(memory_bytes).map_err(|_| -2)?,
        steps,
    };
    Ok((limits, span))
}

/// Admit a caller's buffered extent before allocating it in a foreign adapter.
/// # Errors
/// Refuses malformed settings and any source, destination or workspace limit outside the protocol.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn parallel_limits(packed: &[u8], input: usize, output: usize, workers: u32) -> Result<Limits, i32> {
    let (limits, span) = unpack_limits(packed)?;
    if span != 0 || !(1..=4).contains(&workers) {
        return Err(-2);
    }
    if input as u64 > limits.input_bytes || output as u64 > limits.output_bytes {
        return Err(-10);
    }
    Ok(limits)
}

/// Decode into a bounded output slice and report completed work and admitted parallel lanes.
/// # Errors
/// Worker or codec failure leaves the output slice as scratch.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn read_parallel(
    input: &[u8],
    output: &mut [u8],
    limits: Limits,
    workers: u32,
) -> Result<([u8; RECEIPT_BYTES], usize), i32> {
    use super::stream::{ParallelError, decode_parallel};
    let result = decode_parallel(input, output, limits, workers as usize).map_err(|error| match error {
        ParallelError::Decode(error) => error_status(error),
        ParallelError::Destination => -10,
        ParallelError::WorkerLimit => -2,
        ParallelError::Worker => -3,
    })?;
    let work = result.progress;
    Ok((
        pack_receipt([
            work.input_bytes,
            work.output_bytes,
            work.decoded_bytes,
            work.steps,
            result.workspace_bytes as u64,
            u64::from(work.block_bytes),
            u64::from(work.blocks),
            u64::from(work.verified_blocks),
            result.lanes as u64,
        ]),
        work.output_bytes as usize,
    ))
}

/// Admit a buffered BZh1 source and destination before a foreign adapter allocates output.
/// # Errors
/// Refuses unsupported span settings and policy violations.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn parallel_write_limits(packed: &[u8], input: usize, output: usize, workers: u32) -> Result<EncodeLimits, i32> {
    let limits = parallel_limits(packed, input, output, workers)?;
    if limits.block_bytes as usize != INPUT_BLOCK_BYTES {
        return Err(-2);
    }
    if input as u64 > limits.decoded_bytes || input.div_ceil(INPUT_BLOCK_BYTES) > limits.blocks as usize || output < 14
    {
        return Err(-10);
    }
    Ok(EncodeLimits {
        input_bytes: limits.input_bytes,
        decoded_bytes: limits.decoded_bytes,
        output_bytes: limits.output_bytes,
        blocks: limits.blocks,
        memory_bytes: limits.memory_bytes,
        steps: limits.steps,
    })
}

/// Encode a complete BZh1 member and pack its work receipt after all native threads join.
/// # Errors
/// Codec or thread failure leaves the output as scratch.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn write_parallel(
    input: &[u8],
    output: &mut [u8],
    limits: EncodeLimits,
    workers: u32,
) -> Result<([u8; RECEIPT_BYTES], usize), i32> {
    use super::write::encode_parallel;
    let result = encode_parallel(input, output, limits, workers as usize).map_err(write_parallel_status)?;
    let work = result.progress;
    Ok((
        pack_receipt([
            work.input_bytes,
            work.output_bytes,
            work.input_bytes,
            work.steps,
            result.workspace_bytes as u64,
            INPUT_BLOCK_BYTES as u64,
            u64::from(work.blocks),
            0,
            result.lanes as u64,
        ]),
        work.output_bytes as usize,
    ))
}

fn error_status(error: Error) -> i32 {
    match error {
        Error::Budget => -10,
        Error::Header => -32,
        Error::Marker => -33,
        Error::Origin => -34,
        Error::Alphabet => -35,
        Error::Selectors => -36,
        Error::Huffman => -37,
        Error::Block(code) => super::ERROR_BASE - code,
        Error::BlockChecksum => -38,
        Error::StreamChecksum => -39,
        Error::Randomized => -40,
        Error::Padding => -41,
        Error::Trailing => -42,
        Error::Truncated => -43,
        Error::FinalInput => -2,
        Error::Failed => -1,
    }
}
