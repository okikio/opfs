//! One bounded BZip2 member with verified-block output and a separate physical EOF check.

use super::{Bzip, Counters, DECODED, STEPS, Status, Tree};
use alloc::vec::Vec;

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod parallel;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use parallel::{ParallelError, ParallelResult, decode_parallel};

const WINDOW: usize = 4096;
const TREES: usize = 6;
const SYMBOLS: usize = 258;
const SELECTORS: usize = 32767;
const BLOCK_MAGIC: u64 = 0x3141_5926_5359;
const END_MAGIC: u64 = 0x1772_4538_5090;
const QUANTUM: u64 = 4096;
const OUTPUT_SPAN: u64 = 65536;

/// Cumulative admission. The decoded-work budget includes transform, verification and output replay.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Compressed source bytes, including the entire footer.
    pub input_bytes: u64,
    /// Total intermediate and final decoded bytes charged by the block codec.
    pub decoded_bytes: u64,
    /// Plaintext bytes handed to the caller.
    pub output_bytes: u64,
    /// Maximum advertised block size in transformed bytes.
    pub block_bytes: u32,
    /// Total data blocks.
    pub blocks: u32,
    /// Maximum logical workspace bytes, excluding the caller's spans and allocator overhead.
    pub memory_bytes: usize,
    /// Work steps for bits, table construction, transform, verification and replay.
    pub steps: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            input_bytes: 64 * 1024 * 1024,
            decoded_bytes: 64 * 1024 * 1024,
            output_bytes: 16 * 1024 * 1024,
            block_bytes: 900_000,
            blocks: 4096,
            memory_bytes: 8 * 1024 * 1024,
            steps: 256 * 1024 * 1024,
        }
    }
}

/// Progress after a successful call, including compressed bytes retained for lookahead.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Progress {
    /// Source bytes acquired by the decoder, including prefetched bits.
    pub input_bytes: u64,
    /// Work charged to the transform, verification and replay stages.
    pub decoded_bytes: u64,
    /// Plaintext already written to caller-owned spans.
    pub output_bytes: u64,
    /// Advertised transformed block capacity, or zero before the header.
    pub block_bytes: u32,
    /// Data blocks whose markers have been consumed.
    pub blocks: u32,
    /// Data blocks whose plaintext CRC matched.
    pub verified_blocks: u32,
    /// Cumulative work charged by the parser and block kernel.
    pub steps: u64,
}

/// Errors retire the reader. Bytes written by earlier successful calls stay valid.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    /// The BZh signature or advertised compression level is invalid.
    Header,
    /// A block boundary carries neither a block marker nor a stream footer.
    Marker,
    /// The inverse BWT origin lies outside the transformed block.
    Origin,
    /// The block declares an empty byte alphabet.
    Alphabet,
    /// The Huffman selector count or move-to-front index is invalid.
    Selectors,
    /// A code width or canonical Huffman table has no valid representation.
    Huffman,
    /// A block kernel rejected the transform. The value is the kernel's error number.
    Block(i32),
    /// The block CRC disagrees with its plaintext.
    BlockChecksum,
    /// The stream CRC disagrees with the combined block CRCs.
    StreamChecksum,
    /// The stream uses the legacy randomized block profile.
    Randomized,
    /// A terminal padding bit is nonzero.
    Padding,
    /// Bytes follow the complete member.
    Trailing,
    /// Physical EOF arrived before the member finished.
    Truncated,
    /// The operation exceeds its input, decoded, output, memory, block or step allowance.
    Budget,
    /// A suffix of a final input span was offered with changed length or finality.
    FinalInput,
    /// The reader was retired by an earlier failure.
    Failed,
}

/// A step either needs more input, needs more output space, yields between bounded work units, or completes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Need {
    /// All offered bytes were consumed.
    Input,
    /// Supply another output span, along with the same unconsumed input suffix.
    Output,
    /// Resume with the unconsumed suffix after a work checkpoint.
    Yield,
    /// The verified block may be replayed on the next call.
    Block {
        /// Plaintext bytes in the verified block, before any output from it is written.
        bytes: u64,
    },
    /// The complete member CRC, padding and physical EOF were verified.
    Done,
}

/// The acquired input prefix and the verified output prefix from one call.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Step {
    /// Bytes acquired from the input span in this call.
    pub read: usize,
    /// Bytes written to the output span in this call.
    pub written: usize,
    /// The next action for the caller.
    pub need: Need,
}

/// The borrowed input ends at the call boundary. Retain only the unread bits in this bounded window.
#[derive(Clone, Debug)]
struct Window {
    bytes: [u8; WINDOW],
    len: usize,
    bit: usize,
}

impl Window {
    const fn new() -> Self {
        Self {
            bytes: [0; WINDOW],
            len: 0,
            bit: 0,
        }
    }

    const fn available(&self) -> usize {
        self.len * 8 - self.bit
    }

    /// Keep the low unread bits of the first byte and preserve any complete bytes beyond it.
    fn refill(&mut self, input: &[u8], read: &mut usize, fetch: usize) {
        let discard = self.bit / 8;
        self.bytes.copy_within(discard..self.len, 0);
        self.len -= discard;
        self.bit %= 8;
        let count = fetch.min(WINDOW - self.len).min(input.len() - *read);
        self.bytes[self.len..self.len + count].copy_from_slice(&input[*read..*read + count]);
        self.len += count;
        *read += count;
    }

    fn field(&mut self, width: usize, input: &[u8], read: &mut usize) -> Option<u64> {
        if self.available() < width {
            self.refill(input, read, (width - self.available()).div_ceil(8));
        }
        if self.available() < width {
            return None;
        }
        if width == 0 {
            return Some(0);
        }
        let end = self.bit + width;
        let mut packed = 0u64;
        for &byte in &self.bytes[self.bit / 8..end.div_ceil(8)] {
            packed = (packed << 8) | u64::from(byte);
        }
        self.bit = end;
        Some((packed >> ((8 - end % 8) % 8)) & ((1 << width) - 1))
    }
}

#[derive(Clone, Copy, Debug)]
enum Phase {
    Header,
    Magic,
    BlockCrc,
    Randomized,
    Origin,
    Groups,
    Alphabet,
    Tables,
    SelectorCount,
    Selectors,
    LengthStart,
    LengthFlag,
    LengthDelta,
    Symbols,
    Invert,
    Verify,
    Emit,
    StreamCrc,
    Padding,
    End,
}

/// Drive a single non-randomized member over finite input and output spans. The reader holds a
/// transformed block in memory, verifies it and replays it without allocating expanded plaintext.
#[derive(Clone, Debug)]
pub struct Decoder {
    limits: Limits,
    progress: Progress,
    phase: Phase,
    window: Window,
    block: Option<Bzip>,
    crc: u32,
    combined: u32,
    origin: u32,
    groups: u16,
    alphabet: [u8; 256],
    alphabet_len: usize,
    selectors: Vec<u8>,
    selector_count: usize,
    selector_order: [u8; TREES],
    selector_index: usize,
    lengths: [u8; TREES * SYMBOLS],
    lengths_len: usize,
    tree_count: usize,
    width: u8,
    longest: u8,
    remaining: u64,
    final_remaining: Option<usize>,
    failed: bool,
}

impl Decoder {
    /// Admit fixed framing scratch. Block allocation stays deferred until the first data block.
    /// # Errors
    /// Refuses insufficient workspace or a configured block size beyond level 9.
    pub fn new(limits: Limits) -> Result<Self, Error> {
        if limits.block_bytes > 900_000 || limits.memory_bytes < size_of::<Self>() {
            return Err(Error::Budget);
        }
        Ok(Self {
            limits,
            progress: Progress::default(),
            phase: Phase::Header,
            window: Window::new(),
            block: None,
            crc: 0,
            combined: 0,
            origin: 0,
            groups: 0,
            alphabet: [0; 256],
            alphabet_len: 0,
            selectors: Vec::new(),
            selector_count: 0,
            selector_order: [0, 1, 2, 3, 4, 5],
            selector_index: 0,
            lengths: [0; TREES * SYMBOLS],
            lengths_len: 0,
            tree_count: 0,
            width: 0,
            longest: 0,
            remaining: 0,
            final_remaining: None,
            failed: false,
        })
    }

    /// Observe cumulative work and verified block counts after the last successful step.
    #[must_use]
    pub const fn progress(&self) -> Progress {
        self.progress
    }

    /// Conservative logical workspace admitted for the current decoder state.
    #[must_use]
    pub fn workspace_bytes(&self) -> usize {
        if self.block.is_some() {
            self.block_workspace_bytes()
        } else {
            size_of::<Self>()
        }
    }

    /// Decode with caller-owned input and output. Mark only input ending at physical EOF as final.
    /// When a call stops early, pass its unconsumed suffix to the next call with the same finality.
    /// # Errors
    /// Rejects malformed framing, checksum failures, exceeded budgets and inconsistent final input.
    /// The call's output is scratch on error. Earlier verified-block output stays valid.
    pub fn step(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<Step, Error> {
        self.step_mode::<false>(input, output, final_input)
    }

    fn step_mode<const BEFORE_INVERT: bool>(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
    ) -> Result<Step, Error> {
        if self.failed {
            return Err(Error::Failed);
        }
        let previous = self.progress;
        let result = if self
            .final_remaining
            .is_some_and(|size| !final_input || size != input.len())
        {
            Err(Error::FinalInput)
        } else if input.len() as u64 > self.limits.input_bytes - self.progress.input_bytes {
            Err(Error::Budget)
        } else {
            self.drive::<BEFORE_INVERT>(input, output, final_input)
        };
        match result {
            Ok(step) => {
                self.progress.input_bytes += step.read as u64;
                if final_input {
                    self.final_remaining = Some(input.len() - step.read);
                }
                Ok(step)
            }
            Err(error) => {
                self.failed = true;
                self.progress = previous;
                Err(error)
            }
        }
    }

    fn charge(&mut self, steps: u64) -> Result<(), Error> {
        if steps > self.limits.steps - self.progress.steps {
            return Err(Error::Budget);
        }
        self.progress.steps += steps;
        Ok(())
    }

    /// Admit the worst-case logical block storage, including both selector copies and table
    /// construction while the previous block still owns its tables.
    fn block_workspace_bytes(&self) -> usize {
        size_of::<Self>()
            + self.progress.block_bytes as usize * size_of::<u32>()
            + 2 * SELECTORS
            + 2 * TREES * (size_of::<Tree>() + SYMBOLS * size_of::<u16>())
    }

    fn open_block(&mut self) -> Result<(), Error> {
        if self.block_workspace_bytes() > self.limits.memory_bytes {
            return Err(Error::Budget);
        }
        self.block = Some(Bzip::new(self.progress.block_bytes));
        Ok(())
    }

    fn drive<const BEFORE_INVERT: bool>(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
    ) -> Result<Step, Error> {
        let mut read = 0;
        let mut written = 0;
        let checkpoint = self.progress.steps.saturating_add(QUANTUM);
        macro_rules! field {
            ($width:expr) => {{
                let width = $width;
                let Some(value) = self.window.field(width, input, &mut read) else {
                    break Need::Input;
                };
                self.charge(width as u64)?;
                value
            }};
        }
        let need = loop {
            if self.progress.steps >= checkpoint && !matches!(self.phase, Phase::End) {
                break Need::Yield;
            }
            match self.phase {
                Phase::Header => {
                    let header = field!(32);
                    let level = header as u8;
                    if header >> 8 != 0x425a68 || !(b'1'..=b'9').contains(&level) {
                        return Err(Error::Header);
                    }
                    self.progress.block_bytes = u32::from(level - b'0') * 100_000;
                    if self.progress.block_bytes > self.limits.block_bytes {
                        return Err(Error::Budget);
                    }
                    self.phase = Phase::Magic;
                }
                Phase::Magic => match field!(48) {
                    BLOCK_MAGIC => {
                        if self.progress.blocks == self.limits.blocks {
                            return Err(Error::Budget);
                        }
                        self.progress.blocks += 1;
                        self.phase = Phase::BlockCrc;
                    }
                    END_MAGIC => {
                        self.phase = Phase::StreamCrc;
                        if BEFORE_INVERT {
                            // The buffered driver joins earlier verification jobs before checking the footer.
                            break Need::Yield;
                        }
                    }
                    _ => return Err(Error::Marker),
                },
                Phase::BlockCrc => {
                    self.crc = field!(32) as u32;
                    self.phase = Phase::Randomized;
                }
                Phase::Randomized => {
                    if field!(1) != 0 {
                        return Err(Error::Randomized);
                    }
                    self.phase = Phase::Origin;
                }
                Phase::Origin => {
                    self.origin = field!(24) as u32;
                    if self.origin >= self.progress.block_bytes {
                        return Err(Error::Origin);
                    }
                    if self.block.is_none() {
                        self.open_block()?;
                    }
                    self.phase = Phase::Groups;
                }
                Phase::Groups => {
                    self.groups = field!(16) as u16;
                    self.alphabet_len = 0;
                    self.phase = Phase::Alphabet;
                }
                Phase::Alphabet if self.groups != 0 => {
                    let group = self.groups.leading_zeros();
                    let mut used = field!(16) as u16;
                    self.groups &= !(0x8000 >> group);
                    while used != 0 {
                        let bit = used.leading_zeros();
                        used &= !(0x8000 >> bit);
                        self.alphabet[self.alphabet_len] = (group * 16 + bit) as u8;
                        self.alphabet_len += 1;
                    }
                }
                Phase::Alphabet => {
                    if self.alphabet_len == 0 {
                        return Err(Error::Alphabet);
                    }
                    self.phase = Phase::Tables;
                }
                Phase::Tables => {
                    self.tree_count = field!(3) as usize;
                    if !(2..=TREES).contains(&self.tree_count) {
                        return Err(Error::Selectors);
                    }
                    self.phase = Phase::SelectorCount;
                }
                Phase::SelectorCount => {
                    self.selector_count = field!(15) as usize;
                    if self.selector_count == 0 {
                        return Err(Error::Selectors);
                    }
                    self.selectors.clear();
                    self.selectors.reserve_exact(self.selector_count);
                    self.selector_order = [0, 1, 2, 3, 4, 5];
                    self.selector_index = 0;
                    self.phase = Phase::Selectors;
                }
                Phase::Selectors if self.selectors.len() < self.selector_count => {
                    if field!(1) == 0 {
                        self.charge(self.selector_index as u64 + 1)?;
                        let list = &mut self.selector_order[..=self.selector_index];
                        list.rotate_right(1);
                        self.selectors.push(list[0]);
                        self.selector_index = 0;
                    } else {
                        self.selector_index += 1;
                        if self.selector_index == self.tree_count {
                            return Err(Error::Selectors);
                        }
                    }
                }
                Phase::Selectors => {
                    self.lengths_len = 0;
                    self.phase = Phase::LengthStart;
                }
                Phase::LengthStart => {
                    self.width = field!(5) as u8;
                    self.longest = 0;
                    self.phase = Phase::LengthFlag;
                }
                Phase::LengthFlag => {
                    if !(1..=20).contains(&self.width) {
                        return Err(Error::Huffman);
                    }
                    if field!(1) != 0 {
                        self.phase = Phase::LengthDelta;
                        continue;
                    }
                    self.lengths[self.lengths_len] = self.width;
                    self.longest = self.longest.max(self.width);
                    self.lengths_len += 1;
                    let symbols = self.alphabet_len + 2;
                    if self.lengths_len % symbols == 0 {
                        self.charge(symbols as u64 * u64::from(self.longest))?;
                        if self.lengths_len == self.tree_count * symbols {
                            let block = self.block.as_mut().expect("admitted block");
                            if !block.start(
                                &self.alphabet[..self.alphabet_len],
                                &self.selectors,
                                &self.lengths[..self.lengths_len],
                                self.tree_count,
                                self.origin,
                            ) {
                                return Err(Error::Huffman);
                            }
                            self.phase = Phase::Symbols;
                        } else {
                            self.phase = Phase::LengthStart;
                        }
                    }
                }
                Phase::LengthDelta => {
                    self.width = if field!(1) == 0 { self.width + 1 } else { self.width - 1 };
                    self.phase = Phase::LengthFlag;
                }
                Phase::Symbols | Phase::Invert | Phase::Verify => {
                    let status = self.block_step(input, &mut read, checkpoint)?;
                    match status {
                        Status::NeedInput if read == input.len() => break Need::Input,
                        Status::NeedInput => continue,
                        Status::Yield => break Need::Yield,
                        Status::Done => {}
                        Status::Error(_) => unreachable!("block_step maps errors"),
                    }
                    let block = self.block.as_ref().expect("admitted block");
                    self.phase = match self.phase {
                        Phase::Symbols => {
                            if self.origin >= block.position() {
                                return Err(Error::Origin);
                            }
                            if BEFORE_INVERT {
                                // The buffered native driver owns this internal stop before any plaintext exists.
                                self.phase = Phase::Invert;
                                break Need::Block { bytes: 0 };
                            }
                            Phase::Invert
                        }
                        Phase::Invert => Phase::Verify,
                        Phase::Verify => {
                            self.finish_verification()?;
                            break Need::Block { bytes: self.remaining };
                        }
                        _ => unreachable!("only block phases run the block kernel"),
                    };
                }
                Phase::Emit => {
                    if self.remaining == 0 {
                        self.phase = Phase::Magic;
                        continue;
                    }
                    written = self.remaining.min(output.len() as u64).min(OUTPUT_SPAN) as usize;
                    if written != 0 {
                        self.replay(&mut output[..written])?;
                    }
                    break Need::Output;
                }
                Phase::StreamCrc => {
                    if field!(32) != u64::from(self.combined) {
                        return Err(Error::StreamChecksum);
                    }
                    self.phase = Phase::Padding;
                }
                Phase::Padding => {
                    let width = (8 - self.window.bit % 8) % 8;
                    if field!(width) != 0 {
                        return Err(Error::Padding);
                    }
                    self.phase = Phase::End;
                }
                Phase::End => {
                    if self.window.available() != 0 || read != input.len() {
                        return Err(Error::Trailing);
                    }
                    break if final_input { Need::Done } else { Need::Input };
                }
            }
        };
        if final_input && need == Need::Input {
            return Err(Error::Truncated);
        }
        Ok(Step { read, written, need })
    }

    /// Commit a verified transform to the member checksum before admitting any output.
    fn finish_verification(&mut self) -> Result<(), Error> {
        let block = self.block.as_ref().expect("admitted block");
        let (checksum, expanded) = (block.checksum(), block.expanded());
        self.commit_checksum(self.crc, checksum)?;
        self.remaining = expanded;
        self.phase = Phase::Emit;
        Ok(())
    }

    fn commit_checksum(&mut self, expected: u32, actual: u32) -> Result<(), Error> {
        if actual != expected {
            return Err(Error::BlockChecksum);
        }
        self.progress.verified_blocks += 1;
        self.combined = self.combined.rotate_left(1) ^ expected;
        Ok(())
    }

    fn counters(&self, checkpoint: u64, yield_on: bool) -> Counters {
        Counters {
            steps: self.progress.steps,
            next_yield: checkpoint,
            max_steps: self.limits.steps,
            decoded_left: self.limits.decoded_bytes - self.progress.decoded_bytes,
            yield_on,
            ..Counters::default()
        }
    }

    fn block_step(&mut self, input: &[u8], read: &mut usize, checkpoint: u64) -> Result<Status, Error> {
        let mut counters = self.counters(checkpoint, true);
        let block = self.block.as_mut().expect("admitted block");
        let status = match self.phase {
            Phase::Symbols => {
                if self.window.available() < 20 {
                    self.window.refill(input, read, WINDOW);
                }
                let offset = self.window.bit / 8;
                let status = block.symbols(
                    &self.window.bytes[offset..self.window.len],
                    (self.window.bit % 8) as u8,
                    &mut counters,
                );
                self.window.bit += counters.bits as usize;
                status
            }
            Phase::Invert => block.invert(&mut counters),
            Phase::Verify => block.verify(&mut counters),
            _ => unreachable!("only block phases run the block kernel"),
        };
        check_kernel(status)?;
        self.progress.steps = counters.steps;
        self.progress.decoded_bytes += counters.decoded;
        Ok(status)
    }

    /// Charge replay before mutating the output. The kernel sees one bounded span and never borrows it across calls.
    fn replay(&mut self, output: &mut [u8]) -> Result<(), Error> {
        let count = output.len() as u64;
        if count > self.limits.output_bytes - self.progress.output_bytes
            || count > self.limits.decoded_bytes - self.progress.decoded_bytes
        {
            return Err(Error::Budget);
        }
        self.charge(count)?;
        let mut counters = self.counters(u64::MAX, false);
        let status = self.block.as_mut().expect("verified block").emit(output, &mut counters);
        check_kernel(status)?;
        self.progress.steps = counters.steps;
        self.progress.output_bytes += count;
        self.progress.decoded_bytes += count;
        self.remaining -= count;
        Ok(())
    }
}

fn check_kernel(status: Status) -> Result<(), Error> {
    match status {
        Status::Error(STEPS | DECODED) => Err(Error::Budget),
        Status::Error(code) => Err(Error::Block(code)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests;
