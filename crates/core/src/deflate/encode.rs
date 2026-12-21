//! Deterministic RFC 1951 stored blocks with optional zlib and gzip framing.

use super::{Format, Status, Step, frame::adler32};

const BLOCK_BYTES: usize = 16 * 1024;
const BLOCK_HEADER: usize = 5;

/// Capacity of the single caller-owned block buffer, including the stored-block header.
pub const STORED_SCRATCH_BYTES: usize = BLOCK_BYTES + BLOCK_HEADER;

const fn header(format: Format) -> &'static [u8] {
    match format {
        Format::Raw => &[],
        Format::Zlib => &[0x78, 0x01],
        // No optional metadata. OS 255 marks an unspecified origin.
        Format::Gzip => &[0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255],
    }
}

const fn footer_bytes(format: Format) -> usize {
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

/// Limits for a complete stored-block stream.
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
    /// Check the cost of closing a stream of this size, including the mandatory final block.
    fn allows(self, format: Format, plain_bytes: usize) -> Result<(), EncodeError> {
        if plain_bytes > self.input_bytes {
            return Err(EncodeError::InputLimit);
        }
        if plain_bytes / BLOCK_BYTES >= self.blocks {
            return Err(EncodeError::BlockLimit);
        }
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
    limits.allows(format, plain.len())?;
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

const fn initial_checksum(format: Format) -> u32 {
    match format {
        Format::Gzip => u32::MAX,
        Format::Raw | Format::Zlib => 1,
    }
}

fn update_checksum(format: Format, checksum: u32, bytes: &[u8]) -> u32 {
    match format {
        Format::Raw => checksum,
        Format::Zlib => adler32(bytes, checksum),
        Format::Gzip => crate::crc32(bytes, checksum),
    }
}

fn footer(format: Format, checksum: u32, total: usize, bytes: &mut [u8]) {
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
    Block { final_block: bool },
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
        self.writer.step(self.scratch, input, output, final_input)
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
}

impl Writer {
    pub(super) fn new(format: Format, limits: EncodeLimits) -> Result<Self, EncodeError> {
        limits.allows(format, 0)?;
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
        })
    }

    pub(super) fn step(
        &mut self,
        scratch: &mut [u8; STORED_SCRATCH_BYTES],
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
                .and_then(|total| self.limits.allows(self.format, total))
        };
        if let Err(error) = admitted {
            self.failed = true;
            return Err(error);
        }

        let step = self.drive(scratch, input, output, final_input);
        if final_input {
            self.final_remaining = Some(input.len() - step.read);
        }
        Ok(step)
    }

    fn drive(
        &mut self,
        scratch: &mut [u8; STORED_SCRATCH_BYTES],
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
    ) -> Step {
        let mut read = 0;
        let mut written = 0;
        let status = loop {
            let bytes = match self.phase {
                Phase::Header => header(self.format),
                Phase::Collect => {
                    let count = (input.len() - read).min(BLOCK_BYTES - self.buffered);
                    let start = BLOCK_HEADER + self.buffered;
                    scratch[start..start + count].copy_from_slice(&input[read..read + count]);
                    self.buffered += count;
                    read += count;
                    self.total += count;

                    if self.buffered == BLOCK_BYTES {
                        self.finish_block(scratch, false);
                    } else if final_input {
                        self.finish_block(scratch, true);
                    } else {
                        break Status::Input;
                    }
                    continue;
                }
                Phase::Block { .. } => &scratch[..BLOCK_HEADER + self.buffered],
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
                Phase::Header | Phase::Block { final_block: false } => {
                    self.buffered = 0;
                    Phase::Collect
                }
                Phase::Block { final_block: true } => {
                    footer(self.format, self.checksum, self.total, scratch);
                    Phase::Footer
                }
                Phase::Footer => Phase::Done,
                Phase::Collect | Phase::Done => unreachable!(),
            };
        };

        Step { read, written, status }
    }

    fn finish_block(&mut self, scratch: &mut [u8; STORED_SCRATCH_BYTES], final_block: bool) {
        block_header(scratch, self.buffered as u16, final_block);
        let payload = &scratch[BLOCK_HEADER..BLOCK_HEADER + self.buffered];
        self.checksum = update_checksum(self.format, self.checksum, payload);
        self.phase = Phase::Block { final_block };
    }
}
