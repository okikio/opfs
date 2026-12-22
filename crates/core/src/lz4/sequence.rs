//! Exact physical EOF for a bounded sequence of LZ4 frames and skippable records.

use super::frame::{DictionaryMode, MAGIC, Permit, is_skippable_magic};
use super::{FrameDecoder, FrameError, FrameLimits, FrameOffer, FrameStatus, FrameStep, LEGACY_MAGIC};

/// Cumulative policy for successive frames.
#[derive(Clone, Copy, Debug)]
pub struct SequenceLimits {
    /// Source, plaintext and block limits cover the whole sequence. The block extent cap applies to each member.
    pub work: FrameLimits,
    /// Maximum number of modern, skippable and admitted legacy members combined.
    pub frames: usize,
}

/// Work and verified boundaries after a successful span. Frame counts describe complete members.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct SequenceProgress {
    /// Consumed bytes, including framing and skipped payloads.
    pub input_bytes: usize,
    /// Decoded bytes, including plaintext waiting to drain.
    pub decoded_bytes: usize,
    /// Decoded blocks.
    pub blocks: usize,
    /// Decoded blocks with a verified encoded checksum.
    pub verified_blocks: usize,
    /// Complete modern frames.
    pub frames: usize,
    /// Complete legacy frames in a mixed sequence.
    pub legacy_frames: usize,
    /// Complete modern frames that carried a verified content checksum.
    pub verified_frames: usize,
    /// Complete skippable frames.
    pub skipped_frames: usize,
    /// Payload bytes of complete skippable frames.
    pub skipped_bytes: usize,
}

#[derive(Clone, Copy, Debug)]
enum Phase {
    Magic,
    SkipSize,
    Skip { length: usize, remaining: usize },
    Member { legacy: bool },
}

/// A pull-driven sequence reader with one reusable frame workspace.
///
/// Skippable payloads are discarded directly from the presented spans. Frame history and checksum
/// state are reset at each member. Any failure retires the sequence and invalidates that call's output.
#[derive(Debug)]
pub struct SequenceDecoder<'a> {
    limits: SequenceLimits,
    progress: SequenceProgress,
    member: FrameDecoder<'a>,
    phase: Phase,
    word: [u8; 4],
    filled: usize,
    final_remaining: Option<usize>,
    failed: bool,
    allow_legacy: bool,
}

impl<'a> SequenceDecoder<'a> {
    /// Borrow the same scratch regions as the single-frame decoder.
    pub fn new(limits: SequenceLimits, encoded: &'a mut [u8], decoded: &'a mut [u8], history: &'a mut [u8]) -> Self {
        Self::open(limits, FrameDecoder::new(limits.work, encoded, decoded, history), false)
    }

    /// Borrow scratch for modern, skippable and legacy members. Allow up to
    /// [super::LEGACY_PACKED_MAXIMUM] encoded bytes when accepting full-size legacy blocks.
    pub fn new_mixed(
        limits: SequenceLimits,
        encoded: &'a mut [u8],
        decoded: &'a mut [u8],
        history: &'a mut [u8],
    ) -> Self {
        Self::open(limits, FrameDecoder::new(limits.work, encoded, decoded, history), true)
    }

    fn open(limits: SequenceLimits, member: FrameDecoder<'a>, allow_legacy: bool) -> Self {
        Self {
            limits,
            progress: SequenceProgress::default(),
            member,
            phase: Phase::Magic,
            word: [0; 4],
            filled: 0,
            final_remaining: None,
            failed: false,
            allow_legacy,
        }
    }

    /// Return aggregate work, including decoded blocks of the currently open member.
    #[must_use]
    pub fn progress(&self) -> SequenceProgress {
        let mut progress = self.progress;
        if matches!(self.phase, Phase::Member { .. }) {
            let member = self.member.progress();
            progress.decoded_bytes += member.decoded_bytes;
            progress.blocks += member.blocks;
            progress.verified_blocks += member.verified_blocks;
        }
        progress
    }

    /// Decode one bounded input and output span. Mark only a span ending at physical EOF as final.
    /// # Errors
    /// Refuses truncated, unsupported or corrupt framing and exceeded work or scratch admission.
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
        .map(|offer| offer.step)
    }

    /// Read spans with an exact grant for each modern block, as with [`FrameDecoder::offer`].
    /// # Errors
    /// Refuses a wrong grant or any frame or sequence failure.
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

    fn advance<'d>(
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
        let result = if self
            .final_remaining
            .is_some_and(|length| !final_input || length != input.len())
        {
            Err(FrameError::FinalInput)
        } else if input.len() > self.limits.work.input_bytes - self.progress.input_bytes
            || (matches!(permit, Permit::Governed(Some(_))) && !matches!(self.phase, Phase::Member { .. }))
        {
            Err(FrameError::Budget)
        } else {
            self.drive(input, output, final_input, permit, dictionary)
        };
        match result {
            Ok(offer) => {
                self.progress.input_bytes += offer.step.read;
                if final_input {
                    self.final_remaining = Some(input.len() - offer.step.read);
                }
                Ok(offer)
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
        let (mut read, mut written, mut admission, mut request) = (0, 0, None, None);
        let status = loop {
            match self.phase {
                Phase::Magic => {
                    let next = self.member.take_next_magic();
                    if next.is_none() && read == input.len() && self.filled == 0 && final_input {
                        break FrameStatus::Done;
                    }
                    if (next.is_some() || read < input.len())
                        && self.progress.frames + self.progress.skipped_frames + self.progress.legacy_frames
                            >= self.limits.frames
                    {
                        return Err(FrameError::Budget);
                    }
                    let Some(magic) = next.or_else(|| self.word(input, &mut read)) else {
                        break FrameStatus::Input;
                    };
                    let legacy = self.allow_legacy && magic == u32::from_le_bytes(LEGACY_MAGIC);
                    if legacy || magic == u32::from_le_bytes(MAGIC) {
                        self.member.begin_member(
                            FrameLimits {
                                input_bytes: self.limits.work.input_bytes - self.progress.input_bytes - read
                                    + MAGIC.len(),
                                decoded_bytes: self.limits.work.decoded_bytes - self.progress.decoded_bytes,
                                blocks: self.limits.work.blocks - self.progress.blocks,
                                block_bytes: self.limits.work.block_bytes,
                            },
                            legacy,
                        );
                        self.phase = Phase::Member { legacy };
                    } else if is_skippable_magic(magic) {
                        self.phase = Phase::SkipSize;
                    } else {
                        return Err(FrameError::Magic);
                    }
                }
                Phase::SkipSize => {
                    let Some(length) = self.word(input, &mut read) else {
                        break FrameStatus::Input;
                    };
                    let length = length as usize;
                    if length > self.limits.work.input_bytes - self.progress.input_bytes - read {
                        return Err(FrameError::Budget);
                    }
                    self.phase = Phase::Skip {
                        length,
                        remaining: length,
                    };
                }
                Phase::Skip { length, remaining } => {
                    let consumed = remaining.min(input.len() - read);
                    read += consumed;
                    if consumed != remaining {
                        self.phase = Phase::Skip {
                            length,
                            remaining: remaining - consumed,
                        };
                        break FrameStatus::Input;
                    }
                    self.progress.skipped_frames += 1;
                    self.progress.skipped_bytes += length;
                    self.phase = Phase::Magic;
                }
                Phase::Member { legacy } => {
                    let next = match &mut permit {
                        Permit::Automatic => Permit::Automatic,
                        Permit::Governed(grant) => Permit::Governed(grant.take()),
                    };
                    let select = match &mut dictionary {
                        DictionaryMode::Resolve(resolve) => DictionaryMode::Resolve(resolve),
                        DictionaryMode::Ask => DictionaryMode::Ask,
                    };
                    let offer =
                        self.member
                            .advance(&input[read..], &mut output[written..], final_input, next, select)?;
                    written += offer.step.written;
                    read += offer.step.read;
                    if offer.step.status != FrameStatus::Done {
                        admission = offer.admission;
                        request = offer.dictionary;
                        break offer.step.status;
                    }
                    self.finish_member(legacy);
                }
            }
        };
        if final_input && status == FrameStatus::Input && admission.is_none() && request.is_none() {
            return Err(FrameError::Truncated);
        }
        Ok(FrameOffer {
            step: FrameStep { read, written, status },
            admission,
            dictionary: request,
        })
    }

    /// Supply the deferred dictionary for the active modern member.
    /// A missing named preset fails the reader. A call outside a dictionary pause is refused.
    /// # Errors
    /// Returns a frame error if no preset is pending or it cannot be installed.
    pub fn provide_dictionary(&mut self, bytes: Option<&[u8]>) -> Result<(), FrameError> {
        if self.failed {
            return Err(FrameError::Failed);
        }
        if !matches!(self.phase, Phase::Member { legacy: false }) {
            return Err(FrameError::Budget);
        }
        let result = self.member.provide_dictionary(bytes);
        self.failed = result.is_err() && result != Err(FrameError::Budget);
        result
    }

    /// Consume a split 32-bit framing word without borrowing the caller's span across steps.
    fn word(&mut self, input: &[u8], read: &mut usize) -> Option<u32> {
        let count = (4 - self.filled).min(input.len() - *read);
        self.word[self.filled..self.filled + count].copy_from_slice(&input[*read..*read + count]);
        self.filled += count;
        *read += count;
        if self.filled < 4 {
            return None;
        }
        self.filled = 0;
        Some(u32::from_le_bytes(self.word))
    }

    fn finish_member(&mut self, legacy: bool) {
        let member = self.member.progress();
        self.progress.legacy_frames += usize::from(legacy);
        self.progress.frames += usize::from(!legacy);
        self.progress.verified_frames += usize::from(member.header.is_some_and(|header| header.content_checksum));
        self.progress.decoded_bytes += member.decoded_bytes;
        self.progress.blocks += member.blocks;
        self.progress.verified_blocks += member.verified_blocks;
        self.phase = Phase::Magic;
    }
}

#[cfg(feature = "alloc")]
impl SequenceDecoder<'static> {
    /// Independently copy an owned state and its unconsumed framing state for binding snapshots.
    pub(super) fn copy_owned(&self) -> Self {
        Self {
            limits: self.limits,
            progress: self.progress,
            member: self.member.copy_owned(),
            phase: self.phase,
            word: self.word,
            filled: self.filled,
            final_remaining: self.final_remaining,
            failed: self.failed,
            allow_legacy: self.allow_legacy,
        }
    }

    /// Own and reuse bounded staging and history across members.
    #[must_use]
    pub fn owned(limits: SequenceLimits) -> Self {
        Self::open(limits, FrameDecoder::owned(limits.work), false)
    }

    /// Own lazily allocated scratch for a sequence that can also contain legacy members.
    #[must_use]
    pub fn owned_mixed(limits: SequenceLimits) -> Self {
        Self::open(limits, FrameDecoder::owned(limits.work), true)
    }
}

#[cfg(test)]
mod tests;
