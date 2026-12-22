//! Ordered BZh1 writer with finite owned scratch and caller-owned input and output spans.

mod block;

use super::Counters;
use alloc::vec::Vec;
use block::{Block, Blocks, transform_capacity};
use core::mem::{MaybeUninit, size_of};

/// The first run-length transform of 64 KiB fits a BZh1 block even in the worst case.
pub const INPUT_BLOCK_BYTES: usize = 65_536;
const OUTPUT_SPAN: usize = 65_536;
// With at most 81,920 transformed bytes, nine bits per symbol, and bounded framing,
/// one complete encoded block fits this packet, including any carried bits.
const PACKET_BYTES: usize = 128 * 1024;
const EMPTY_BYTES: usize = 14;

/// Cumulative policy for one complete member.
#[derive(Clone, Copy, Debug)]
pub struct EncodeLimits {
    /// Maximum consumed plaintext extent.
    pub input_bytes: u64,
    /// Maximum admitted plaintext work, independent of the source limit.
    pub decoded_bytes: u64,
    /// Maximum encoded bytes delivered.
    pub output_bytes: u64,
    /// Maximum nonempty data blocks.
    pub blocks: u32,
    /// Maximum owned logical workspace, including the state, excluding caller spans.
    pub memory_bytes: usize,
    /// Maximum sorting, symbol and bit work.
    pub steps: u64,
}

impl Default for EncodeLimits {
    fn default() -> Self {
        Self {
            input_bytes: 64 * 1024 * 1024,
            decoded_bytes: 64 * 1024 * 1024,
            output_bytes: 16 * 1024 * 1024,
            blocks: 4096,
            memory_bytes: 8 * 1024 * 1024,
            steps: 256 * 1024 * 1024,
        }
    }
}

/// A successful writer call either needs a span, pauses between packets, or reached completion.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EncodeNeed {
    /// All offered nonfinal input was consumed.
    Input,
    /// Offer another output span and the same unconsumed input.
    Output,
    /// A complete packet drained. Resume with the unconsumed suffix.
    Yield,
    /// The member CRC and final padding have drained.
    Done,
}

/// Successful input and output prefixes from one step.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct EncodeStep {
    /// Plaintext accepted from this input span.
    pub read: usize,
    /// Encoded bytes written into this output span.
    pub written: usize,
    /// Next resource or state.
    pub need: EncodeNeed,
}

/// Cumulative receipt after the last successful call.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct EncodeProgress {
    /// Plaintext acquired and charged as decoded work.
    pub input_bytes: u64,
    /// Encoded bytes written into caller spans.
    pub output_bytes: u64,
    /// Complete data blocks prepared.
    pub blocks: u32,
    /// Sorting, symbol and bit work charged so far.
    pub steps: u64,
}

/// A refusal ends the encoder. Bytes from earlier successful calls may hold an incomplete member.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EncodeError {
    /// A source, decoded, output, block, memory or work limit was exceeded.
    Budget,
    /// The memory allocator refused the admitted workspace.
    Allocation,
    /// A previously offered final suffix changed extent or finality.
    FinalInput,
    /// The writer stopped at an earlier failure.
    Failed,
}

pub(super) fn zeroed<T: Default + Clone>(length: usize) -> Result<Vec<T>, EncodeError> {
    let mut buffer = Vec::new();
    buffer.try_reserve_exact(length).map_err(|_| EncodeError::Allocation)?;
    buffer.resize(length, T::default());
    Ok(buffer)
}

fn charge(work: &mut Counters, count: usize) -> Result<(), EncodeError> {
    work.step(count as u64).map_err(|_| EncodeError::Budget)
}

/// A packet owns completed bytes and carries the unfinished byte across block boundaries.
#[derive(Clone, Debug)]
struct Bits {
    bytes: Vec<u8>,
    at: usize,
    end: usize,
    pending: u8,
    width: u32,
}

impl Bits {
    fn new(capacity: usize) -> Result<Self, EncodeError> {
        Ok(Self {
            bytes: zeroed(capacity)?,
            at: 0,
            end: 0,
            pending: 0,
            width: 0,
        })
    }

    fn available(&self) -> usize {
        self.end - self.at
    }

    fn write(&mut self, mut width: u32, value: u32, work: &mut Counters) -> Result<(), EncodeError> {
        charge(work, width as usize)?;
        while width != 0 {
            let count = width.min(8 - self.width);
            width -= count;
            let mask = (1 << count) - 1;
            self.pending = ((u32::from(self.pending) << count) | ((value >> width) & mask)) as u8;
            self.width += count;
            if self.width == 8 {
                *self.bytes.get_mut(self.end).ok_or(EncodeError::Budget)? = self.pending;
                self.end += 1;
                self.pending = 0;
                self.width = 0;
            }
        }
        Ok(())
    }

    fn pad(&mut self, work: &mut Counters) -> Result<(), EncodeError> {
        if self.width != 0 {
            self.write(8 - self.width, 0, work)?;
        }
        Ok(())
    }

    fn drain(&mut self, output: &mut [u8]) {
        output.copy_from_slice(&self.bytes[self.at..self.at + output.len()]);
        self.at += output.len();
        if self.at == self.end {
            self.at = 0;
            self.end = 0;
        }
    }
}

fn frame(bits: &mut Bits, block: &Block<'_>, work: &mut Counters) -> Result<(), EncodeError> {
    bits.write(24, 0x0031_4159, work)?;
    bits.write(24, 0x0026_5359, work)?;
    bits.write(32, block.checksum, work)?;
    bits.write(1, 0, work)?;
    bits.write(24, block.origin as u32, work)?;

    let mut groups = [0u16; 16];
    let mut flags = 0;
    for &byte in block.alphabet {
        let group = byte >> 4;
        flags |= 1 << (15 - group);
        groups[usize::from(group)] |= 1 << (15 - (byte & 15));
    }
    bits.write(16, flags, work)?;
    for group in groups {
        if group != 0 {
            bits.write(16, u32::from(group), work)?;
        }
    }

    // Two identical fixed-width canonical tables use the symbol number as its code.
    // Every group of up to 50 symbols can select the first table.
    let alphabet = block.alphabet.len() + 2;
    let width = (alphabet as u32 - 1).ilog2() + 1;
    let selectors = block.symbols.len().div_ceil(50);
    bits.write(3, 2, work)?;
    bits.write(15, selectors as u32, work)?;
    for _ in 0..selectors {
        bits.write(1, 0, work)?;
    }
    for _ in 0..2 {
        bits.write(5, width, work)?;
        for _ in 0..alphabet {
            bits.write(1, 0, work)?;
        }
    }
    for &symbol in block.symbols {
        bits.write(width, u32::from(symbol), work)?;
    }
    Ok(())
}

/// Finish one member after the last block's carried bits.
fn footer(bits: &mut Bits, combined: u32, work: &mut Counters) -> Result<(), EncodeError> {
    bits.write(24, 0x0017_7245, work)?;
    bits.write(24, 0x0038_5090, work)?;
    bits.write(32, combined, work)?;
    bits.pad(work)
}

/// Size of the little-endian prepared-block header before the alphabet and MTF symbols.
pub const BLOCK_HEADER_BYTES: usize = 24;
/// Largest prepared-block record, for a whole 64 KiB plaintext span.
pub const BLOCK_RECORD_BYTES: usize = BLOCK_HEADER_BYTES + 256 + 2 * (transform_capacity(INPUT_BLOCK_BYTES) + 1);

/// Reusable BZh1 block preparation for a Worker that leaves bit framing to its caller.
#[derive(Clone, Debug)]
pub struct Preparation {
    maximum: usize,
    blocks: Blocks,
}

impl Preparation {
    /// Allocate the work arrays for one nonempty block.
    /// # Errors
    /// Refuses unsupported extents or an allocation failure.
    pub fn new(maximum: usize) -> Result<Self, EncodeError> {
        if !(1..=INPUT_BLOCK_BYTES).contains(&maximum) {
            return Err(EncodeError::Budget);
        }
        Ok(Self {
            maximum,
            blocks: Blocks::new(transform_capacity(maximum))?,
        })
    }

    /// Prepare a block into an owned record without publishing any bytes on failure.
    /// # Errors
    /// Refuses an empty or oversized source, a short destination or exhaustion of the work grant.
    pub fn prepare(
        &mut self,
        input: &[u8],
        output: &mut [MaybeUninit<u8>],
        max_steps: u64,
    ) -> Result<usize, EncodeError> {
        if input.is_empty() || input.len() > self.maximum {
            return Err(EncodeError::Budget);
        }
        let mut work = Counters {
            max_steps,
            ..Counters::default()
        };
        let block = self.blocks.prepare(input, &mut work)?;
        let offset = BLOCK_HEADER_BYTES + block.alphabet.len();
        let written = offset + 2 * block.symbols.len();
        if output.len() < written {
            return Err(EncodeError::Budget);
        }
        put(&mut output[..4], &(block.origin as u32).to_le_bytes());
        put(&mut output[4..8], &block.checksum.to_le_bytes());
        put(&mut output[8..12], &(block.alphabet.len() as u32).to_le_bytes());
        put(&mut output[12..16], &(block.symbols.len() as u32).to_le_bytes());
        put(&mut output[16..BLOCK_HEADER_BYTES], &work.steps.to_le_bytes());
        put(&mut output[BLOCK_HEADER_BYTES..offset], block.alphabet);
        for (word, symbol) in output[offset..written].chunks_exact_mut(2).zip(block.symbols) {
            put(word, &symbol.to_le_bytes());
        }
        Ok(written)
    }
}

/// Write the checked prefix without reading allocator-owned uninitialized bytes.
fn put(span: &mut [MaybeUninit<u8>], bytes: &[u8]) {
    for (slot, byte) in span.iter_mut().zip(bytes) {
        slot.write(*byte);
    }
}

/// A streaming BZh1 encoder. The writer holds one plaintext block, its preparation workspace,
/// and one encoded packet. It never retains a borrowed input or output slice after `step`.
#[derive(Clone, Debug)]
pub struct Writer {
    limits: EncodeLimits,
    progress: EncodeProgress,
    work: Counters,
    plain: Vec<u8>,
    block: Option<Blocks>,
    bits: Option<Bits>,
    combined: u32,
    final_remaining: Option<usize>,
    footer: bool,
    failed: bool,
}

impl Writer {
    /// Open an encoder. Block scratch is allocated only after the first nonempty input.
    /// # Errors
    /// The workspace must hold the fixed state before any input is admitted.
    pub fn new(limits: EncodeLimits) -> Result<Self, EncodeError> {
        if limits.memory_bytes < size_of::<Self>() {
            return Err(EncodeError::Budget);
        }
        Ok(Self {
            limits,
            progress: EncodeProgress::default(),
            work: Counters {
                max_steps: limits.steps,
                ..Counters::default()
            },
            plain: Vec::new(),
            block: None,
            bits: None,
            combined: 0,
            final_remaining: None,
            footer: false,
            failed: false,
        })
    }

    /// Inspect the latest successful work receipt.
    #[must_use]
    pub const fn progress(&self) -> EncodeProgress {
        self.progress
    }

    /// Logical owned workspace. Allocator overhead and caller spans are separate.
    #[must_use]
    pub fn workspace_bytes(&self) -> usize {
        size_of::<Self>()
            + self.bits.as_ref().map_or(0, |bits| bits.bytes.len())
            + self.block.as_ref().map_or(0, |_| {
                INPUT_BLOCK_BYTES + Blocks::heap_bytes(transform_capacity(INPUT_BLOCK_BYTES))
            })
    }

    /// Only mark a span ending at physical EOF as final. After a partial call,
    /// re-offer its unconsumed suffix with the same final flag.
    /// # Errors
    /// Returns a terminal refusal on budget, allocation, or final-input failure.
    /// Output from that call is scratch. Previously returned bytes may form an incomplete member.
    pub fn step(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<EncodeStep, EncodeError> {
        if self.failed {
            return Err(EncodeError::Failed);
        }
        let result = if self
            .final_remaining
            .is_some_and(|size| !final_input || size != input.len())
        {
            Err(EncodeError::FinalInput)
        } else if input.len() as u64
            > self.limits.input_bytes.min(self.limits.decoded_bytes) - self.progress.input_bytes
        {
            Err(EncodeError::Budget)
        } else {
            self.drive(input, output, final_input)
        };
        match result {
            Ok(step) => {
                self.progress.input_bytes += step.read as u64;
                self.progress.output_bytes += step.written as u64;
                self.progress.steps = self.work.steps;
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
        let mut read = 0;
        if self.bits.as_ref().is_none_or(|bits| bits.available() == 0) && !self.footer {
            if !input.is_empty() {
                if self.progress.blocks == self.limits.blocks {
                    return Err(EncodeError::Budget);
                }
                if self.block.is_none() {
                    self.open_block()?;
                }
                read = input.len().min(INPUT_BLOCK_BYTES - self.plain.len());
                self.plain.extend_from_slice(&input[..read]);
            }
            if !self.plain.is_empty() && (self.plain.len() == INPUT_BLOCK_BYTES || final_input) {
                let block = self
                    .block
                    .as_mut()
                    .expect("admitted writer block")
                    .prepare(&self.plain, &mut self.work)?;
                let bits = self.bits.as_mut().expect("admitted writer packet");
                if self.progress.blocks == 0 {
                    bits.write(32, 0x425a_6831, &mut self.work)?;
                }
                frame(bits, &block, &mut self.work)?;
                self.combined = self.combined.rotate_left(1) ^ block.checksum;
                self.progress.blocks += 1;
                self.plain.clear();
            } else if final_input {
                if self.bits.is_none() {
                    self.open_bits(EMPTY_BYTES)?;
                }
                let bits = self.bits.as_mut().expect("admitted writer packet");
                footer(bits, self.combined, &mut self.work)?;
                self.footer = true;
            } else {
                return Ok(EncodeStep {
                    read,
                    written: 0,
                    need: EncodeNeed::Input,
                });
            }
        }

        let bits = self.bits.as_mut().expect("prepared writer packet");
        let written = bits.available().min(output.len()).min(OUTPUT_SPAN);
        if written as u64 > self.limits.output_bytes - self.progress.output_bytes {
            return Err(EncodeError::Budget);
        }
        bits.drain(&mut output[..written]);
        let need = if bits.available() != 0 {
            EncodeNeed::Output
        } else if self.footer {
            EncodeNeed::Done
        } else if read == input.len() && !final_input {
            EncodeNeed::Input
        } else {
            EncodeNeed::Yield
        };
        Ok(EncodeStep { read, written, need })
    }

    fn open_bits(&mut self, capacity: usize) -> Result<(), EncodeError> {
        if size_of::<Self>() + capacity > self.limits.memory_bytes {
            return Err(EncodeError::Budget);
        }
        let mut bits = Bits::new(capacity)?;
        bits.write(32, 0x425a_6831, &mut self.work)?;
        self.bits = Some(bits);
        Ok(())
    }

    fn open_block(&mut self) -> Result<(), EncodeError> {
        let capacity = transform_capacity(INPUT_BLOCK_BYTES);
        if size_of::<Self>() + INPUT_BLOCK_BYTES + Blocks::heap_bytes(capacity) + PACKET_BYTES
            > self.limits.memory_bytes
        {
            return Err(EncodeError::Budget);
        }
        self.plain
            .try_reserve_exact(INPUT_BLOCK_BYTES)
            .map_err(|_| EncodeError::Allocation)?;
        self.block = Some(Blocks::new(capacity)?);
        self.bits = Some(Bits::new(PACKET_BYTES)?);
        Ok(())
    }
}

#[cfg(test)]
mod tests;

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod parallel;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use parallel::{ParallelEncodeError, ParallelEncodeResult, ParallelWriter, encode_parallel};
