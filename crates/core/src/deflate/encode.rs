//! Deterministic RFC 1951 stored and fixed blocks with optional zlib and gzip framing.

use super::{
    Format, Status, Step,
    frame::adler32,
    matches::{CANDIDATE_BYTES, Carry, FIXED_MATCH_SLOTS, candidate},
};

pub(super) const BLOCK_BYTES: usize = 16 * 1024;
pub(super) const BLOCK_HEADER: usize = 5;

/// Capacity of the single caller-owned block buffer, including the stored-block header.
pub const STORED_SCRATCH_BYTES: usize = BLOCK_BYTES + BLOCK_HEADER;

/// Byte scratch required for fixed encoding, including the plain and candidate block.
pub const FIXED_SCRATCH_BYTES: usize = STORED_SCRATCH_BYTES + CANDIDATE_BYTES;

/// Maximum scratch for a zlib dictionary writer. Shorter dictionaries reduce this requirement.
pub const ZLIB_DICTIONARY_SCRATCH_BYTES: usize = FIXED_SCRATCH_BYTES + 32768 + BLOCK_BYTES;

pub(super) const fn header(format: Format) -> &'static [u8] {
    match format {
        Format::Raw => &[],
        Format::Zlib => &[0x78, 0x01],
        // No optional metadata. OS 255 marks an unspecified origin.
        Format::Gzip => &[0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255],
    }
}

/// FDICT and a 32 KiB window. The prefix already satisfies FCHECK.
pub(super) fn zlib_dictionary_header(id: u32) -> [u8; 6] {
    let mut prefix = [0x78, 0x20, 0, 0, 0, 0];
    prefix[2..].copy_from_slice(&id.to_be_bytes());
    prefix
}

pub(super) const fn footer_bytes(format: Format) -> usize {
    match format {
        Format::Raw => 0,
        Format::Zlib => 4,
        Format::Gzip => 8,
    }
}

/// Exact encoded length, including wrapper fields and the final block.
///
/// A multiple of 16 KiB ends with an empty final block. Returns `None` on size overflow.
#[must_use]
pub const fn stored_size(format: Format, plain_bytes: usize) -> Option<usize> {
    let blocks = plain_bytes / BLOCK_BYTES + 1;
    plain_bytes.checked_add(blocks * BLOCK_HEADER + header(format).len() + footer_bytes(format))
}

/// Limits for a complete encoded stream.
#[derive(Clone, Copy, Debug)]
pub struct EncodeLimits {
    /// Maximum input bytes before encoding.
    pub input_bytes: usize,
    /// Maximum encoded bytes, including headers and trailers.
    pub output_bytes: usize,
    /// Maximum blocks, including the final block even if empty.
    pub blocks: usize,
}

/// A refusal from the encoder. A failed step makes the stream terminal.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EncodeError {
    /// The staging buffer cannot hold a full block and its header.
    Scratch,
    /// The supplied input would exceed the plaintext budget.
    InputLimit,
    /// The supplied input could not be completed within the encoded byte budget.
    OutputLimit,
    /// The supplied input could not be completed within the block budget.
    BlockLimit,
    /// The caller did not resubmit the exact remaining extent of its declared final span.
    FinalInput,
    /// A previous step failed.
    Failed,
}

impl EncodeLimits {
    /// All writers know the logical block count from plaintext length.
    pub(super) fn allows_input(self, plain_bytes: usize) -> Result<(), EncodeError> {
        if plain_bytes > self.input_bytes {
            return Err(EncodeError::InputLimit);
        }
        if plain_bytes / BLOCK_BYTES >= self.blocks {
            return Err(EncodeError::BlockLimit);
        }
        Ok(())
    }

    fn allows_stored(self, format: Format, plain_bytes: usize) -> Result<(), EncodeError> {
        self.allows_input(plain_bytes)?;
        if stored_size(format, plain_bytes).is_none_or(|bytes| bytes > self.output_bytes) {
            return Err(EncodeError::OutputLimit);
        }
        Ok(())
    }
}

/// Write one complete stored stream into the supplied output without a staging allocation.
///
/// The input length determines the exact size returned by [`stored_size`]. Leave capacity for
/// the wrapper and the final block. Any excess output capacity is left untouched.
///
/// ```
/// use opfs_core::deflate::{EncodeLimits, Format, encode_stored, stored_size};
///
/// let source = b"OPFS";
/// let size = stored_size(Format::Gzip, source.len()).unwrap();
/// let mut output = vec![0; size];
/// let limits = EncodeLimits { input_bytes: source.len(), output_bytes: size, blocks: 1 };
/// assert_eq!(encode_stored(Format::Gzip, source, &mut output, limits), Ok(size));
/// ```
///
/// # Errors
/// Returns a budget or output-capacity error before modifying output.
pub fn encode_stored(
    format: Format,
    plain: &[u8],
    output: &mut [u8],
    limits: EncodeLimits,
) -> Result<usize, EncodeError> {
    limits.allows_stored(format, plain.len())?;
    let size = stored_size(format, plain.len()).ok_or(EncodeError::OutputLimit)?;
    let output = output.get_mut(..size).ok_or(EncodeError::OutputLimit)?;
    let prefix = header(format);
    output[..prefix.len()].copy_from_slice(prefix);

    let mut offset = prefix.len();
    let mut blocks = plain.chunks_exact(BLOCK_BYTES);
    for block in blocks.by_ref() {
        offset += write_block(&mut output[offset..], block, false);
    }
    offset += write_block(&mut output[offset..], blocks.remainder(), true);
    let checksum = update_checksum(format, initial_checksum(format), plain);
    footer(format, checksum, plain.len(), &mut output[offset..]);
    Ok(size)
}

fn write_block(bytes: &mut [u8], payload: &[u8], final_block: bool) -> usize {
    let width = BLOCK_HEADER + payload.len();
    block_header(bytes, payload.len() as u16, final_block);
    bytes[BLOCK_HEADER..width].copy_from_slice(payload);
    width
}

fn block_header(bytes: &mut [u8], length: u16, final_block: bool) {
    bytes[0] = u8::from(final_block);
    bytes[1..3].copy_from_slice(&length.to_le_bytes());
    bytes[3..5].copy_from_slice(&(!length).to_le_bytes());
}

pub(super) const fn initial_checksum(format: Format) -> u32 {
    match format {
        Format::Gzip => u32::MAX,
        Format::Raw | Format::Zlib => 1,
    }
}

pub(super) fn update_checksum(format: Format, checksum: u32, bytes: &[u8]) -> u32 {
    match format {
        Format::Raw => checksum,
        Format::Zlib => adler32(bytes, checksum),
        Format::Gzip => crate::crc32(bytes, checksum),
    }
}

pub(super) fn footer(format: Format, checksum: u32, total: usize, bytes: &mut [u8]) {
    match format {
        Format::Raw => (),
        Format::Zlib => bytes[..4].copy_from_slice(&checksum.to_be_bytes()),
        Format::Gzip => {
            bytes[..4].copy_from_slice(&(!checksum).to_le_bytes());
            // RFC 1952 stores the original length modulo 2^32.
            bytes[4..8].copy_from_slice(&(total as u32).to_le_bytes());
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Phase {
    Header,
    Collect,
    Block { final_block: bool, length: usize },
    Footer,
    Done,
}

/// Encode a single raw, zlib or gzip stream into caller-owned output spans without allocating.
///
/// Logical blocks are 16 KiB regardless of transport boundaries. The encoder borrows one staging
/// block for its lifetime and never retains a reference to a step's input or output slices.
pub struct StoredEncoder<'a> {
    scratch: &'a mut [u8; STORED_SCRATCH_BYTES],
    writer: Writer,
}

impl<'a> StoredEncoder<'a> {
    /// Start an encoder using the first [`STORED_SCRATCH_BYTES`] of the supplied buffer.
    ///
    /// # Errors
    /// Rejects short scratch and limits that cannot admit an empty stream.
    pub fn new(format: Format, scratch: &'a mut [u8], limits: EncodeLimits) -> Result<Self, EncodeError> {
        let (scratch, _) = scratch.split_first_chunk_mut().ok_or(EncodeError::Scratch)?;
        Ok(Self {
            scratch,
            writer: Writer::new(format, limits)?,
        })
    }

    /// Advance across borrowed spans. Set `final_input` only at physical EOF.
    ///
    /// After [`Status::Output`], resubmit the unconsumed suffix with the original final flag.
    /// [`Status::Done`] means the final block and any trailer have been written. Dropping the state
    /// before completion abandons the stream and releases its borrowed scratch.
    ///
    /// # Errors
    /// A final span with a changed length or flag and any limit failure are terminal. Checks run
    /// before this step touches output. A prefix written by earlier steps can still be incomplete.
    pub fn step(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<Step, EncodeError> {
        self.writer.step_stored(self.scratch, input, output, final_input)
    }
}

/// Write one raw, zlib or gzip stream using fixed matches with stored fallback.
///
/// Supply at least [`FIXED_SCRATCH_BYTES`] of byte scratch and [`FIXED_MATCH_SLOTS`] position slots.
/// [`stored_size`] gives a sufficient output capacity for any input. The actual output can fit a
/// smaller capacity. On success, only the returned prefix is part of the stream.
///
/// ```
/// use opfs_core::deflate::{EncodeLimits, FIXED_MATCH_SLOTS, FIXED_SCRATCH_BYTES, Format, encode_fixed};
///
/// let plain = [b'A'; 512];
/// let mut output = [0; 64];
/// let mut scratch = vec![0; FIXED_SCRATCH_BYTES];
/// let mut positions = vec![0; FIXED_MATCH_SLOTS];
/// let limits = EncodeLimits { input_bytes: plain.len(), output_bytes: output.len(), blocks: 1 };
/// assert!(encode_fixed(Format::Gzip, &plain, &mut output, &mut scratch, &mut positions, limits).is_ok());
/// ```
///
/// # Errors
/// Refuses short scratch or work beyond the configured limits. On error, discard the output.
pub fn encode_fixed(
    format: Format,
    plain: &[u8],
    output: &mut [u8],
    scratch: &mut [u8],
    positions: &mut [u16],
    mut limits: EncodeLimits,
) -> Result<usize, EncodeError> {
    limits.output_bytes = limits.output_bytes.min(output.len());
    let mut encoder = FixedEncoder::new(format, scratch, positions, limits)?;
    let step = encoder.step(plain, output, true)?;
    match step.status {
        Status::Done => Ok(step.written),
        _ => Err(EncodeError::OutputLimit),
    }
}

/// Write deterministic raw, zlib or gzip streams into caller-owned spans without allocating.
///
/// The writer checks one recent match candidate per position, within each logical 16 KiB block.
/// A fixed block whose encoded size would exceed the corresponding stored block is stored instead.
pub struct FixedEncoder<'a> {
    scratch: &'a mut [u8; STORED_SCRATCH_BYTES],
    candidate: FixedWork<'a>,
    writer: Writer,
}

struct FixedWork<'a> {
    bytes: &'a mut [u8; CANDIDATE_BYTES],
    positions: &'a mut [u16; FIXED_MATCH_SLOTS],
    preset: Option<(&'a mut [u8], usize)>,
}

impl<'a> FixedWork<'a> {
    fn split(
        scratch: &'a mut [u8],
        positions: &'a mut [u16],
    ) -> Result<(&'a mut [u8; STORED_SCRATCH_BYTES], Self), EncodeError> {
        let (plain, candidate) = scratch.split_first_chunk_mut().ok_or(EncodeError::Scratch)?;
        let (bytes, _) = candidate.split_first_chunk_mut().ok_or(EncodeError::Scratch)?;
        let (positions, _) = positions.split_first_chunk_mut().ok_or(EncodeError::Scratch)?;
        Ok((
            plain,
            Self {
                bytes,
                positions,
                preset: None,
            },
        ))
    }
}

impl<'a> FixedEncoder<'a> {
    /// Start with caller-owned scratch for the plain block, candidate bytes and match index.
    ///
    /// # Errors
    /// Refuses short scratch or limits that cannot admit an empty stream.
    pub fn new(
        format: Format,
        scratch: &'a mut [u8],
        positions: &'a mut [u16],
        limits: EncodeLimits,
    ) -> Result<Self, EncodeError> {
        let (scratch, candidate) = FixedWork::split(scratch, positions)?;
        Ok(Self {
            scratch,
            candidate,
            writer: Writer::new_fixed(format, limits)?,
        })
    }

    /// Start a fixed zlib writer with a preset dictionary.
    ///
    /// Supply ordinary fixed scratch plus one logical block and up to 32 KiB for the dictionary suffix.
    /// The encoder copies that suffix at construction. The full dictionary determines the identifier.
    /// Only the first logical block uses preset matches. Later blocks use their local match index.
    /// # Errors
    /// Refuses short scratch or limits that cannot hold the dictionary frame.
    pub fn new_zlib_with_dictionary(
        scratch: &'a mut [u8],
        positions: &'a mut [u16],
        dictionary: &[u8],
        limits: EncodeLimits,
    ) -> Result<Self, EncodeError> {
        let suffix = &dictionary[dictionary.len().saturating_sub(32768)..];
        Self::new_zlib_prepared(scratch, positions, adler32(dictionary, 1), suffix, limits)
    }

    /// Open a zlib writer with a validated preset. The complete dictionary ID is
    /// written to the wrapper while only its retained history enters match state.
    pub(super) fn new_zlib_prepared(
        scratch: &'a mut [u8],
        positions: &'a mut [u16],
        id: u32,
        suffix: &[u8],
        limits: EncodeLimits,
    ) -> Result<Self, EncodeError> {
        if suffix.is_empty() {
            return Self::new(Format::Zlib, scratch, positions, limits);
        }
        let (fixed, history) = scratch
            .split_at_mut_checked(FIXED_SCRATCH_BYTES)
            .ok_or(EncodeError::Scratch)?;
        let history = history
            .get_mut(..suffix.len() + BLOCK_BYTES)
            .ok_or(EncodeError::Scratch)?;
        let (plain, mut candidate) = FixedWork::split(fixed, positions)?;
        let writer = Writer::new_zlib_dictionary(id, limits)?;
        history[..suffix.len()].copy_from_slice(suffix);
        candidate.preset = Some((history, suffix.len()));
        Ok(Self {
            scratch: plain,
            candidate,
            writer,
        })
    }

    /// Advance across the supplied spans. Preserve the unread suffix and final flag after
    /// [`Status::Output`]. Only [`Status::Done`] confirms that the full wrapper has been written.
    ///
    /// # Errors
    /// A limit error or altered final span makes the state terminal. Discard all output
    /// from a failed stream. The encoded budget is checked as each block is selected.
    pub fn step(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<Step, EncodeError> {
        self.writer
            .step::<true>(self.scratch, Some(&mut self.candidate), input, output, final_input)
    }
}

/// Cursor and policy independent of whether the caller or the binding owns scratch.
#[derive(Clone, Debug)]
pub(super) struct Writer {
    limits: EncodeLimits,
    format: Format,
    phase: Phase,
    buffered: usize,
    sent: usize,
    total: usize,
    checksum: u32,
    final_remaining: Option<usize>,
    failed: bool,
    carry: Carry,
    charged: usize,
    dictionary_header: Option<[u8; 6]>,
}

impl Writer {
    pub(super) fn new(format: Format, limits: EncodeLimits) -> Result<Self, EncodeError> {
        Self::with_policy(format, limits, false)
    }

    pub(super) fn new_fixed(format: Format, limits: EncodeLimits) -> Result<Self, EncodeError> {
        Self::with_policy(format, limits, true)
    }

    pub(super) fn new_zlib_dictionary(id: u32, limits: EncodeLimits) -> Result<Self, EncodeError> {
        let mut writer = Self::new_fixed(Format::Zlib, limits)?;
        if limits.output_bytes < writer.charged + 4 + 2 {
            return Err(EncodeError::OutputLimit);
        }
        writer.dictionary_header = Some(zlib_dictionary_header(id));
        writer.charged += 4;
        Ok(writer)
    }

    #[cfg(feature = "alloc")]
    pub(super) fn preset_finished(&self) -> bool {
        self.total >= BLOCK_BYTES
            || matches!(
                self.phase,
                Phase::Block { final_block: true, .. } | Phase::Footer | Phase::Done
            )
    }

    #[cfg(feature = "alloc")]
    /// Drain pending packed bytes first so output pressure never re-encodes a block.
    pub(super) fn step_fixed(
        &mut self,
        scratch: &mut [u8],
        positions: &mut [u16],
        preset: Option<(&mut [u8], usize)>,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
    ) -> Result<Step, EncodeError> {
        let (plain, mut candidate) = FixedWork::split(scratch, positions)?;
        candidate.preset = preset;
        self.step::<true>(plain, Some(&mut candidate), input, output, final_input)
    }

    fn with_policy(format: Format, limits: EncodeLimits, fixed: bool) -> Result<Self, EncodeError> {
        let overhead = header(format).len() + footer_bytes(format);
        if fixed {
            limits.allows_input(0)?;
            if limits.output_bytes < overhead + 2 {
                return Err(EncodeError::OutputLimit);
            }
        } else {
            limits.allows_stored(format, 0)?;
        }
        Ok(Self {
            limits,
            format,
            phase: Phase::Header,
            buffered: 0,
            sent: 0,
            total: 0,
            checksum: initial_checksum(format),
            final_remaining: None,
            failed: false,
            carry: Carry::default(),
            charged: overhead,
            dictionary_header: None,
        })
    }

    pub(super) fn step_stored(
        &mut self,
        scratch: &mut [u8; STORED_SCRATCH_BYTES],
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
    ) -> Result<Step, EncodeError> {
        self.step::<false>(scratch, None, input, output, final_input)
    }

    // Keep the stored instantiation independent of the match search in stored-only bindings.
    fn step<const FIXED: bool>(
        &mut self,
        scratch: &mut [u8; STORED_SCRATCH_BYTES],
        candidate: Option<&mut FixedWork<'_>>,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
    ) -> Result<Step, EncodeError> {
        if self.failed {
            return Err(EncodeError::Failed);
        }
        let admitted = if self
            .final_remaining
            .is_some_and(|remaining| !final_input || input.len() != remaining)
        {
            Err(EncodeError::FinalInput)
        } else {
            self.total
                .checked_add(input.len())
                .ok_or(EncodeError::InputLimit)
                .and_then(|total| {
                    if FIXED {
                        self.limits.allows_input(total)
                    } else {
                        self.limits.allows_stored(self.format, total)
                    }
                })
        };
        if let Err(error) = admitted {
            self.failed = true;
            return Err(error);
        }

        let step = match self.drive::<FIXED>(scratch, candidate, input, output, final_input) {
            Ok(step) => step,
            Err(error) => {
                self.failed = true;
                return Err(error);
            }
        };
        if final_input {
            self.final_remaining = Some(input.len() - step.read);
        }
        Ok(step)
    }

    fn drive<const FIXED: bool>(
        &mut self,
        scratch: &mut [u8; STORED_SCRATCH_BYTES],
        mut candidate: Option<&mut FixedWork<'_>>,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
    ) -> Result<Step, EncodeError> {
        let mut read = 0;
        let mut written = 0;
        let status = loop {
            let bytes = match self.phase {
                Phase::Header => self
                    .dictionary_header
                    .as_ref()
                    .map_or_else(|| header(self.format), |value| &value[..]),
                Phase::Collect => {
                    let count = (input.len() - read).min(BLOCK_BYTES - self.buffered);
                    let start = BLOCK_HEADER + self.buffered;
                    scratch[start..start + count].copy_from_slice(&input[read..read + count]);
                    self.buffered += count;
                    read += count;
                    self.total += count;

                    if self.buffered == BLOCK_BYTES {
                        self.finish_block::<FIXED>(scratch, candidate.as_deref_mut(), false)?;
                    } else if final_input {
                        self.finish_block::<FIXED>(scratch, candidate.as_deref_mut(), true)?;
                    } else {
                        break Status::Input;
                    }
                    continue;
                }
                Phase::Block { length, .. } => {
                    if FIXED {
                        &candidate.as_ref().expect("fixed workspace").bytes[..length]
                    } else {
                        &scratch[..length]
                    }
                }
                Phase::Footer => {
                    // Scratch is free after the final block has been copied out.
                    &scratch[..footer_bytes(self.format)]
                }
                Phase::Done => break Status::Done,
            };

            let count = (bytes.len() - self.sent).min(output.len() - written);
            output[written..written + count].copy_from_slice(&bytes[self.sent..self.sent + count]);
            self.sent += count;
            written += count;
            if self.sent != bytes.len() {
                break Status::Output;
            }
            self.sent = 0;
            self.phase = match self.phase {
                Phase::Header | Phase::Block { final_block: false, .. } => {
                    self.buffered = 0;
                    Phase::Collect
                }
                Phase::Block { final_block: true, .. } => {
                    footer(self.format, self.checksum, self.total, scratch);
                    Phase::Footer
                }
                Phase::Footer => Phase::Done,
                Phase::Collect | Phase::Done => unreachable!(),
            };
        };

        Ok(Step { read, written, status })
    }

    fn finish_block<const FIXED: bool>(
        &mut self,
        scratch: &mut [u8; STORED_SCRATCH_BYTES],
        work: Option<&mut FixedWork<'_>>,
        final_block: bool,
    ) -> Result<(), EncodeError> {
        let payload = &scratch[BLOCK_HEADER..BLOCK_HEADER + self.buffered];
        self.checksum = update_checksum(self.format, self.checksum, payload);
        let length = if FIXED {
            let work = work.expect("fixed workspace");
            let (input, start) = match work.preset.as_mut() {
                Some((history, start)) if self.total == self.buffered && !payload.is_empty() => {
                    let end = *start + payload.len();
                    history[*start..end].copy_from_slice(payload);
                    (&history[..end], *start)
                }
                _ => (payload, 0),
            };
            if let Some((length, carry)) = candidate(
                input,
                work.bytes,
                work.positions,
                self.carry,
                final_block,
                self.total,
                start,
            ) {
                self.carry = carry;
                length
            } else {
                let length = write_aligned_stored(work.bytes, payload, self.carry, final_block);
                self.carry = Carry::default();
                length
            }
        } else {
            block_header(scratch, self.buffered as u16, final_block);
            BLOCK_HEADER + self.buffered
        };
        if FIXED {
            if length > self.limits.output_bytes - self.charged {
                return Err(EncodeError::OutputLimit);
            }
            self.charged += length;
        }
        self.phase = Phase::Block { final_block, length };
        Ok(())
    }
}

/// A stored header can finish the previous fixed byte before aligning LEN and NLEN.
pub(super) fn write_aligned_stored(out: &mut [u8], plain: &[u8], carry: Carry, final_block: bool) -> usize {
    let extra = usize::from(carry.width > 5);
    let count = write_block(&mut out[extra..], plain, false) + extra;
    out[0] = (carry.bits | (u16::from(final_block) << carry.width)) as u8;
    count
}
