//! One LZ4 frame over bounded input and output spans.

use super::{LEGACY_BLOCK_BYTES, LEGACY_MAGIC, LEGACY_PACKED_MAXIMUM, Lz4Error, XxHash32, sequences, xxh32};

pub(super) const MAGIC: [u8; 4] = 0x184d_2204u32.to_le_bytes();
const WINDOW: usize = 65536;

pub(super) const fn is_skippable_magic(magic: u32) -> bool {
    magic >> 4 == 0x0184_d2a5
}

/// Admission for one LZ4 frame. Input and decoded budgets cover the whole frame.
#[derive(Clone, Copy, Debug)]
pub struct FrameLimits {
    /// Maximum compressed bytes, including framing.
    pub input_bytes: usize,
    /// Maximum decoded bytes, including bytes waiting to be drained.
    pub decoded_bytes: usize,
    /// Maximum declared modern block size, or maximum measured legacy block size.
    pub block_bytes: usize,
    /// Maximum number of data blocks, including empty stored blocks.
    pub blocks: usize,
}

/// The verified frame descriptor.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameHeader {
    /// Each independent block starts without earlier block history.
    pub independent: bool,
    /// Declared maximum decoded block size in bytes.
    pub block_bytes: usize,
    /// An XXH32 checksum follows each encoded block.
    pub block_checksum: bool,
    /// An XXH32 checksum over plaintext follows the end marker.
    pub content_checksum: bool,
    /// Optional exact decoded content length.
    pub content_size: Option<u64>,
    /// Optional external dictionary identifier. Zero is a valid ID.
    pub dictionary_id: Option<u32>,
}

/// Accumulated frame facts while the stream is open or successfully closed.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct FrameProgress {
    /// Descriptor after its checksum and initial history have been accepted.
    pub header: Option<FrameHeader>,
    /// Bytes consumed from the input spans, including framing.
    pub input_bytes: usize,
    /// Bytes of plaintext decoded, some of which may still be pending output.
    pub decoded_bytes: usize,
    /// Successfully decoded data blocks.
    pub blocks: usize,
    /// Successfully decoded blocks whose encoded checksum passed.
    pub verified_blocks: usize,
}

/// A refusal or failure from the single-frame reader.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FrameError {
    /// The supplied magic denotes another format or an unsupported LZ4 frame profile.
    Magic,
    /// The frame version, reserved bits or block-size code is invalid.
    Header,
    /// The frame descriptor checksum did not match.
    HeaderChecksum,
    /// The frame names a dictionary the caller did not supply.
    Dictionary,
    /// A data block exceeds the size declared in the verified descriptor.
    BlockSize,
    /// An encoded data block checksum did not match.
    BlockChecksum,
    /// Compressed sequences violated the standalone LZ4 block contract.
    Block(Lz4Error),
    /// The full plaintext checksum did not match.
    ContentChecksum,
    /// The decoded extent disagrees with the exact content size.
    ContentSize,
    /// More bytes follow the verified frame.
    Trailing,
    /// The final span ended before the frame closed.
    Truncated,
    /// The caller changed the remaining length or flag of a previously offered final span.
    FinalInput,
    /// An input, output, block size or block count limit refused the extent.
    Budget,
    /// Caller-owned scratch or an owned allocation could not hold a required span.
    Scratch,
    /// This decoder is terminal after an earlier error.
    Failed,
}

/// Why a successful step stopped.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FrameStatus {
    /// The supplied input was consumed. Supply more bytes or confirm EOF.
    Input,
    /// The output span filled. Resubmit only the unconsumed input.
    Output,
    /// Physical EOF and the complete frame footer have been processed.
    Done,
}

/// Progress through the caller's two spans.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameStep {
    /// Consumed input prefix.
    pub read: usize,
    /// Written plaintext prefix.
    pub written: usize,
    /// Whether to provide input, output, or acknowledge completion.
    pub status: FrameStatus,
}

/// A bounded step that can ask the caller to admit the next block's decoded bytes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameOffer {
    /// Span progress made before the pause. A pause can leave input unconsumed.
    pub step: FrameStep,
    /// Exact decoded size of the pending block, including zero for an empty data block.
    pub admission: Option<usize>,
    /// A deferred dictionary selection for the verified descriptor.
    pub dictionary: Option<DictionaryRequest>,
}

/// A verified frame descriptor waiting for its caller to choose initial history.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DictionaryRequest {
    /// The requested ID, including zero. An untagged frame has no ID.
    pub id: Option<u32>,
}

/// Resolve in-process, or stop at the descriptor so the host can supply the preset.
pub(super) enum DictionaryMode<'call, 'd> {
    Resolve(&'call mut DictionaryResolver<'call, 'd>),
    Ask,
}

#[derive(Clone, Copy)]
/// Decoded-block admission granted by a caller or enforced inside a buffered decoder.
pub(super) enum Permit {
    Automatic,
    Governed(Option<usize>),
}

#[derive(Debug)]
/// Scratch storage either owned by the decoder or borrowed for its lifetime.
pub(super) enum Buffer<'a, T = u8> {
    Borrowed(&'a mut [T]),
    #[cfg(feature = "alloc")]
    Owned(alloc::vec::Vec<T>),
}

impl<T: Copy + Default> Buffer<'_, T> {
    /// Admit capacity before writing an extent. Owned scratch only grows to a used size.
    pub(super) fn reserve(&mut self, length: usize) -> Result<(), FrameError> {
        match self {
            Self::Borrowed(bytes) if bytes.len() < length => Err(FrameError::Scratch),
            Self::Borrowed(_) => Ok(()),
            #[cfg(feature = "alloc")]
            Self::Owned(bytes) => {
                if length > bytes.len() {
                    bytes
                        .try_reserve_exact(length - bytes.len())
                        .map_err(|_| FrameError::Scratch)?;
                    bytes.resize(length, T::default());
                }
                Ok(())
            }
        }
    }

    pub(super) fn view(&self) -> &[T] {
        match self {
            Self::Borrowed(bytes) => bytes,
            #[cfg(feature = "alloc")]
            Self::Owned(bytes) => bytes,
        }
    }

    pub(super) fn view_mut(&mut self) -> &mut [T] {
        match self {
            Self::Borrowed(bytes) => bytes,
            #[cfg(feature = "alloc")]
            Self::Owned(bytes) => bytes,
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Phase {
    Magic,
    Flags,
    Descriptor(usize),
    Preset(FrameHeader),
    BlockSize,
    Payload { stored: bool, length: usize },
    BlockChecksum { stored: bool, length: usize },
    Admission { stored: bool, length: usize, size: usize },
    Drain { stored: bool, length: usize },
    ContentChecksum,
    End,
}

/// A single-frame reader with bounded staging and a 64 KiB history window.
///
/// Output is provisional until FrameStatus::Done. A failure is terminal and a failed step's
/// output span is scratch. Use a sequence reader for concatenated frames and a dictionary resolver
/// for frames that name external history.
#[derive(Debug)]
pub struct FrameDecoder<'a> {
    limits: FrameLimits,
    progress: FrameProgress,
    phase: Phase,
    field: [u8; 19],
    filled: usize,
    emitted: usize,
    history_length: usize,
    final_remaining: Option<usize>,
    failed: bool,
    member: bool,
    legacy: bool,
    next_magic: Option<u32>,
    content: XxHash32,
    encoded: Buffer<'a>,
    decoded: Buffer<'a>,
    history: Buffer<'a>,
}

impl<'a> FrameDecoder<'a> {
    /// Borrow disjoint working spans. Smaller scratch succeeds if the frame fits it.
    ///
    /// For arbitrary frames within the limits, provide block_bytes for each block buffer and
    /// 64 KiB for linked history or an external dictionary. Independent blocks reuse the same preset. Stored blocks
    /// drain directly from encoded scratch.
    pub fn new(limits: FrameLimits, encoded: &'a mut [u8], decoded: &'a mut [u8], history: &'a mut [u8]) -> Self {
        Self::with_buffers(
            limits,
            Buffer::Borrowed(encoded),
            Buffer::Borrowed(decoded),
            Buffer::Borrowed(history),
        )
    }

    /// Open one legacy frame using caller scratch, with no history span.
    /// For full-size blocks, allow [LEGACY_PACKED_MAXIMUM] encoded bytes and
    /// [LEGACY_BLOCK_BYTES] decoded bytes. Smaller blocks can use smaller spans.
    pub fn new_legacy(limits: FrameLimits, encoded: &'a mut [u8], decoded: &'a mut [u8]) -> Self {
        let mut reader = Self::new(limits, encoded, decoded, &mut []);
        reader.legacy = true;
        reader
    }

    #[cfg(feature = "alloc")]
    pub(super) const fn is_legacy(&self) -> bool {
        self.legacy
    }

    fn with_buffers(limits: FrameLimits, encoded: Buffer<'a>, decoded: Buffer<'a>, history: Buffer<'a>) -> Self {
        Self {
            limits,
            progress: FrameProgress::default(),
            phase: Phase::Magic,
            field: [0; 19],
            filled: 0,
            emitted: 0,
            history_length: 0,
            final_remaining: None,
            failed: false,
            member: false,
            legacy: false,
            next_magic: None,
            content: XxHash32::new(),
            encoded,
            decoded,
            history,
        }
    }

    /// Start after the sequence cursor has verified a new member's four-byte magic.
    pub(super) fn begin_member(&mut self, limits: FrameLimits, legacy: bool) {
        self.limits = limits;
        self.progress = FrameProgress {
            input_bytes: MAGIC.len(),
            ..FrameProgress::default()
        };
        if legacy {
            self.progress.header = Some(legacy_header());
            self.phase = Phase::BlockSize;
            self.filled = 0;
        } else {
            self.phase = Phase::Flags;
            self.field[..MAGIC.len()].copy_from_slice(&MAGIC);
            self.filled = MAGIC.len();
        }
        self.emitted = 0;
        self.history_length = 0;
        self.final_remaining = None;
        self.failed = false;
        self.member = true;
        self.legacy = legacy;
        self.next_magic = None;
        self.content.reset();
    }

    /// Give the sequence the successor's already-consumed magic at an implicit legacy boundary.
    pub(super) fn take_next_magic(&mut self) -> Option<u32> {
        self.next_magic.take()
    }

    /// Observe the verified header and work already completed.
    pub const fn progress(&self) -> FrameProgress {
        self.progress
    }

    /// Consume an input prefix and write an output prefix.
    ///
    /// Set final_input only for a span ending at physical EOF. On output backpressure, preserve
    /// the flag and re-offer the unconsumed suffix before advancing the producer.
    /// # Errors
    /// Any format, work, or scratch failure retires the state and invalidates this step's output.
    pub fn step(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<FrameStep, FrameError> {
        self.step_with_dictionary(input, output, final_input, |_| None)
    }

    /// Read with an external dictionary selected once for each verified modern frame descriptor.
    ///
    /// Receives the declared ID, including zero, or `None` for an untagged frame. The decoder
    /// copies only the final 64 KiB and retains no borrow across calls.
    /// # Errors
    /// In addition to ordinary decode failures, a tagged frame requires a dictionary.
    pub fn step_with_dictionary<'d>(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
        mut resolve: impl FnMut(Option<u32>) -> Option<&'d [u8]>,
    ) -> Result<FrameStep, FrameError> {
        self.advance(
            input,
            output,
            final_input,
            Permit::Automatic,
            DictionaryMode::Resolve(&mut resolve),
        )
        .map(|result| result.step)
    }

    /// Pause after measuring a block and before allocating its decoded space or expanding it.
    ///
    /// On an admission pause, reserve the reported bytes and pass that exact grant on the next call.
    /// Resubmit the unconsumed suffix and preserve the final flag as for output backpressure.
    /// With no grant, a pending admission is reported again.
    /// # Errors
    /// Refuses a grant that does not match the pending block, or any ordinary frame failure.
    pub fn offer(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
        grant: Option<usize>,
    ) -> Result<FrameOffer, FrameError> {
        self.offer_with_dictionary(input, output, final_input, grant, |_| None)
    }

    /// Select external history and pause for exact block admission, as in [Self::offer].
    /// # Errors
    /// Refuses a wrong grant, a missing tagged dictionary or any ordinary decode failure.
    pub fn offer_with_dictionary<'d>(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
        grant: Option<usize>,
        mut resolve: impl FnMut(Option<u32>) -> Option<&'d [u8]>,
    ) -> Result<FrameOffer, FrameError> {
        self.advance(
            input,
            output,
            final_input,
            Permit::Governed(grant),
            DictionaryMode::Resolve(&mut resolve),
        )
    }

    /// Read governed spans and pause after verifying each descriptor, before decoding its blocks.
    ///
    /// Use [Self::provide_dictionary] to resume a dictionary request, then re-offer the
    /// unconsumed input with the original final flag. Block admission still requires an exact grant.
    /// # Errors
    /// Refuses invalid framing, exceeded limits and mismatched grants.
    pub fn offer_dictionary_request(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
        grant: Option<usize>,
    ) -> Result<FrameOffer, FrameError> {
        self.advance(input, output, final_input, Permit::Governed(grant), DictionaryMode::Ask)
    }

    pub(super) fn advance<'d>(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
        permit: Permit,
        dictionary: DictionaryMode<'_, 'd>,
    ) -> Result<FrameOffer, FrameError> {
        if self.failed {
            return Err(FrameError::Failed);
        }
        let offered = self.limits.input_bytes - self.progress.input_bytes;
        let valid_grant = match permit {
            Permit::Governed(Some(grant)) => matches!(self.phase, Phase::Admission { size, .. } if grant == size),
            _ => true,
        };
        let result = if !valid_grant {
            Err(FrameError::Budget)
        } else if self
            .final_remaining
            .is_some_and(|length| !final_input || length != input.len())
        {
            Err(FrameError::FinalInput)
        } else if input.len() > offered {
            Err(FrameError::Budget)
        } else {
            self.drive(input, output, final_input, permit, dictionary)
        };
        match result {
            Ok(result)
                if final_input
                    && result.admission.is_none()
                    && result.dictionary.is_none()
                    && result.step.status == FrameStatus::Input =>
            {
                self.failed = true;
                Err(FrameError::Truncated)
            }
            Ok(result) => {
                self.progress.input_bytes += result.step.read;
                if final_input {
                    self.final_remaining = Some(input.len() - result.step.read);
                }
                Ok(result)
            }
            Err(error) => {
                self.failed = true;
                Err(error)
            }
        }
    }

    fn drive<'d>(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
        mut permit: Permit,
        mut dictionary: DictionaryMode<'_, 'd>,
    ) -> Result<FrameOffer, FrameError> {
        let mut read = 0;
        let mut admission = None;
        let mut request = None;
        let mut written = 0;
        let status = loop {
            match self.phase {
                Phase::Magic => {
                    if !fill(&mut self.field[..4], input, &mut read, &mut self.filled) {
                        break FrameStatus::Input;
                    }
                    let magic = if self.legacy { LEGACY_MAGIC } else { MAGIC };
                    if self.field[..4] != magic {
                        return Err(FrameError::Magic);
                    }
                    if self.legacy {
                        self.progress.header = Some(legacy_header());
                        self.filled = 0;
                        self.phase = Phase::BlockSize;
                    } else {
                        self.phase = Phase::Flags;
                    }
                }
                Phase::Flags => {
                    if !fill(&mut self.field[..6], input, &mut read, &mut self.filled) {
                        break FrameStatus::Input;
                    }
                    let length = descriptor_length(self.field[4], self.field[5], self.limits.block_bytes)?;
                    self.phase = Phase::Descriptor(length);
                }
                Phase::Descriptor(length) => {
                    if !fill(&mut self.field[..length], input, &mut read, &mut self.filled) {
                        break FrameStatus::Input;
                    }
                    let header = descriptor(&self.field[..length], self.limits.decoded_bytes)?;
                    self.phase = Phase::Preset(header);
                }
                Phase::Preset(header) => match &mut dictionary {
                    DictionaryMode::Resolve(resolve) => self.install_preset(header, resolve(header.dictionary_id))?,
                    DictionaryMode::Ask => {
                        request = Some(DictionaryRequest {
                            id: header.dictionary_id,
                        });
                        break FrameStatus::Input;
                    }
                },
                Phase::BlockSize => {
                    if self.legacy && final_input && read == input.len() && self.filled == 0 {
                        self.phase = Phase::End;
                        continue;
                    }
                    if !fill(&mut self.field[..4], input, &mut read, &mut self.filled) {
                        break FrameStatus::Input;
                    }
                    self.filled = 0;
                    let word = self.word();
                    if self.member
                        && self.legacy
                        && (word == u32::from_le_bytes(MAGIC)
                            || word == u32::from_le_bytes(LEGACY_MAGIC)
                            || is_skippable_magic(word))
                    {
                        self.next_magic = Some(word);
                        self.phase = Phase::End;
                        continue;
                    }
                    self.block_size(read)?;
                }
                Phase::Payload { stored, length } => {
                    if !fill(
                        &mut self.encoded.view_mut()[..length],
                        input,
                        &mut read,
                        &mut self.filled,
                    ) {
                        break FrameStatus::Input;
                    }
                    self.filled = 0;
                    if self.header().block_checksum {
                        self.phase = Phase::BlockChecksum { stored, length };
                    } else {
                        self.measure(stored, length)?;
                    }
                }
                Phase::BlockChecksum { stored, length } => {
                    if !fill(&mut self.field[..4], input, &mut read, &mut self.filled) {
                        break FrameStatus::Input;
                    }
                    if self.word() != xxh32(&self.encoded.view()[..length]) {
                        return Err(FrameError::BlockChecksum);
                    }
                    self.filled = 0;
                    self.measure(stored, length)?;
                }
                Phase::Admission { stored, length, size } => {
                    if let Permit::Governed(grant) = &mut permit
                        && grant.take().is_none()
                    {
                        admission = Some(size);
                        break FrameStatus::Input;
                    }
                    self.expand(stored, length, size)?;
                }
                Phase::Drain { stored, length } => {
                    let block = if stored {
                        self.encoded.view()
                    } else {
                        self.decoded.view()
                    };
                    let count = (length - self.emitted).min(output.len() - written);
                    output[written..written + count].copy_from_slice(&block[self.emitted..self.emitted + count]);
                    self.emitted += count;
                    written += count;
                    if self.emitted < length {
                        break FrameStatus::Output;
                    }
                    self.emitted = 0;
                    self.phase = Phase::BlockSize;
                }
                Phase::ContentChecksum => {
                    if !fill(&mut self.field[..4], input, &mut read, &mut self.filled) {
                        break FrameStatus::Input;
                    }
                    if self.word() != self.content.digest() {
                        return Err(FrameError::ContentChecksum);
                    }
                    self.check_size()?;
                    self.phase = Phase::End;
                }
                Phase::End => {
                    if self.member {
                        break FrameStatus::Done;
                    }
                    if read != input.len() {
                        return Err(FrameError::Trailing);
                    }
                    break if final_input {
                        FrameStatus::Done
                    } else {
                        FrameStatus::Input
                    };
                }
            }
        };
        Ok(FrameOffer {
            step: FrameStep { read, written, status },
            admission,
            dictionary: request,
        })
    }

    /// Accept a deferred selection and copy its history before returning to the caller.
    /// A missing named preset fails the reader. A call outside a dictionary pause is refused.
    /// # Errors
    /// Returns a frame error if no preset is pending or it cannot be installed.
    pub fn provide_dictionary(&mut self, bytes: Option<&[u8]>) -> Result<(), FrameError> {
        if self.failed {
            return Err(FrameError::Failed);
        }
        let Phase::Preset(header) = self.phase else {
            return Err(FrameError::Budget);
        };
        let result = self.install_preset(header, bytes);
        self.failed = result.is_err();
        result
    }

    fn install_preset(&mut self, header: FrameHeader, selected: Option<&[u8]>) -> Result<(), FrameError> {
        let preset = preset_bytes(header, selected)?;
        self.history.reserve(preset.len())?;
        self.history.view_mut()[..preset.len()].copy_from_slice(preset);
        self.history_length = preset.len();
        self.progress.header = Some(header);
        self.filled = 0;
        self.phase = Phase::BlockSize;
        Ok(())
    }

    fn word(&self) -> u32 {
        u32::from_le_bytes(self.field[..4].try_into().expect("complete LZ4 word"))
    }

    fn header(&self) -> FrameHeader {
        self.progress.header.expect("verified LZ4 descriptor")
    }

    /// Check the encoded extent before allocating block storage.
    fn block_size(&mut self, read: usize) -> Result<(), FrameError> {
        let encoded = self.word();
        let header = self.header();
        if encoded == 0 {
            if header.content_checksum {
                self.phase = Phase::ContentChecksum;
            } else {
                self.check_size()?;
                self.phase = Phase::End;
            }
            return Ok(());
        }
        let remaining = self.limits.input_bytes - self.progress.input_bytes - read;
        if self.legacy {
            let length = legacy_block_length(
                encoded,
                self.progress.decoded_bytes,
                self.progress.blocks,
                self.limits,
                remaining,
            )?;
            self.encoded.reserve(length)?;
            self.phase = Phase::Payload { stored: false, length };
            return Ok(());
        }
        let length = block_length(encoded, header, self.progress.blocks, self.limits.blocks, remaining)?;
        self.encoded.reserve(length)?;
        self.phase = Phase::Payload {
            stored: encoded >> 31 != 0,
            length,
        };
        Ok(())
    }

    fn check_size(&self) -> Result<(), FrameError> {
        check_size(self.header(), self.progress.decoded_bytes)
    }

    /// Validate the block and decoded extent before requesting an aggregate grant.
    fn measure(&mut self, stored: bool, length: usize) -> Result<(), FrameError> {
        let header = self.header();
        let input = &self.encoded.view()[..length];
        let size = if stored {
            length
        } else {
            sequences(input, self.history_length, header.block_bytes, None).map_err(FrameError::Block)?
        };
        if self.legacy {
            admit_legacy_block(size, self.limits.block_bytes)?;
        }
        admit_decoded(header, self.progress.decoded_bytes, self.limits.decoded_bytes, size)?;
        self.phase = Phase::Admission { stored, length, size };
        Ok(())
    }

    /// Expand only after the local limits and any caller-owned aggregate budget admit the block.
    fn expand(&mut self, stored: bool, length: usize, size: usize) -> Result<(), FrameError> {
        let header = self.header();
        let input = &self.encoded.view()[..length];
        let block = if stored {
            input
        } else {
            self.decoded.reserve(size)?;
            let out = &mut self.decoded.view_mut()[..size];
            let history = &self.history.view()[..self.history_length];
            sequences(input, history.len(), size, Some((out, history))).map_err(FrameError::Block)?;
            out
        };
        if header.content_checksum {
            self.content.update(block);
        }
        if !header.independent && !block.is_empty() {
            let tail = block.len().min(WINDOW);
            let prior = self.history_length.min(WINDOW - tail);
            let next = prior + tail;
            self.history.reserve(next)?;
            let history = self.history.view_mut();
            history.copy_within(self.history_length - prior..self.history_length, 0);
            history[prior..next].copy_from_slice(&block[block.len() - tail..]);
            self.history_length = next;
        }
        self.progress.blocks += 1;
        self.progress.verified_blocks += usize::from(header.block_checksum);
        self.progress.decoded_bytes += size;
        self.phase = Phase::Drain { stored, length: size };
        Ok(())
    }
}

/// Metadata implied by the legacy magic instead of an on-wire descriptor.
pub(super) const fn legacy_header() -> FrameHeader {
    FrameHeader {
        independent: true,
        block_bytes: LEGACY_BLOCK_BYTES,
        block_checksum: false,
        content_checksum: false,
        content_size: None,
        dictionary_id: None,
    }
}

/// A short block can only be final. All preceding plaintext must fill exact legacy blocks.
pub(super) fn legacy_block_length(
    encoded: u32,
    decoded: usize,
    blocks: usize,
    limits: FrameLimits,
    remaining: usize,
) -> Result<usize, FrameError> {
    let length = encoded as usize;
    if length > LEGACY_PACKED_MAXIMUM || decoded % LEGACY_BLOCK_BYTES != 0 {
        return Err(FrameError::BlockSize);
    }
    if length > remaining || blocks >= limits.blocks {
        return Err(FrameError::Budget);
    }
    Ok(length)
}

pub(super) fn admit_legacy_block(size: usize, maximum: usize) -> Result<(), FrameError> {
    if size == 0 {
        return Err(FrameError::BlockSize);
    }
    if size > maximum {
        return Err(FrameError::Budget);
    }
    Ok(())
}

#[cfg(feature = "alloc")]
impl FrameDecoder<'static> {
    /// Own the staging spans. Allocate only as admitted frame data needs them.
    pub fn owned(limits: FrameLimits) -> Self {
        Self::with_buffers(
            limits,
            Buffer::Owned(Default::default()),
            Buffer::Owned(Default::default()),
            Buffer::Owned(Default::default()),
        )
    }

    /// Open one legacy frame with lazily allocated staging.
    pub fn owned_legacy(limits: FrameLimits) -> Self {
        let mut reader = Self::owned(limits);
        reader.legacy = true;
        reader
    }

    pub(super) fn copy_owned(&self) -> Self {
        Self {
            limits: self.limits,
            progress: self.progress,
            phase: self.phase,
            field: self.field,
            filled: self.filled,
            emitted: self.emitted,
            history_length: self.history_length,
            final_remaining: self.final_remaining,
            failed: self.failed,
            member: self.member,
            legacy: self.legacy,
            next_magic: self.next_magic,
            content: self.content.clone(),
            encoded: Buffer::Owned(self.encoded.view().to_vec()),
            decoded: Buffer::Owned(self.decoded.view().to_vec()),
            history: Buffer::Owned(self.history.view().to_vec()),
        }
    }
}

/// Check fixed flags before any reader interprets optional descriptor fields.
pub(super) fn descriptor_length(flags: u8, sizes: u8, maximum: usize) -> Result<usize, FrameError> {
    let code = sizes >> 4;
    if flags >> 6 != 1 || flags & 2 != 0 || sizes & 0x8f != 0 || !(4..=7).contains(&code) {
        return Err(FrameError::Header);
    }
    if (1usize << (8 + 2 * code)) > maximum {
        return Err(FrameError::Budget);
    }
    Ok(7 + usize::from(flags & 8 != 0) * 8 + usize::from(flags & 1 != 0) * 4)
}

/// Parse a complete descriptor whose fixed flags admitted its length.
pub(super) fn descriptor(bytes: &[u8], decoded_limit: usize) -> Result<FrameHeader, FrameError> {
    let length = bytes.len();
    if bytes[length - 1] != (xxh32(&bytes[4..length - 1]) >> 8) as u8 {
        return Err(FrameError::HeaderChecksum);
    }
    let flags = bytes[4];
    let content_size =
        (flags & 8 != 0).then(|| u64::from_le_bytes(bytes[6..14].try_into().expect("complete LZ4 content size")));
    if content_size.is_some_and(|size| size > decoded_limit as u64) {
        return Err(FrameError::Budget);
    }
    Ok(FrameHeader {
        independent: flags & 32 != 0,
        block_checksum: flags & 16 != 0,
        content_checksum: flags & 4 != 0,
        block_bytes: 1usize << (8 + 2 * (bytes[5] >> 4)),
        content_size,
        dictionary_id: (flags & 1 != 0).then(|| {
            u32::from_le_bytes(
                bytes[length - 5..length - 1]
                    .try_into()
                    .expect("complete LZ4 dictionary ID"),
            )
        }),
    })
}

/// Source of per-frame preset history. The decoder takes a snapshot before returning to its caller.
pub(super) type DictionaryResolver<'call, 'd> = dyn FnMut(Option<u32>) -> Option<&'d [u8]> + 'call;

/// Select the suffix that fits in the LZ4 history window after the descriptor is validated.
pub(super) fn preset_bytes(header: FrameHeader, selected: Option<&[u8]>) -> Result<&[u8], FrameError> {
    match selected {
        Some(bytes) => Ok(&bytes[bytes.len().saturating_sub(WINDOW)..]),
        None if header.dictionary_id.is_none() => Ok(&[]),
        None => Err(FrameError::Dictionary),
    }
}

/// Admit encoded block bytes and the optional checksum, after excluding the end marker.
pub(super) fn block_length(
    encoded: u32,
    header: FrameHeader,
    blocks: usize,
    limit: usize,
    remaining: usize,
) -> Result<usize, FrameError> {
    if blocks >= limit {
        return Err(FrameError::Budget);
    }
    let length = (encoded & 0x7fff_ffff) as usize;
    if length > header.block_bytes {
        return Err(FrameError::BlockSize);
    }
    if length + usize::from(header.block_checksum) * 4 > remaining {
        return Err(FrameError::Budget);
    }
    Ok(length)
}

/// Check cumulative plaintext before work or destination allocation.
pub(super) fn admit_decoded(header: FrameHeader, decoded: usize, limit: usize, size: usize) -> Result<(), FrameError> {
    if header
        .content_size
        .is_some_and(|declared| size as u64 > declared - decoded as u64)
    {
        return Err(FrameError::ContentSize);
    }
    if size > limit - decoded {
        return Err(FrameError::Budget);
    }
    Ok(())
}

pub(super) fn check_size(header: FrameHeader, decoded: usize) -> Result<(), FrameError> {
    if header.content_size.is_some_and(|size| size != decoded as u64) {
        return Err(FrameError::ContentSize);
    }
    Ok(())
}

/// Fill one bounded field or block without borrowing the input span across calls.
fn fill(destination: &mut [u8], input: &[u8], read: &mut usize, filled: &mut usize) -> bool {
    let count = (destination.len() - *filled).min(input.len() - *read);
    destination[*filled..*filled + count].copy_from_slice(&input[*read..*read + count]);
    *filled += count;
    *read += count;
    *filled == destination.len()
}

#[cfg(test)]
pub(super) mod tests;
