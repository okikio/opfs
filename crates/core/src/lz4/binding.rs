//! Shared transactional step and status layout for C, Node-API and Wasm.

use alloc::vec::Vec;

use super::{
    DictionaryRequest, ERROR_BASE, EncodeDictionary, EncodeError, EncodeLimits, EncodeOptions, EncodeStrategy,
    FrameDecoder, FrameEncoder, FrameError, FrameLimits, FrameProgress, FrameStatus, FrameStep, LEGACY_BLOCK_BYTES,
    SequenceDecoder, SequenceLimits,
};

/// Byte width of the little-endian step receipt.
pub const RECEIPT_BYTES: usize = 32;
/// A governed receipt adds one u32 for the next block's decoded extent.
pub const OFFER_BYTES: usize = RECEIPT_BYTES + 4;
/// Maximum input and output exposed in one call.
pub const QUANTUM: usize = 65536;

/// Dictionary request for an untagged descriptor. A named request uses status 5.
const ASK_UNTAGGED: i32 = 4;
const ASK_NAMED: i32 = 5;

/// The admission word also carries the named ID when the status reports a dictionary request.
fn dictionary_word(request: DictionaryRequest) -> (i32, u32) {
    request.id.map_or((ASK_UNTAGGED, 0), |id| (ASK_NAMED, id))
}

/// A frame decoder with a bounded transactional output staging span.
#[derive(Debug)]
pub struct StreamingFrame {
    frame: FrameDecoder<'static>,
    staging: Vec<u8>,
    dictionary_requests: bool,
    started: bool,
}

impl Clone for StreamingFrame {
    fn clone(&self) -> Self {
        Self {
            frame: self.frame.copy_owned(),
            staging: self.staging.clone(),
            dictionary_requests: self.dictionary_requests,
            started: self.started,
        }
    }
}

impl StreamingFrame {
    /// Open one frame within the foreign caller's admitted byte and block limits.
    /// # Errors
    /// Refuses an invalid block-size limit.
    pub fn new(input: u32, decoded: u32, block_bytes: u32, blocks: u32) -> Result<Self, i32> {
        Self::open(input, decoded, block_bytes, blocks, false)
    }

    /// Open one legacy reader, using the same transactional step protocol.
    /// # Errors
    /// Refuses a block-size limit outside 1 through 8 MiB.
    pub fn new_legacy(input: u32, decoded: u32, block_bytes: u32, blocks: u32) -> Result<Self, i32> {
        Self::open(input, decoded, block_bytes, blocks, true)
    }

    fn open(input: u32, decoded: u32, block_bytes: u32, blocks: u32, legacy: bool) -> Result<Self, i32> {
        let ceiling = if legacy {
            LEGACY_BLOCK_BYTES
        } else {
            super::MAX_BLOCK_BYTES
        };
        if block_bytes == 0 || block_bytes as usize > ceiling {
            return Err(-2);
        }
        let limits = FrameLimits {
            input_bytes: input as usize,
            decoded_bytes: decoded as usize,
            block_bytes: block_bytes as usize,
            blocks: blocks as usize,
        };
        Ok(Self {
            frame: if legacy {
                FrameDecoder::owned_legacy(limits)
            } else {
                FrameDecoder::owned(limits)
            },
            staging: Vec::new(),
            dictionary_requests: false,
            started: false,
        })
    }

    /// Opt in to descriptor-level dictionary requests before the first call to offer.
    /// # Errors
    /// Refuses changing the protocol after work has begun.
    pub fn enable_dictionaries(&mut self) -> Result<(), i32> {
        if self.started || self.frame.is_legacy() {
            return Err(-2);
        }
        self.dictionary_requests = true;
        Ok(())
    }

    /// Copy the preset suffix for the pending descriptor. Buffers are borrowed only for this call.
    /// # Errors
    /// Refuses a selection outside dictionary mode, a missing named dictionary or a state failure.
    pub fn provide_dictionary(&mut self, bytes: Option<&[u8]>) -> Result<(), i32> {
        if !self.dictionary_requests {
            return Err(-2);
        }
        self.frame.provide_dictionary(bytes).map_err(status)
    }

    /// Decode one quantum and publish only the bytes and metadata of a successful call.
    /// # Errors
    /// Returns a negative binding status on an invalid span, budget or frame failure.
    pub fn step(
        &mut self,
        input: &[u8],
        capacity: u32,
        final_input: bool,
    ) -> Result<(i32, [u8; RECEIPT_BYTES], &[u8]), i32> {
        admit(&mut self.staging, input.len(), capacity as usize)?;
        if self.dictionary_requests {
            return Err(-2);
        }
        self.started = true;
        let step = self
            .frame
            .step(input, &mut self.staging[..capacity as usize], final_input)
            .map_err(status)?;
        let status = span_status(step.status);
        Ok((
            status,
            receipt(step, self.frame.progress()),
            &self.staging[..step.written],
        ))
    }

    /// Step until the next encoded block needs exact admission from the host.
    /// Status 3 asks for the size in the final u32 of the receipt. Grant it on the next call.
    /// # Errors
    /// Refuses a bad span, a nonmatching grant or a normal frame failure.
    pub fn offer(
        &mut self,
        input: &[u8],
        capacity: u32,
        final_input: bool,
        grant: Option<u32>,
    ) -> Result<(i32, [u8; OFFER_BYTES], &[u8]), i32> {
        admit(&mut self.staging, input.len(), capacity as usize)?;
        self.started = true;
        let output = &mut self.staging[..capacity as usize];
        let grant = grant.map(|value| value as usize);
        let result = if self.dictionary_requests {
            self.frame.offer_dictionary_request(input, output, final_input, grant)
        } else {
            self.frame.offer(input, output, final_input, grant)
        }
        .map_err(status)?;
        let step = result.step;
        let mut bytes = [0; OFFER_BYTES];
        bytes[..RECEIPT_BYTES].copy_from_slice(&receipt(step, self.frame.progress()));
        let code = if let Some(request) = result.dictionary {
            let (code, word) = dictionary_word(request);
            bytes[RECEIPT_BYTES..].copy_from_slice(&word.to_le_bytes());
            code
        } else if let Some(length) = result.admission {
            bytes[RECEIPT_BYTES..].copy_from_slice(&(length as u32).to_le_bytes());
            3
        } else {
            span_status(step.status)
        };
        Ok((code, bytes, &self.staging[..step.written]))
    }
}

/// Grow only the transactional span exposed in this call. Failed steps keep their output private.
fn admit(staging: &mut Vec<u8>, input: usize, capacity: usize) -> Result<(), i32> {
    if input > QUANTUM || capacity > QUANTUM {
        return Err(-2);
    }
    if capacity > staging.len() {
        staging.try_reserve_exact(capacity - staging.len()).map_err(|_| -10)?;
        staging.resize(capacity, 0);
    }
    Ok(())
}

/// Ten little-endian u32s describing a governed sequence step.
pub const SEQUENCE_OFFER_BYTES: usize = 40;
/// The sequence receipt with one trailing word counting complete legacy members.
pub const MIXED_SEQUENCE_OFFER_BYTES: usize = SEQUENCE_OFFER_BYTES + size_of::<u32>();

/// A governed sequence decoder with transactional foreign output staging.
#[derive(Debug)]
pub struct StreamingSequence {
    sequence: SequenceDecoder<'static>,
    staging: Vec<u8>,
    dictionary_requests: bool,
    started: bool,
    mixed: bool,
}

impl Clone for StreamingSequence {
    fn clone(&self) -> Self {
        Self {
            sequence: self.sequence.copy_owned(),
            staging: self.staging.clone(),
            dictionary_requests: self.dictionary_requests,
            started: self.started,
            mixed: self.mixed,
        }
    }
}

impl StreamingSequence {
    /// Open a sequence with cumulative limits covering all modern and skippable members.
    /// # Errors
    /// Refuses an invalid block-size limit.
    pub fn new(input: u32, decoded: u32, block_bytes: u32, blocks: u32, frames: u32) -> Result<Self, i32> {
        Self::open(input, decoded, block_bytes, blocks, frames, false)
    }

    /// Open a sequence that accepts legacy members and counts them separately.
    /// # Errors
    /// Refuses an invalid block-size limit.
    pub fn new_mixed(input: u32, decoded: u32, block_bytes: u32, blocks: u32, frames: u32) -> Result<Self, i32> {
        Self::open(input, decoded, block_bytes, blocks, frames, true)
    }

    fn open(input: u32, decoded: u32, block_bytes: u32, blocks: u32, frames: u32, mixed: bool) -> Result<Self, i32> {
        let maximum = if mixed {
            super::LEGACY_BLOCK_BYTES as u32
        } else {
            4 * 1024 * 1024
        };
        if !(1..=maximum).contains(&block_bytes) {
            return Err(-2);
        }
        let limits = SequenceLimits {
            work: FrameLimits {
                input_bytes: input as usize,
                decoded_bytes: decoded as usize,
                block_bytes: block_bytes as usize,
                blocks: blocks as usize,
            },
            frames: frames as usize,
        };
        let sequence = if mixed {
            SequenceDecoder::owned_mixed(limits)
        } else {
            SequenceDecoder::owned(limits)
        };
        Ok(Self {
            sequence,
            staging: Vec::new(),
            dictionary_requests: false,
            started: false,
            mixed,
        })
    }

    /// Whether the handle accepts legacy members and returns their count.
    pub const fn is_mixed(&self) -> bool {
        self.mixed
    }

    /// Opt in to descriptor-level dictionary requests before the first call to offer.
    /// # Errors
    /// Refuses changing the protocol after work has begun.
    pub fn enable_dictionaries(&mut self) -> Result<(), i32> {
        if self.started {
            return Err(-2);
        }
        self.dictionary_requests = true;
        Ok(())
    }

    /// Copy the preset suffix for the pending descriptor. Buffers are borrowed only for this call.
    /// # Errors
    /// Refuses a selection outside dictionary mode, a missing named dictionary or a state failure.
    pub fn provide_dictionary(&mut self, bytes: Option<&[u8]>) -> Result<(), i32> {
        if !self.dictionary_requests {
            return Err(-2);
        }
        self.sequence.provide_dictionary(bytes).map_err(status)
    }

    /// Publish one successful step's output, work and completed member counts. Status 3
    /// asks for the exact decoded block size recorded in the last receipt word.
    /// # Errors
    /// Refuses an invalid span, wrong grant, exceeded limits or any failed member.
    pub fn offer(
        &mut self,
        input: &[u8],
        capacity: u32,
        final_input: bool,
        grant: Option<u32>,
    ) -> Result<(i32, [u8; SEQUENCE_OFFER_BYTES], &[u8]), i32> {
        if self.mixed {
            return Err(-2);
        }
        let (code, receipt, output) = self.offer_extended(input, capacity, final_input, grant)?;
        Ok((code, *receipt.first_chunk().expect("modern receipt prefix"), output))
    }

    /// Publish a step with an extra receipt word for completed legacy members.
    /// # Errors
    /// Refuses an invalid span, wrong grant, exceeded limits or any failed member.
    pub fn offer_extended(
        &mut self,
        input: &[u8],
        capacity: u32,
        final_input: bool,
        grant: Option<u32>,
    ) -> Result<(i32, [u8; MIXED_SEQUENCE_OFFER_BYTES], &[u8]), i32> {
        admit(&mut self.staging, input.len(), capacity as usize)?;
        self.started = true;
        let output = &mut self.staging[..capacity as usize];
        let grant = grant.map(|value| value as usize);
        let result = if self.dictionary_requests {
            self.sequence
                .offer_dictionary_request(input, output, final_input, grant)
        } else {
            self.sequence.offer(input, output, final_input, grant)
        }
        .map_err(status)?;
        let step = result.step;
        let progress = self.sequence.progress();
        let (code, word) = if let Some(request) = result.dictionary {
            dictionary_word(request)
        } else if let Some(length) = result.admission {
            (3, length as u32)
        } else {
            (span_status(step.status), 0)
        };
        // The work, frame and block limits are u32 and the individual prefixes fit in 64 KiB.
        let words = [
            step.read as u32,
            step.written as u32,
            progress.decoded_bytes as u32,
            progress.blocks as u32,
            progress.verified_blocks as u32,
            progress.frames as u32,
            progress.verified_frames as u32,
            progress.skipped_frames as u32,
            progress.skipped_bytes as u32,
            word,
            progress.legacy_frames as u32,
        ];
        let mut receipt = [0; MIXED_SEQUENCE_OFFER_BYTES];
        for (chunk, word) in receipt.chunks_exact_mut(4).zip(words) {
            chunk.copy_from_slice(&word.to_le_bytes());
        }
        Ok((code, receipt, &self.staging[..step.written]))
    }
}

/// Six little-endian u32s describing a successful writer step.
pub const WRITE_RECEIPT_BYTES: usize = 24;

/// Separate the dictionary-presence flag from the writer flags and validate the preset extent.
/// # Errors
/// Refuses history above 64 KiB or a nonzero ID without the ID-presence flag.
pub fn writer_dictionary(flags: u32, id: u32, bytes: &[u8]) -> Result<(u32, EncodeDictionary<'_>), i32> {
    let tagged = flags & 16 != 0;
    if bytes.len() > QUANTUM || (!tagged && id != 0) {
        return Err(-2);
    }
    Ok((
        flags & !16,
        EncodeDictionary {
            id: tagged.then_some(id),
            bytes,
        },
    ))
}

/// Whole-frame LZ4 writer with a transactional buffer for foreign callers.
#[derive(Debug)]
pub struct StreamingEncoder {
    writer: FrameEncoder<'static>,
    staging: Vec<u8>,
}

impl Clone for StreamingEncoder {
    fn clone(&self) -> Self {
        Self {
            writer: self.writer.copy_owned(),
            staging: self.staging.clone(),
        }
    }
}

impl StreamingEncoder {
    /// Open one legacy writer, with normal writer receipts and an implicit EOF terminator.
    /// # Errors
    /// Refuses an output budget smaller than the four-byte magic.
    pub fn new_legacy(input: u32, output: u32, blocks: u32) -> Result<Self, i32> {
        let writer = FrameEncoder::owned_legacy(EncodeLimits {
            input_bytes: input as usize,
            output_bytes: output as usize,
            blocks: blocks as usize,
        })
        .map_err(encode_status)?;
        Ok(Self {
            writer,
            staging: Vec::new(),
        })
    }

    /// Create a writer with cumulative limits. Flags 0 through 3 select fast matching,
    /// block checksum, content checksum, and exact size presence. Bit 5 selects linked blocks.
    /// # Errors
    /// Refuses unknown flags, a nonzero size without its flag, bad block sizes, or insufficient budgets.
    pub fn new(input: u32, output: u32, block_bytes: u32, blocks: u32, flags: u32, size: u32) -> Result<Self, i32> {
        Self::with_dictionary(
            input,
            output,
            block_bytes,
            blocks,
            flags,
            size,
            EncodeDictionary { id: None, bytes: &[] },
        )
    }

    /// Open with a preset that is copied into owned writer history before returning.
    /// # Errors
    /// Refuses the same invalid flags and limits as the dictionary-free writer.
    pub fn with_dictionary(
        input: u32,
        output: u32,
        block_bytes: u32,
        blocks: u32,
        flags: u32,
        size: u32,
        dictionary: EncodeDictionary<'_>,
    ) -> Result<Self, i32> {
        let (options, linked) = writer_options(block_bytes, flags, size)?;
        let limits = EncodeLimits {
            input_bytes: input as usize,
            output_bytes: output as usize,
            blocks: blocks as usize,
        };
        let writer = if linked {
            FrameEncoder::owned_linked(options, limits, dictionary)
        } else {
            FrameEncoder::owned_with_dictionary(options, limits, dictionary)
        }
        .map_err(encode_status)?;
        Ok(Self {
            writer,
            staging: Vec::new(),
        })
    }

    /// Encode one span, returning bytes only after the step succeeds.
    /// # Errors
    /// Refuses oversized spans, invalid final suffixes, insufficient budgets or staging allocation failure.
    pub fn step(
        &mut self,
        input: &[u8],
        capacity: u32,
        final_input: bool,
    ) -> Result<(i32, [u8; WRITE_RECEIPT_BYTES], &[u8]), i32> {
        write_span(&mut self.staging, input.len(), capacity, |output| {
            let step = self.writer.step(input, output, final_input).map_err(encode_status)?;
            Ok((step, self.writer.progress()))
        })
    }
}

/// Transactional foreign steps over a bounded native threaded writer.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[derive(Debug)]
pub struct StreamingParallelEncoder {
    writer: super::ParallelFrameEncoder,
    staging: Vec<u8>,
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
impl StreamingParallelEncoder {
    /// Open an incremental writer with the same flags and limits as the sequential binding.
    /// # Errors
    /// Refuses invalid format options, limits, and worker counts outside one to four.
    pub fn new(
        input: u32,
        output: u32,
        block_bytes: u32,
        blocks: u32,
        flags: u32,
        size: u32,
        workers: u32,
    ) -> Result<Self, i32> {
        Self::with_dictionary(
            input,
            output,
            block_bytes,
            blocks,
            flags,
            size,
            workers,
            EncodeDictionary { id: None, bytes: &[] },
        )
    }

    /// Open a threaded writer that shares one owned preset across its independent block lanes.
    /// # Errors
    /// Refuses invalid flags, limits, worker counts and failed preset allocation.
    #[allow(clippy::too_many_arguments)]
    pub fn with_dictionary(
        input: u32,
        output: u32,
        block_bytes: u32,
        blocks: u32,
        flags: u32,
        size: u32,
        workers: u32,
        dictionary: EncodeDictionary<'_>,
    ) -> Result<Self, i32> {
        let (options, linked) = writer_options(block_bytes, flags, size)?;
        let limits = EncodeLimits {
            input_bytes: input as usize,
            output_bytes: output as usize,
            blocks: blocks as usize,
        };
        let writer = if linked {
            super::ParallelFrameEncoder::linked(options, limits, workers as usize, dictionary)
        } else {
            super::ParallelFrameEncoder::with_dictionary(options, limits, workers as usize, dictionary)
        }
        .map_err(parallel_encode_status)?;
        Ok(Self {
            writer,
            staging: Vec::new(),
        })
    }

    /// Advance a single bounded step. The workers have joined before a receipt or output is exposed.
    /// # Errors
    /// Refuses invalid spans, limits, final input and failed workers.
    pub fn step(
        &mut self,
        input: &[u8],
        capacity: u32,
        final_input: bool,
    ) -> Result<(i32, [u8; WRITE_RECEIPT_BYTES], &[u8]), i32> {
        write_span(&mut self.staging, input.len(), capacity, |output| {
            let step = self
                .writer
                .step(input, output, final_input)
                .map_err(parallel_encode_status)?;
            Ok((step, self.writer.progress()))
        })
    }
}

fn write_span(
    staging: &mut Vec<u8>,
    length: usize,
    capacity: u32,
    encode: impl FnOnce(&mut [u8]) -> Result<(super::EncodeStep, super::EncodeProgress), i32>,
) -> Result<(i32, [u8; WRITE_RECEIPT_BYTES], &[u8]), i32> {
    admit(staging, length, capacity as usize)?;
    let (step, work) = encode(&mut staging[..capacity as usize])?;
    Ok((
        span_status(step.status),
        write_receipt(step, work),
        &staging[..step.written],
    ))
}

/// Validate numeric writer options before the host allocates a buffered destination.
/// # Errors
/// Refuses unknown flags, invalid block sizes, and a nonzero size without its flag.
pub fn admit_writer_options(block_bytes: u32, flags: u32, size: u32) -> Result<(), i32> {
    writer_options(block_bytes, flags, size).map(|_| ())
}

fn writer_options(block_bytes: u32, flags: u32, size: u32) -> Result<(EncodeOptions, bool), i32> {
    if flags & !(15 | 32) != 0
        || (flags & 8 == 0 && size != 0)
        || ![65536, 262144, 1048576, 4194304].contains(&block_bytes)
    {
        return Err(-2);
    }
    let options = EncodeOptions {
        block_bytes: block_bytes as usize,
        strategy: if flags & 1 == 0 {
            EncodeStrategy::Stored
        } else {
            EncodeStrategy::Fast
        },
        block_checksum: flags & 2 != 0,
        content_checksum: flags & 4 != 0,
        content_size: (flags & 8 != 0).then_some(size as usize),
    };
    Ok((options, flags & 32 != 0))
}

fn write_receipt(step: super::EncodeStep, work: super::EncodeProgress) -> [u8; WRITE_RECEIPT_BYTES] {
    let words = [
        step.read as u32,
        step.written as u32,
        work.input_bytes as u32,
        work.output_bytes as u32,
        work.compressed_blocks as u32,
        work.stored_blocks as u32,
    ];
    let mut receipt = [0; WRITE_RECEIPT_BYTES];
    for (chunk, word) in receipt.chunks_exact_mut(4).zip(words) {
        chunk.copy_from_slice(&word.to_le_bytes());
    }
    receipt
}

/// Write one complete frame without a preset for the C and Node-API adapters.
/// # Errors
/// Refuses invalid descriptor values, insufficient output, and failed workers. A failed call
/// publishes no receipt, and may leave earlier packets in the destination.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn write_parallel(
    input: &[u8],
    output: &mut [u8],
    block_bytes: u32,
    blocks: u32,
    flags: u32,
    size: u32,
    workers: u32,
) -> Result<([u8; WRITE_RECEIPT_BYTES], usize), i32> {
    admit_writer_options(block_bytes, flags, size)?;
    write_parallel_with_dictionary(input, output, block_bytes, blocks, flags, size, workers, 0, &[])
}

/// Write one complete frame while borrowing preset bytes until the scoped workers join.
///
/// # Errors
/// Refuses invalid writer limits, dictionary metadata, and failed workers.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[allow(clippy::too_many_arguments, reason = "Matches the numeric LZ4 writer ABI")]
pub fn write_parallel_with_dictionary(
    input: &[u8],
    output: &mut [u8],
    block_bytes: u32,
    blocks: u32,
    flags: u32,
    size: u32,
    workers: u32,
    id: u32,
    preset: &[u8],
) -> Result<([u8; WRITE_RECEIPT_BYTES], usize), i32> {
    if u32::try_from(input.len()).is_err() || u32::try_from(output.len()).is_err() {
        return Err(-2);
    }
    let (flags, dictionary) = writer_dictionary(flags, id, preset)?;
    let (options, linked) = writer_options(block_bytes, flags, size)?;
    let limits = EncodeLimits {
        input_bytes: input.len(),
        output_bytes: output.len(),
        blocks: blocks as usize,
    };
    let work = if linked {
        super::encode_frame_parallel_linked(input, output, options, limits, workers as usize, dictionary)
    } else {
        super::encode_frame_parallel_with_dictionary(input, output, options, limits, workers as usize, dictionary)
    }
    .map_err(parallel_encode_status)?;
    Ok(buffered_write_receipt(input.len(), work))
}

/// Encode one legacy frame with scoped native workers.
/// # Errors
/// Refuses invalid spans, exceeded limits, and failed workers without publishing a receipt.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn write_legacy_parallel(
    input: &[u8],
    output: &mut [u8],
    blocks: u32,
    workers: u32,
) -> Result<([u8; WRITE_RECEIPT_BYTES], usize), i32> {
    if u32::try_from(input.len()).is_err() || u32::try_from(output.len()).is_err() {
        return Err(-2);
    }
    let limits = EncodeLimits {
        input_bytes: input.len(),
        output_bytes: output.len(),
        blocks: blocks as usize,
    };
    let progress =
        super::encode_legacy_frame_parallel(input, output, limits, workers as usize).map_err(parallel_encode_status)?;
    Ok(buffered_write_receipt(input.len(), progress))
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn buffered_write_receipt(input: usize, work: super::EncodeProgress) -> ([u8; WRITE_RECEIPT_BYTES], usize) {
    let step = super::EncodeStep {
        read: input,
        written: work.output_bytes,
        status: FrameStatus::Done,
    };
    (write_receipt(step, work), step.written)
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn parallel_encode_status(error: super::ParallelEncodeError) -> i32 {
    match error {
        super::ParallelEncodeError::Frame(error) => encode_status(error),
        super::ParallelEncodeError::WorkerCount => -2,
        super::ParallelEncodeError::Worker => -14,
    }
}

fn encode_status(error: EncodeError) -> i32 {
    match error {
        EncodeError::BlockSize => -2,
        EncodeError::InputLimit | EncodeError::OutputLimit | EncodeError::BlockLimit | EncodeError::Scratch => -10,
        EncodeError::ContentSize | EncodeError::FinalInput | EncodeError::Failed => -11,
    }
}

fn span_status(status: FrameStatus) -> i32 {
    match status {
        FrameStatus::Input => 0,
        FrameStatus::Output => 1,
        FrameStatus::Done => 2,
    }
}

/// Eight u32s recording the two span prefixes, decoded work, blocks, and verified descriptor.
/// Flags 0 through 4 are header-present, independent, block checksum, content checksum and size-present.
fn receipt(step: FrameStep, progress: FrameProgress) -> [u8; RECEIPT_BYTES] {
    let (flags, block_bytes, content_size) = progress.header.map_or((0, 0, 0), |header| {
        let flags = 1
            | (u32::from(header.independent) << 1)
            | (u32::from(header.block_checksum) << 2)
            | (u32::from(header.content_checksum) << 3)
            | (u32::from(header.content_size.is_some()) << 4);
        (
            flags,
            header.block_bytes as u32,
            header.content_size.unwrap_or(0) as u32,
        )
    });
    // The constructor admits u32 cumulative limits and each individual span is limited to 64 KiB.
    let words = [
        step.read as u32,
        step.written as u32,
        progress.decoded_bytes as u32,
        progress.blocks as u32,
        progress.verified_blocks as u32,
        flags,
        block_bytes,
        content_size,
    ];
    let mut bytes = [0; RECEIPT_BYTES];
    for (chunk, word) in bytes.chunks_exact_mut(4).zip(words) {
        chunk.copy_from_slice(&word.to_le_bytes());
    }
    bytes
}

/// Distinguish block faults from frame integrity, admission, and unsupported profiles.
fn status(error: FrameError) -> i32 {
    match error {
        FrameError::Budget | FrameError::Scratch => -10,
        FrameError::Header
        | FrameError::BlockSize
        | FrameError::ContentSize
        | FrameError::Truncated
        | FrameError::FinalInput
        | FrameError::Failed => -11,
        FrameError::HeaderChecksum | FrameError::BlockChecksum | FrameError::ContentChecksum => -12,
        FrameError::Magic | FrameError::Dictionary | FrameError::Trailing => -13,
        FrameError::Block(error) => ERROR_BASE - i32::from(error as u8),
    }
}

/// Maximum output allocation made by a managed buffered frame adapter.
pub const MAX_BUFFERED_OUTPUT: u32 = 64 * 1024 * 1024;

/// Decode one complete frame for the C and Node-API adapters. A refused call publishes no receipt.
/// # Errors
/// Refuses invalid limits, failed workers and ordinary frame errors.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn read_parallel(
    input: &[u8],
    output: &mut [u8],
    block_bytes: u32,
    blocks: u32,
    workers: u32,
) -> Result<([u8; RECEIPT_BYTES], usize), i32> {
    read_buffered_frame(input, output, block_bytes, blocks, workers, false)
}

/// Decode one complete legacy frame. A refused call publishes no receipt.
/// # Errors
/// Refuses invalid limits, failed workers, and ordinary legacy frame errors.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn read_legacy_parallel(
    input: &[u8],
    output: &mut [u8],
    block_bytes: u32,
    blocks: u32,
    workers: u32,
) -> Result<([u8; RECEIPT_BYTES], usize), i32> {
    read_buffered_frame(input, output, block_bytes, blocks, workers, true)
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
fn read_buffered_frame(
    input: &[u8],
    output: &mut [u8],
    block_bytes: u32,
    blocks: u32,
    workers: u32,
    legacy: bool,
) -> Result<([u8; RECEIPT_BYTES], usize), i32> {
    use super::{ParallelFrameError, decode_frame_parallel, decode_legacy_frame_parallel};
    let maximum = if legacy {
        LEGACY_BLOCK_BYTES
    } else {
        super::MAX_BLOCK_BYTES
    };
    if !(1..=maximum).contains(&(block_bytes as usize))
        || u32::try_from(input.len()).is_err()
        || u32::try_from(output.len()).is_err()
    {
        return Err(-2);
    }
    let limits = FrameLimits {
        input_bytes: input.len(),
        decoded_bytes: output.len(),
        block_bytes: block_bytes as usize,
        blocks: blocks as usize,
    };
    let read = if legacy {
        decode_legacy_frame_parallel
    } else {
        decode_frame_parallel
    };
    let progress = read(input, output, limits, workers as usize).map_err(|error| match error {
        ParallelFrameError::Frame(error) => status(error),
        ParallelFrameError::WorkerCount => -2,
        ParallelFrameError::Worker => -14,
    })?;
    let written = progress.decoded_bytes;
    let step = FrameStep {
        read: input.len(),
        written,
        status: FrameStatus::Done,
    };
    Ok((receipt(step, progress), written))
}
