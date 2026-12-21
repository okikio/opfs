//! Bounded DEFLATE decoding and stored or fixed encoding with caller-owned work buffers.
//!
//! `Decoder` never retains input or output buffers. It carries block and token state between calls, and
//! leaves bytes after the final block in the caller's input. Use `decode` to require a complete raw stream
//! or validate its zlib or gzip framing. The portable decoder uses caller-owned memory and no host APIs.

#[cfg(feature = "alloc")]
pub mod binding;
mod encode;
mod frame;
mod huffman;
mod matches;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod parallel;

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use parallel::{ParallelEncodeError, encode_fixed_parallel, encode_zlib_dictionary_parallel};

pub use encode::{
    EncodeError, EncodeLimits, FIXED_SCRATCH_BYTES, FixedEncoder, STORED_SCRATCH_BYTES, StoredEncoder,
    ZLIB_DICTIONARY_SCRATCH_BYTES, encode_fixed, encode_stored, stored_size,
};
pub use frame::{Format, FrameDecoder, decode, decode_gzip_members, decode_zlib_with_dictionary};
use huffman::{Alphabet, FIXED_DISTANCE, FIXED_LITERAL, Tree};
pub use matches::FIXED_MATCH_SLOTS;

const ORDER: [usize; 19] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LENGTHS: [usize; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_BITS: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DISTANCES: [usize; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
    8193, 12289, 16385, 24577,
];

/// Work ceilings for one decode operation. A member sequence shares one set of limits.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Maximum compressed bytes. Framed reads include the header and trailer.
    pub input_bytes: usize,
    /// Maximum decoded bytes, including bytes a streaming caller discards.
    pub output_bytes: usize,
    /// Maximum blocks, including empty blocks and blocks that require dynamic tables.
    pub blocks: usize,
}

/// A refusal from the decoder. Errors are terminal for a streaming state.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    /// History must be a power of two between 256 and 32768 bytes and fit any supplied dictionary.
    Window,
    /// A compressed byte would exceed the source limit.
    InputLimit,
    /// A block or symbol would exceed the decoded limit or exact output extent.
    OutputLimit,
    /// The caller's block limit would be exceeded.
    BlockLimit,
    /// Complete input ended before all required fields or the final block.
    Truncated,
    /// A block type is reserved or a stored-block length complement is invalid.
    Block,
    /// A dynamic Huffman tree has illegal lengths, repeats or end-of-block coverage.
    Tree,
    /// A Huffman code is absent or a decoded length/distance symbol is reserved.
    Code,
    /// A match refers to bytes outside the available history or declared window.
    Distance,
    /// A framing field is invalid.
    Header,
    /// The frame requires a preset dictionary that was not supplied.
    Dictionary,
    /// The framed CRC, decoded size or Adler-32 does not match.
    Checksum,
    /// Bytes follow the final block or member trailer.
    Trailing,
    /// A state that returned an error cannot be reused.
    Failed,
}

/// Why a successful step stopped.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    /// Supply more input, or report truncation if the source ended.
    Input,
    /// Supply a fresh output span. The state retains pending work.
    Output,
    /// The operation finished. Any unconsumed bytes belong to the caller.
    Done,
}

/// The prefix widths a step took from its borrowed spans.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Step {
    /// Input prefix acquired, including bytes that contain carried bits on decode.
    pub read: usize,
    /// Output prefix written.
    pub written: usize,
    /// The resource needed for the next step, or completion.
    pub status: Status,
}

#[derive(Clone, Copy, Debug, Default)]
struct Bits {
    value: u64,
    count: u8,
}

/// Reads one transaction at a time. A split token keeps its bytes and retries only that token.
struct Cursor<'a> {
    input: &'a [u8],
    at: usize,
    bits: Bits,
    used: u8,
}

impl Cursor<'_> {
    fn read(&mut self, width: u8) -> Result<u32, Error> {
        let needed = self.used + width;
        while self.bits.count < needed {
            let byte = *self.input.get(self.at).ok_or(Error::Truncated)?;
            self.bits.value |= u64::from(byte) << self.bits.count;
            self.bits.count += 8;
            self.at += 1;
        }
        let value = (self.bits.value >> self.used) & ((1u64 << width) - 1);
        self.used = needed;
        Ok(value as u32)
    }

    fn commit(&mut self) {
        self.bits.value >>= self.used;
        self.bits.count -= self.used;
        self.used = 0;
    }

    /// The previous transaction can leave only the unused bits of one byte.
    fn align(&mut self) {
        self.bits = Bits::default();
    }
}

#[derive(Clone, Copy, Debug)]
enum Phase {
    Block,
    StoredLength,
    Stored(usize),
    DynamicCounts,
    CodeLengths { at: usize, count: usize },
    Lengths(usize),
    Codes(bool),
    Literal(u8, bool),
    Match { distance: usize, left: usize, fixed: bool },
    Done,
}

/// Stateful RFC 1951 reader. Input and output can stop at any byte boundary.
pub struct Decoder<'a> {
    window: &'a mut [u8],
    raw: Raw,
}

#[derive(Clone, Debug)]
struct Raw {
    limits: Limits,
    phase: Phase,
    bits: Bits,
    last: bool,
    failed: bool,
    input: usize,
    output: usize,
    blocks: usize,
    head: usize,
    available: usize,
    literal: Tree,
    distance: Tree,
    lengths: [u8; 320],
    literals: usize,
    distances: usize,
}

impl<'a> Decoder<'a> {
    /// Borrow a history window and optionally seed it with the raw container's dictionary.
    ///
    /// The caller may use the same storage for another member after dropping this state. Only initialized
    /// dictionary and decoded bytes contribute to available history.
    ///
    /// # Errors
    ///
    /// Rejects a history size that is outside the supported window or cannot hold the dictionary.
    pub fn new(window: &'a mut [u8], dictionary: &[u8], limits: Limits) -> Result<Self, Error> {
        let raw = Raw::new(window, dictionary, limits)?;
        Ok(Self { window, raw })
    }

    /// Drive the decoder until input or output must be replenished, or until the final block ends.
    ///
    /// Advance both spans by the returned widths. Once the producer reaches EOF, `Status::Input` means
    /// a truncated stream. A caller can stop between steps and discard the state to cancel. To bound
    /// cancellation latency, supply bounded input and output spans along with finite per-member limits.
    ///
    /// # Errors
    ///
    /// Returns a terminal format or policy error. Discard this call's output on error. Already delivered
    /// streaming prefixes remain provisional until the caller validates the envelope and its trailer.
    pub fn step(&mut self, input: &[u8], output: &mut [u8]) -> Result<Step, Error> {
        self.raw.step(self.window, input, output)
    }
}

impl Raw {
    fn new(window: &mut [u8], dictionary: &[u8], limits: Limits) -> Result<Self, Error> {
        if !(256..=32768).contains(&window.len()) || !window.len().is_power_of_two() || dictionary.len() > window.len()
        {
            return Err(Error::Window);
        }
        window[..dictionary.len()].copy_from_slice(dictionary);
        let head = dictionary.len() & (window.len() - 1);
        Ok(Self {
            limits,
            phase: Phase::Block,
            bits: Bits::default(),
            last: false,
            failed: false,
            input: 0,
            output: 0,
            blocks: 0,
            head,
            available: dictionary.len(),
            literal: Tree::empty(),
            distance: Tree::empty(),
            lengths: [0; 320],
            literals: 0,
            distances: 0,
        })
    }

    fn step(&mut self, window: &mut [u8], input: &[u8], output: &mut [u8]) -> Result<Step, Error> {
        if self.failed {
            return Err(Error::Failed);
        }
        let allowed = input.len().min(self.limits.input_bytes - self.input);
        let mut cursor = Cursor {
            input: &input[..allowed],
            at: 0,
            bits: self.bits,
            used: 0,
        };
        let mut written = 0;
        let status = match self.drive(window, &mut cursor, output, &mut written) {
            Ok(status) => Ok(status),
            Err(Error::Truncated) if allowed == input.len() => Ok(Status::Input),
            Err(Error::Truncated) => Err(Error::InputLimit),
            Err(error) => Err(error),
        };
        self.bits = cursor.bits;
        self.input += cursor.at;
        self.failed = status.is_err();
        status.map(|status| Step {
            read: cursor.at,
            written,
            status,
        })
    }

    fn drive(
        &mut self,
        window: &mut [u8],
        cursor: &mut Cursor<'_>,
        out: &mut [u8],
        written: &mut usize,
    ) -> Result<Status, Error> {
        loop {
            match self.phase {
                Phase::Block => {
                    if self.blocks == self.limits.blocks {
                        return Err(Error::BlockLimit);
                    }
                    let header = cursor.read(3)?;
                    cursor.commit();
                    self.blocks += 1;
                    self.last = header & 1 != 0;
                    self.phase = match header >> 1 {
                        0 => {
                            cursor.align();
                            Phase::StoredLength
                        }
                        1 => Phase::Codes(true),
                        2 => Phase::DynamicCounts,
                        _ => return Err(Error::Block),
                    };
                }
                Phase::StoredLength => {
                    let words = cursor.read(32)?;
                    cursor.commit();
                    let size = words as u16;
                    if size != !(words >> 16) as u16 {
                        return Err(Error::Block);
                    }
                    self.admit(usize::from(size))?;
                    self.phase = Phase::Stored(usize::from(size));
                }
                Phase::Stored(left) => {
                    if left == 0 {
                        self.end_block(cursor);
                        continue;
                    }
                    if *written == out.len() {
                        return Ok(Status::Output);
                    }
                    let count = left.min(out.len() - *written).min(cursor.input.len() - cursor.at);
                    if count == 0 {
                        return Err(Error::Truncated);
                    }
                    let bytes = &cursor.input[cursor.at..cursor.at + count];
                    out[*written..*written + count].copy_from_slice(bytes);
                    self.retain(window, bytes);
                    *written += count;
                    cursor.at += count;
                    self.phase = Phase::Stored(left - count);
                }
                Phase::DynamicCounts => {
                    let counts = cursor.read(14)?;
                    cursor.commit();
                    self.literals = ((counts & 31) + 257) as usize;
                    self.distances = (((counts >> 5) & 31) + 1) as usize;
                    if self.literals > 286 {
                        return Err(Error::Tree);
                    }
                    self.lengths[..19].fill(0);
                    self.phase = Phase::CodeLengths {
                        at: 0,
                        count: ((counts >> 10) + 4) as usize,
                    };
                }
                Phase::CodeLengths { at, count } => {
                    if at == count {
                        self.literal = Tree::build(&self.lengths[..19], Alphabet::Codes)?;
                        self.phase = Phase::Lengths(0);
                    } else {
                        self.lengths[ORDER[at]] = cursor.read(3)? as u8;
                        cursor.commit();
                        self.phase = Phase::CodeLengths { at: at + 1, count };
                    }
                }
                Phase::Lengths(at) => self.dynamic_length(at, cursor)?,
                Phase::Codes(fixed) => self.token(fixed, cursor)?,
                Phase::Literal(byte, fixed) => {
                    if *written == out.len() {
                        return Ok(Status::Output);
                    }
                    out[*written] = byte;
                    *written += 1;
                    self.retain(window, core::slice::from_ref(&byte));
                    self.phase = Phase::Codes(fixed);
                }
                Phase::Match { distance, left, fixed } => {
                    if *written == out.len() {
                        return Ok(Status::Output);
                    }
                    let count = left.min(out.len() - *written);
                    self.copy_match(window, distance, &mut out[*written..*written + count]);
                    *written += count;
                    self.phase = if count == left {
                        Phase::Codes(fixed)
                    } else {
                        Phase::Match {
                            distance,
                            left: left - count,
                            fixed,
                        }
                    };
                }
                Phase::Done => return Ok(Status::Done),
            }
        }
    }

    fn dynamic_length(&mut self, at: usize, cursor: &mut Cursor<'_>) -> Result<(), Error> {
        let end = self.literals + self.distances;
        if at == end {
            if self.lengths[256] == 0 {
                return Err(Error::Tree);
            }
            self.literal = Tree::build(&self.lengths[..self.literals], Alphabet::Literal)?;
            self.distance = Tree::build(&self.lengths[self.literals..end], Alphabet::Distance)?;
            self.phase = Phase::Codes(false);
            return Ok(());
        }
        let symbol = self.literal.read(cursor)?;
        let (length, repeat) = match symbol {
            0..=15 => (symbol as u8, 1),
            16 if at != 0 => (self.lengths[at - 1], cursor.read(2)? + 3),
            17 => (0, cursor.read(3)? + 3),
            18 => (0, cursor.read(7)? + 11),
            _ => return Err(Error::Tree),
        };
        cursor.commit();
        let next = at + repeat as usize;
        if next > end {
            return Err(Error::Tree);
        }
        self.lengths[at..next].fill(length);
        self.phase = Phase::Lengths(next);
        Ok(())
    }

    fn token(&mut self, fixed: bool, cursor: &mut Cursor<'_>) -> Result<(), Error> {
        let literal = if fixed { &FIXED_LITERAL } else { &self.literal };
        let distance = if fixed { &FIXED_DISTANCE } else { &self.distance };
        match literal.read(cursor)? {
            byte @ 0..=255 => {
                cursor.commit();
                self.admit(1)?;
                self.phase = Phase::Literal(byte as u8, fixed);
            }
            256 => {
                cursor.commit();
                self.end_block(cursor);
            }
            code @ 257..=285 => {
                let length = usize::from(code - 257);
                let count = LENGTHS[length] + cursor.read(LENGTH_BITS[length])? as usize;
                let code = usize::from(distance.read(cursor)?);
                let base = *DISTANCES.get(code).ok_or(Error::Code)?;
                let back = base + cursor.read(if code < 4 { 0 } else { (code as u8 >> 1) - 1 })? as usize;
                cursor.commit();
                if back > self.available {
                    return Err(Error::Distance);
                }
                self.admit(count)?;
                self.phase = Phase::Match {
                    distance: back,
                    left: count,
                    fixed,
                };
            }
            _ => return Err(Error::Code),
        }
        Ok(())
    }

    fn admit(&self, bytes: usize) -> Result<(), Error> {
        if bytes > self.limits.output_bytes - self.output {
            return Err(Error::OutputLimit);
        }
        Ok(())
    }

    fn end_block(&mut self, cursor: &mut Cursor<'_>) {
        self.phase = if self.last {
            cursor.align();
            Phase::Done
        } else {
            Phase::Block
        };
    }

    /// Store a run with at most two slice copies after discarding bytes older than the window.
    fn retain(&mut self, window: &mut [u8], bytes: &[u8]) {
        let capacity = window.len();
        let kept = bytes.len().min(capacity);
        let head = (self.head + (bytes.len() - kept)) & (capacity - 1);
        let first = kept.min(capacity - head);
        window[head..head + first].copy_from_slice(&bytes[bytes.len() - kept..bytes.len() - kept + first]);
        window[..kept - first].copy_from_slice(&bytes[bytes.len() - kept + first..]);
        self.head = (head + kept) & (capacity - 1);
        self.available = (self.available + kept).min(capacity);
        self.output += bytes.len();
    }

    /// Read the seed from history before retaining the run. An overlapping match
    /// repeats that seed, so each copy can fill up to twice the bytes already written.
    fn copy_match(&mut self, window: &mut [u8], distance: usize, output: &mut [u8]) {
        let start = self.head.wrapping_sub(distance) & (window.len() - 1);
        if distance == 1 {
            output.fill(window[start]);
        } else {
            let seed = distance.min(output.len());
            let first = seed.min(window.len() - start);
            output[..first].copy_from_slice(&window[start..start + first]);
            output[first..seed].copy_from_slice(&window[..seed - first]);

            let mut written = seed;
            while written < output.len() {
                let take = written.min(output.len() - written);
                output.copy_within(..take, written);
                written += take;
            }
        }
        self.retain(window, output);
    }
}

#[cfg(test)]
mod tests;
