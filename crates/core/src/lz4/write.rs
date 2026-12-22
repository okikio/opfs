//! LZ4 frames written through bounded spans.

use super::{
    FrameStatus, LEGACY_BLOCK_BYTES, LEGACY_MAGIC, MATCH_SLOTS, MAX_BLOCK_BYTES, XxHash32,
    encode::{dictionary_suffix, encode_block_with_dictionary, encode_legacy_block, extension_bytes},
    frame::{Buffer, MAGIC},
    xxh32,
};

/// How to encode each independent data block.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum EncodeStrategy {
    /// Search one recent candidate per position. Store the block if compression would increase its size.
    #[default]
    Fast,
    /// Copy plaintext directly into a stored block.
    Stored,
}

/// Descriptor and block policy for one modern frame.
#[derive(Clone, Copy, Debug)]
pub struct EncodeOptions {
    /// One of 64 KiB, 256 KiB, 1 MiB, or 4 MiB.
    pub block_bytes: usize,
    /// Match search or direct storage.
    pub strategy: EncodeStrategy,
    /// Include XXH32 of each encoded block.
    pub block_checksum: bool,
    /// Include XXH32 of the complete plaintext.
    pub content_checksum: bool,
    /// Require this exact input size and include it in the descriptor.
    pub content_size: Option<usize>,
}

impl Default for EncodeOptions {
    fn default() -> Self {
        Self {
            block_bytes: 65536,
            strategy: EncodeStrategy::Fast,
            block_checksum: true,
            content_checksum: true,
            content_size: None,
        }
    }
}

/// Initial history and an optional wire identifier.
#[derive(Clone, Copy, Debug)]
pub struct EncodeDictionary<'a> {
    /// The Dict-ID written into the descriptor. Zero is distinct from an absent ID.
    pub id: Option<u32>,
    /// Preset bytes shared out of band with the decoder. Only the final 64 KiB is eligible.
    pub bytes: &'a [u8],
}

#[derive(Debug)]
enum History<'a> {
    Borrowed(&'a [u8]),
    Linked {
        buffer: Buffer<'a>,
        length: usize,
    },
    #[cfg(feature = "alloc")]
    Owned(alloc::vec::Vec<u8>),
}

impl History<'_> {
    fn bytes(&self) -> &[u8] {
        match self {
            Self::Borrowed(bytes) => bytes,
            Self::Linked { buffer, length } => &buffer.view()[..*length],
            #[cfg(feature = "alloc")]
            Self::Owned(bytes) => bytes,
        }
    }

    fn set_linked(&mut self, bytes: &[u8]) -> Result<(), EncodeError> {
        if let Self::Linked { buffer, length } = self {
            let suffix = dictionary_suffix(bytes);
            buffer.reserve(suffix.len()).map_err(|_| EncodeError::Scratch)?;
            buffer.view_mut()[..suffix.len()].copy_from_slice(suffix);
            *length = suffix.len();
        }
        Ok(())
    }
}

#[cfg(feature = "alloc")]
fn snapshot_history(bytes: &[u8]) -> Result<alloc::vec::Vec<u8>, EncodeError> {
    let suffix = dictionary_suffix(bytes);
    let mut history = alloc::vec::Vec::new();
    history
        .try_reserve_exact(suffix.len())
        .map_err(|_| EncodeError::Scratch)?;
    history.extend_from_slice(suffix);
    Ok(history)
}

/// Cumulative work admitted for a complete frame.
#[derive(Clone, Copy, Debug)]
pub struct EncodeLimits {
    /// Maximum plaintext bytes consumed.
    pub input_bytes: usize,
    /// Maximum encoded bytes, including the header and footer.
    pub output_bytes: usize,
    /// Maximum nonempty blocks.
    pub blocks: usize,
}

/// Successful span prefixes and the next resource the encoder needs.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct EncodeStep {
    /// Consumed plaintext bytes in this call.
    pub read: usize,
    /// Encoded prefix written in this call.
    pub written: usize,
    /// Provide input or output, or observe completion.
    pub status: FrameStatus,
}

/// Counters from admitted input and encoded packets.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct EncodeProgress {
    /// Plaintext consumed by the encoder.
    pub input_bytes: usize,
    /// Encoded bytes admitted, including a packet that has not drained yet.
    pub output_bytes: usize,
    /// Blocks with a smaller compressed representation.
    pub compressed_blocks: usize,
    /// Blocks sent as plaintext.
    pub stored_blocks: usize,
}

/// A refusal from the Rust frame encoder.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EncodeError {
    /// The requested block size cannot be represented by the modern descriptor.
    BlockSize,
    /// The plaintext extent disagrees with the declared length.
    ContentSize,
    /// The caller's plaintext budget refused the offered extent.
    InputLimit,
    /// The encoded budget cannot admit a packet.
    OutputLimit,
    /// The block count has reached the caller's limit.
    BlockLimit,
    /// Caller scratch is short or allocation failed.
    Scratch,
    /// A previously offered final suffix changed length or lost its final flag.
    FinalInput,
    /// This encoder encountered a previous terminal failure.
    Failed,
}

/// One packet owns its header and checksum. The payload remains in its scratch span
/// until all parts drain. A stored block never moves through a second block-sized buffer.
#[derive(Clone, Debug)]
struct Packet {
    prefix: [u8; 19],
    prefix_len: usize,
    compressed: bool,
    payload_len: usize,
    literal_extension: usize,
    suffix: [u8; 4],
    suffix_len: usize,
    emitted: usize,
}

impl Packet {
    fn prefix(prefix: [u8; 19], prefix_len: usize) -> Self {
        Self {
            prefix,
            prefix_len,
            compressed: false,
            payload_len: 0,
            literal_extension: 0,
            suffix: [0; 4],
            suffix_len: 0,
            emitted: 0,
        }
    }

    fn legacy_header() -> Self {
        let mut prefix = [0; 19];
        prefix[..4].copy_from_slice(&LEGACY_MAGIC);
        Self::prefix(prefix, 4)
    }

    fn block(bytes: &[u8], compressed: bool, checksum: bool) -> Self {
        let mut prefix = [0u8; 19];
        let stored = if compressed { 0 } else { 0x8000_0000u32 };
        prefix[..4].copy_from_slice(&(stored | bytes.len() as u32).to_le_bytes());
        let mut packet = Self::prefix(prefix, 4);
        packet.compressed = compressed;
        packet.payload_len = bytes.len();
        if checksum {
            packet.suffix = xxh32(bytes).to_le_bytes();
            packet.suffix_len = 4;
        }
        packet
    }

    /// A legacy literal sequence borrows the plaintext just like a stored modern block.
    fn legacy_literal(length: usize) -> Self {
        let mut prefix = [0u8; 19];
        let extension = extension_bytes(length);
        prefix[..4].copy_from_slice(&((1 + extension + length) as u32).to_le_bytes());
        prefix[4] = (length.min(15) as u8) << 4;
        let mut packet = Self::prefix(prefix, 5);
        packet.literal_extension = extension;
        packet.payload_len = length;
        packet
    }

    const fn len(&self) -> usize {
        self.prefix_len + self.literal_extension + self.payload_len + self.suffix_len
    }

    /// Drain a prefix of the remaining packet without retaining the caller's output.
    fn drain(&mut self, plain: &[u8], compressed: &[u8], output: &mut [u8]) -> usize {
        let payload = if self.compressed { compressed } else { plain };
        let mut skip = self.emitted;
        let mut written = drain_span(&self.prefix[..self.prefix_len], &mut skip, output);
        if self.literal_extension != 0 {
            // The extension is a run of 255s terminated by a byte below 255, even at an exact multiple.
            let run = self.literal_extension - 1;
            let start = skip.min(run);
            skip -= start;
            let count = (run - start).min(output.len() - written);
            output[written..written + count].fill(255);
            written += count;
            let tail = ((self.payload_len - 15) % 255) as u8;
            written += drain_span(&[tail], &mut skip, &mut output[written..]);
        }
        written += drain_span(&payload[..self.payload_len], &mut skip, &mut output[written..]);
        written += drain_span(&self.suffix[..self.suffix_len], &mut skip, &mut output[written..]);
        self.emitted += written;
        written
    }
}

/// Skip the part already sent on earlier calls and copy only what this output span can hold.
fn drain_span(part: &[u8], skip: &mut usize, output: &mut [u8]) -> usize {
    let start = (*skip).min(part.len());
    *skip -= start;
    let count = (part.len() - start).min(output.len());
    output[..count].copy_from_slice(&part[start..start + count]);
    count
}

enum FrameLayout {
    Modern(Option<u32>),
    Legacy,
}

fn legacy_options() -> EncodeOptions {
    EncodeOptions {
        block_bytes: LEGACY_BLOCK_BYTES,
        block_checksum: false,
        content_checksum: false,
        ..EncodeOptions::default()
    }
}

/// Build the same descriptor for borrowed streams and buffered writers.
fn header(
    options: EncodeOptions,
    input_limit: usize,
    dictionary_id: Option<u32>,
    linked: bool,
) -> Result<Packet, EncodeError> {
    let code = match options.block_bytes {
        65536 => 4,
        262144 => 5,
        1048576 => 6,
        MAX_BLOCK_BYTES => 7,
        _ => return Err(EncodeError::BlockSize),
    };
    let mut header = [0u8; 19];
    header[..4].copy_from_slice(&MAGIC);
    header[4] = 0x40
        | (u8::from(!linked) << 5)
        | (u8::from(options.block_checksum) << 4)
        | (u8::from(options.content_checksum) << 2);
    header[5] = code << 4;
    let mut length = 7;
    if let Some(declared) = options.content_size {
        if declared > input_limit {
            return Err(EncodeError::InputLimit);
        }
        header[4] |= 8;
        header[6..14].copy_from_slice(&(declared as u64).to_le_bytes());
        length = 15;
    }
    if let Some(id) = dictionary_id {
        header[4] |= 1;
        header[length - 1..length + 3].copy_from_slice(&id.to_le_bytes());
        length += 4;
    }
    header[length - 1] = (xxh32(&header[4..length - 1]) >> 8) as u8;
    Ok(Packet::prefix(header, length))
}

fn footer(content_checksum: bool, hash: &XxHash32) -> Packet {
    let mut prefix = [0u8; 19];
    let length = if content_checksum {
        prefix[4..8].copy_from_slice(&hash.digest().to_le_bytes());
        8
    } else {
        4
    };
    Packet::prefix(prefix, length)
}

/// Check an offered transport extent before touching staged blocks or caller output.
fn check_offer(
    options: EncodeOptions,
    limits: EncodeLimits,
    progress: EncodeProgress,
    final_remaining: Option<usize>,
    length: usize,
    final_input: bool,
) -> Result<(), EncodeError> {
    if final_remaining.is_some_and(|remaining| !final_input || remaining != length) {
        return Err(EncodeError::FinalInput);
    }
    if length > limits.input_bytes - progress.input_bytes {
        return Err(EncodeError::InputLimit);
    }
    if options.content_size.is_some_and(|size| {
        let remaining = size - progress.input_bytes;
        length > remaining || (final_input && length != remaining)
    }) {
        return Err(EncodeError::ContentSize);
    }
    Ok(())
}

/// Reserve exactly one complete packet, even if the next write can only drain part of it.
fn admit_packet(progress: &mut EncodeProgress, limit: usize, packet: &Packet) -> Result<(), EncodeError> {
    if packet.len() > limit - progress.output_bytes {
        return Err(EncodeError::OutputLimit);
    }
    progress.output_bytes += packet.len();
    Ok(())
}

/// One frame with a reusable plaintext block, compressed candidate, and match table.
/// Input and output steps borrow spans only for the duration of the call.
#[derive(Debug)]
pub struct FrameEncoder<'a> {
    options: EncodeOptions,
    legacy: bool,
    limits: EncodeLimits,
    progress: EncodeProgress,
    plain: Buffer<'a>,
    candidate: Buffer<'a>,
    positions: Buffer<'a, u32>,
    history: History<'a>,
    filled: usize,
    pending: Option<Packet>,
    hash: XxHash32,
    final_remaining: Option<usize>,
    footer: bool,
    failed: bool,
}

impl<'a> FrameEncoder<'a> {
    /// Borrow working storage. For inputs of arbitrary admitted size, supply the declared
    /// block size for plaintext and candidate and the full match table for positions.
    /// Stored encoding only uses plaintext. Scratch for an empty or short stream can be smaller.
    /// # Errors
    /// Refuses an invalid descriptor, declared size above input policy, or a header above output policy.
    pub fn new(
        options: EncodeOptions,
        limits: EncodeLimits,
        plaintext: &'a mut [u8],
        candidate: &'a mut [u8],
        positions: &'a mut [u32],
    ) -> Result<Self, EncodeError> {
        Self::new_with_dictionary(
            options,
            limits,
            EncodeDictionary { id: None, bytes: &[] },
            plaintext,
            candidate,
            positions,
        )
    }

    /// Borrow a preset and the same working storage as [Self::new].
    ///
    /// The Rust borrow keeps the preset immutable until the frame closes.
    /// # Errors
    /// Refuses invalid framing or an exceeded input or header budget.
    pub fn new_with_dictionary(
        options: EncodeOptions,
        limits: EncodeLimits,
        dictionary: EncodeDictionary<'a>,
        plaintext: &'a mut [u8],
        candidate: &'a mut [u8],
        positions: &'a mut [u32],
    ) -> Result<Self, EncodeError> {
        Self::open(
            options,
            limits,
            Buffer::Borrowed(plaintext),
            Buffer::Borrowed(candidate),
            Buffer::Borrowed(positions),
            FrameLayout::Modern(dictionary.id),
            History::Borrowed(dictionary_suffix(dictionary.bytes)),
        )
    }

    /// Write one legacy frame using caller scratch. Full blocks need 8 MiB of plaintext
    /// space, up to 8 MiB minus one byte of candidate space, and [MATCH_SLOTS] positions.
    /// # Errors
    /// Refuses an output limit smaller than the four-byte header.
    pub fn new_legacy(
        limits: EncodeLimits,
        plaintext: &'a mut [u8],
        candidate: &'a mut [u8],
        positions: &'a mut [u32],
    ) -> Result<Self, EncodeError> {
        Self::open(
            legacy_options(),
            limits,
            Buffer::Borrowed(plaintext),
            Buffer::Borrowed(candidate),
            Buffer::Borrowed(positions),
            FrameLayout::Legacy,
            History::Borrowed(&[]),
        )
    }

    /// Encode linked blocks using caller-owned storage for the previous block's last 64 KiB.
    ///
    /// A preset seeds only the first block. The encoder copies its suffix into history scratch before
    /// reading plaintext. Supply up to 64 KiB of history scratch for full compressed blocks.
    /// # Errors
    /// Refuses invalid framing, exceeded limits, or insufficient history scratch.
    pub fn new_linked(
        options: EncodeOptions,
        limits: EncodeLimits,
        dictionary: EncodeDictionary<'_>,
        plaintext: &'a mut [u8],
        candidate: &'a mut [u8],
        positions: &'a mut [u32],
        history: &'a mut [u8],
    ) -> Result<Self, EncodeError> {
        let mut writer = Self::open(
            options,
            limits,
            Buffer::Borrowed(plaintext),
            Buffer::Borrowed(candidate),
            Buffer::Borrowed(positions),
            FrameLayout::Modern(dictionary.id),
            History::Linked {
                buffer: Buffer::Borrowed(history),
                length: 0,
            },
        )?;
        if options.strategy == EncodeStrategy::Fast {
            writer.history.set_linked(dictionary.bytes)?;
        }
        Ok(writer)
    }

    fn open(
        options: EncodeOptions,
        limits: EncodeLimits,
        plain: Buffer<'a>,
        candidate: Buffer<'a>,
        positions: Buffer<'a, u32>,
        layout: FrameLayout,
        history: History<'a>,
    ) -> Result<Self, EncodeError> {
        let packet = match layout {
            FrameLayout::Modern(dictionary_id) => header(
                options,
                limits.input_bytes,
                dictionary_id,
                matches!(history, History::Linked { .. }),
            )?,
            FrameLayout::Legacy => Packet::legacy_header(),
        };
        let length = packet.len();
        if length > limits.output_bytes {
            return Err(EncodeError::OutputLimit);
        }
        Ok(Self {
            options,
            legacy: matches!(layout, FrameLayout::Legacy),
            limits,
            progress: EncodeProgress {
                output_bytes: length,
                ..EncodeProgress::default()
            },
            plain,
            candidate,
            positions,
            history,
            filled: 0,
            pending: Some(packet),
            hash: XxHash32::new(),
            final_remaining: None,
            footer: false,
            failed: false,
        })
    }

    /// Return aggregate work admitted so far.
    #[must_use]
    pub const fn progress(&self) -> EncodeProgress {
        self.progress
    }

    /// Read and write bounded spans. Only mark spans ending at physical EOF as final. After
    /// output backpressure, re-offer the unconsumed suffix with the same final flag.
    /// # Errors
    /// A failed call makes the encoder terminal and invalidates output written by that call.
    /// Earlier successful steps can still hold a prefix of an incomplete frame.
    pub fn step(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<EncodeStep, EncodeError> {
        if self.failed {
            return Err(EncodeError::Failed);
        }
        let result = check_offer(
            self.options,
            self.limits,
            self.progress,
            self.final_remaining,
            input.len(),
            final_input,
        )
        .and_then(|()| self.drive(input, output, final_input));
        match result {
            Ok(step) => {
                self.progress.input_bytes += step.read;
                if final_input {
                    self.final_remaining = Some(input.len() - step.read);
                }
                Ok(step)
            }
            Err(reason) => {
                self.failed = true;
                Err(reason)
            }
        }
    }

    fn drive(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<EncodeStep, EncodeError> {
        let (mut read, mut written) = (0, 0);
        let status = loop {
            if let Some(packet) = &mut self.pending {
                written += packet.drain(self.plain.view(), self.candidate.view(), &mut output[written..]);
                if packet.emitted < packet.len() {
                    break FrameStatus::Output;
                }
                self.pending = None;
                self.filled = 0;
            }
            if self.footer {
                break FrameStatus::Done;
            }
            if read < input.len() {
                if self.progress.compressed_blocks + self.progress.stored_blocks >= self.limits.blocks {
                    return Err(EncodeError::BlockLimit);
                }
                let count = (input.len() - read).min(self.options.block_bytes - self.filled);
                let end = self.filled + count;
                // Amortize allocation for owned blocks assembled from tiny producer spans.
                let extent = match self.plain {
                    #[cfg(feature = "alloc")]
                    Buffer::Owned(_) => end.next_power_of_two().min(
                        self.options
                            .content_size
                            .unwrap_or(self.options.block_bytes)
                            .min(self.options.block_bytes),
                    ),
                    Buffer::Borrowed(_) => end,
                };
                self.plain.reserve(extent).map_err(|_| EncodeError::Scratch)?;
                self.plain.view_mut()[self.filled..end].copy_from_slice(&input[read..read + count]);
                self.filled = end;
                read += count;
            }
            if self.filled == self.options.block_bytes || (final_input && self.filled > 0) {
                self.block()?;
            } else if final_input {
                self.end()?;
            } else {
                break FrameStatus::Input;
            }
        };
        Ok(EncodeStep { read, written, status })
    }

    fn admit(&mut self, packet: Packet) -> Result<(), EncodeError> {
        admit_packet(&mut self.progress, self.limits.output_bytes, &packet)?;
        self.pending = Some(packet);
        Ok(())
    }

    fn block(&mut self) -> Result<(), EncodeError> {
        let plain = &self.plain.view()[..self.filled];
        if self.options.content_checksum {
            self.hash.update(plain);
        }
        let compressed = if self.options.strategy == EncodeStrategy::Fast && plain.len() >= 13 {
            self.candidate
                .reserve(plain.len() - 1)
                .map_err(|_| EncodeError::Scratch)?;
            self.positions.reserve(MATCH_SLOTS).map_err(|_| EncodeError::Scratch)?;
            let (positions, _) = self
                .positions
                .view_mut()
                .split_first_chunk_mut()
                .expect("admitted positions");
            if self.legacy {
                encode_legacy_block(plain, self.candidate.view_mut(), positions)
            } else {
                encode_block_with_dictionary(plain, self.candidate.view_mut(), positions, self.history.bytes())
            }
        } else {
            None
        };
        let bytes = match compressed {
            Some(length) => &self.candidate.view()[..length],
            None => plain,
        };
        let packet = if self.legacy && compressed.is_none() {
            Packet::legacy_literal(bytes.len())
        } else {
            Packet::block(bytes, compressed.is_some(), self.options.block_checksum)
        };
        self.admit(packet)?;
        // Another block can follow only a full one. Its suffix entirely replaces the old window,
        // including when the current packet stores plaintext.
        if self.options.strategy == EncodeStrategy::Fast && self.filled == self.options.block_bytes {
            self.history.set_linked(&self.plain.view()[..self.filled])?;
        }
        if self.legacy || compressed.is_some() {
            self.progress.compressed_blocks += 1;
        } else {
            self.progress.stored_blocks += 1;
        }
        Ok(())
    }

    fn end(&mut self) -> Result<(), EncodeError> {
        if !self.legacy {
            self.admit(footer(self.options.content_checksum, &self.hash))?;
        }
        self.footer = true;
        Ok(())
    }
}

#[cfg(feature = "alloc")]
impl FrameEncoder<'static> {
    pub(super) fn copy_owned(&self) -> Self {
        Self {
            options: self.options,
            legacy: self.legacy,
            limits: self.limits,
            progress: self.progress,
            plain: Buffer::Owned(self.plain.view().to_vec()),
            candidate: Buffer::Owned(self.candidate.view().to_vec()),
            positions: Buffer::Owned(self.positions.view().to_vec()),
            history: match self.history {
                History::Linked { length, .. } => History::Linked {
                    buffer: Buffer::Owned(self.history.bytes().to_vec()),
                    length,
                },
                _ => History::Owned(self.history.bytes().to_vec()),
            },
            filled: self.filled,
            pending: self.pending.clone(),
            hash: self.hash.clone(),
            final_remaining: self.final_remaining,
            footer: self.footer,
            failed: self.failed,
        }
    }

    /// Acquire scratch lazily. Stored encoding does not allocate a match table or candidate.
    /// # Errors
    /// Refuses the same descriptor, size, and header limits as the borrowed constructor.
    pub fn owned(options: EncodeOptions, limits: EncodeLimits) -> Result<Self, EncodeError> {
        Self::owned_with_dictionary(options, limits, EncodeDictionary { id: None, bytes: &[] })
    }

    /// Open a legacy writer with lazily allocated scratch.
    /// # Errors
    /// Refuses an output limit smaller than the four-byte header.
    pub fn owned_legacy(limits: EncodeLimits) -> Result<Self, EncodeError> {
        Self::open(
            legacy_options(),
            limits,
            Buffer::Owned(alloc::vec::Vec::new()),
            Buffer::Owned(alloc::vec::Vec::new()),
            Buffer::Owned(alloc::vec::Vec::new()),
            FrameLayout::Legacy,
            History::Borrowed(&[]),
        )
    }

    /// Open an owned linked writer with an optional preset for its first block.
    /// # Errors
    /// Refuses invalid framing, exceeded limits, or a history allocation failure.
    pub fn owned_linked(
        options: EncodeOptions,
        limits: EncodeLimits,
        dictionary: EncodeDictionary<'_>,
    ) -> Result<Self, EncodeError> {
        let mut writer = Self::open(
            options,
            limits,
            Buffer::Owned(alloc::vec::Vec::new()),
            Buffer::Owned(alloc::vec::Vec::new()),
            Buffer::Owned(alloc::vec::Vec::new()),
            FrameLayout::Modern(dictionary.id),
            History::Linked {
                buffer: Buffer::Owned(alloc::vec::Vec::new()),
                length: 0,
            },
        )?;
        if options.strategy == EncodeStrategy::Fast {
            writer.history.set_linked(dictionary.bytes)?;
        }
        Ok(writer)
    }

    /// Copy the preset suffix and acquire other scratch lazily.
    /// # Errors
    /// Refuses invalid framing, exceeded limits, or a history allocation failure.
    pub fn owned_with_dictionary(
        options: EncodeOptions,
        limits: EncodeLimits,
        dictionary: EncodeDictionary<'_>,
    ) -> Result<Self, EncodeError> {
        let mut encoder = Self::open(
            options,
            limits,
            Buffer::Owned(alloc::vec::Vec::new()),
            Buffer::Owned(alloc::vec::Vec::new()),
            Buffer::Owned(alloc::vec::Vec::new()),
            FrameLayout::Modern(dictionary.id),
            History::Borrowed(&[]),
        )?;
        encoder.history = History::Owned(snapshot_history(dictionary.bytes)?);
        Ok(encoder)
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod parallel;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use parallel::{
    ParallelEncodeError, encode_frame_parallel, encode_frame_parallel_linked, encode_frame_parallel_with_dictionary,
    encode_legacy_frame_parallel,
};

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod threaded;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use threaded::ParallelFrameEncoder;

#[cfg(test)]
mod tests;
