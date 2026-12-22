//! Exact physical EOF for a bounded sequence of modern and skippable LZ4 frames.

use super::frame::{DictionaryResolver, MAGIC, Permit};
use super::{FrameDecoder, FrameError, FrameLimits, FrameOffer, FrameStatus, FrameStep};

/// Cumulative policy for successive frames.
#[derive(Clone, Copy, Debug)]
pub struct SequenceLimits {
    /// Source, plaintext and block limits cover the whole sequence. The block extent cap applies to each member.
    pub work: FrameLimits,
    /// Maximum number of modern and skippable members combined.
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
    Member,
}

/// A pull-driven sequence reader with one reusable modern-frame workspace.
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
}

impl<'a> SequenceDecoder<'a> {
    /// Borrow the same scratch regions as the single-frame decoder.
    pub fn new(limits: SequenceLimits, encoded: &'a mut [u8], decoded: &'a mut [u8], history: &'a mut [u8]) -> Self {
        Self::open(limits, FrameDecoder::new(limits.work, encoded, decoded, history))
    }

    fn open(limits: SequenceLimits, member: FrameDecoder<'a>) -> Self {
        Self {
            limits,
            progress: SequenceProgress::default(),
            member,
            phase: Phase::Magic,
            word: [0; 4],
            filled: 0,
            final_remaining: None,
            failed: false,
        }
    }

    /// Return aggregate work, including decoded blocks of the currently open member.
    #[must_use]
    pub fn progress(&self) -> SequenceProgress {
        let mut progress = self.progress;
        if matches!(self.phase, Phase::Member) {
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
        self.advance(input, output, final_input, Permit::Automatic, &mut resolve)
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
        self.advance(input, output, final_input, Permit::Governed(grant), &mut resolve)
    }

    fn advance<'d>(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
        permit: Permit,
        resolve: &mut DictionaryResolver<'_, 'd>,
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
            || (matches!(permit, Permit::Governed(Some(_))) && !matches!(self.phase, Phase::Member))
        {
            Err(FrameError::Budget)
        } else {
            self.drive(input, output, final_input, permit, resolve)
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
        resolve: &mut DictionaryResolver<'_, 'd>,
    ) -> Result<FrameOffer, FrameError> {
        let (mut read, mut written, mut admission) = (0, 0, None);
        let status = loop {
            match self.phase {
                Phase::Magic => {
                    if read == input.len() && self.filled == 0 && final_input {
                        break FrameStatus::Done;
                    }
                    if read < input.len() && self.progress.frames + self.progress.skipped_frames >= self.limits.frames {
                        return Err(FrameError::Budget);
                    }
                    let Some(magic) = self.word(input, &mut read) else {
                        break FrameStatus::Input;
                    };
                    if magic == u32::from_le_bytes(MAGIC) {
                        self.member.begin_member(FrameLimits {
                            input_bytes: self.limits.work.input_bytes - self.progress.input_bytes - read + MAGIC.len(),
                            decoded_bytes: self.limits.work.decoded_bytes - self.progress.decoded_bytes,
                            blocks: self.limits.work.blocks - self.progress.blocks,
                            block_bytes: self.limits.work.block_bytes,
                        });
                        self.phase = Phase::Member;
                    } else if magic >> 4 == 0x0184_d2a5 {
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
                Phase::Member => {
                    let next = match &mut permit {
                        Permit::Automatic => Permit::Automatic,
                        Permit::Governed(grant) => Permit::Governed(grant.take()),
                    };
                    let offer =
                        self.member
                            .advance(&input[read..], &mut output[written..], final_input, next, resolve)?;
                    written += offer.step.written;
                    read += offer.step.read;
                    if offer.step.status != FrameStatus::Done {
                        admission = offer.admission;
                        break offer.step.status;
                    }
                    self.finish_member();
                }
            }
        };
        if final_input && status == FrameStatus::Input && admission.is_none() {
            return Err(FrameError::Truncated);
        }
        Ok(FrameOffer {
            step: FrameStep { read, written, status },
            admission,
        })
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

    fn finish_member(&mut self) {
        let member = self.member.progress();
        self.progress.frames += 1;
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
        }
    }

    /// Own and reuse bounded staging and history across members.
    #[must_use]
    pub fn owned(limits: SequenceLimits) -> Self {
        Self::open(limits, FrameDecoder::owned(limits.work))
    }
}

#[cfg(test)]
mod tests;
