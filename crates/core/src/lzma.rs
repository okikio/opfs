//! The range decoder and the symbol loop of the LZMA decoder in `src/codec/lzma/mod.ts`, as a resumable state machine.
//!
//! The TypeScript decoder keeps the `.lzma` header, the LZMA2 chunk headers, the source reads, the cancellation checks,
//! the termination checks and the work ledger. This kernel owns the dictionary, the probability model and the range
//! coder, and runs the loop that decodes symbols and writes their bytes:
//!
//! | Operation           | Method                    | Work charged                                     |
//! | ------------------- | ------------------------- | ------------------------------------------------ |
//! | Decode output       | [`Lzma::run`]             | one step and one decision per range bit, then one step, one decoded byte and one output byte per written byte |
//! | Set properties      | [`Lzma::properties`]      | none; the caller charges the model reset first   |
//! | Reset the model     | [`Lzma::reset`]           | none; the caller charges it first                |
//! | Reset the dictionary| [`Lzma::reset_dictionary`]| none                                             |
//! | Start a range coder | [`Lzma::initialize`]      | none                                             |
//! | Start an LZMA2 chunk| [`Lzma::chunk`]           | none                                             |
//!
//! [`Lzma::run`] charges work in the same order as the TypeScript `put()` and stops where the TypeScript `quantum()`
//! would await: before a symbol when fewer than 64 bytes are buffered and the source has more ([`Status::NeedInput`]),
//! before a raw LZMA2 chunk's bytes ([`Status::NeedInput`]), and at an LZMA2 chunk boundary ([`Status::NeedChunk`]).
//! So the steps, the decisions, the source reads, the decoded and output bytes and the first error are the same on
//! every backend. The caller charges the decoded and output bytes that each call reports before it does anything
//! else, so a budget or ledger failure happens before the next observable event.
//!
//! The kernel does not check a cancellation signal; the caller checks it each time the kernel returns.

use alloc::vec::Vec;

mod alone;
mod encode;
pub use alone::{AloneError, decode_alone};
pub(crate) use alone::{MAX_EXACT_DICTIONARY_BYTES, decode_exact};
pub(crate) use encode::{EncodeError, EncodeOutput, Encoder};

/// The first status of an error: error `e` is reported as `ERROR_BASE - e`. It matches `LZMA_STATUS_BASE` in
/// `src/native/types.ts`.
pub const ERROR_BASE: i32 = -16;

/// The window ended inside a symbol, and the source has no more bytes.
pub const ENDED: i32 = 0;
/// A range byte would pass the packed size of the LZMA2 chunk.
pub const CHUNK_PACKED: i32 = 1;
/// A range coder did not start with a zero byte.
pub const ZERO: i32 = 2;
/// The first range code is not below the range.
pub const INITIAL: i32 = 3;
/// The range code left its interval.
pub const INTERVAL: i32 = 4;
/// A probability index or value is out of range.
pub const PROBABILITY: i32 = 5;
/// A match reaches past the dictionary history.
pub const HISTORY: i32 = 6;
/// An end marker came before the range coder finished.
pub const EOS_RANGE: i32 = 7;
/// A repeated match came before any byte.
pub const REPETITION: i32 = 8;
/// A write would pass the declared size.
pub const OUTPUT_SIZE: i32 = 9;
/// A write would pass the LZMA2 chunk's output size.
pub const CHUNK_SIZE: i32 = 10;
/// A match crossed an LZMA2 chunk's output boundary.
pub const CROSSES: i32 = 11;
/// An LZMA2 chunk ended before its packed bytes or its range coder finished.
pub const EXTENT: i32 = 12;
/// An LZMA2 compressed chunk held an end marker.
pub const INNER_EOS: i32 = 13;
/// A symbol's bytes would pass the declared size.
pub const SYMBOL_SIZE: i32 = 14;
/// A symbol's bytes would pass the LZMA2 chunk's output size.
pub const SYMBOL_CHUNK: i32 = 15;
/// The step limit would be passed.
pub const STEPS: i32 = 16;
/// The range-decision limit would be passed.
pub const DECISIONS: i32 = 17;
/// The decoded-byte allowance would be passed. The caller charges [`Counters::decoded`], which includes the amount
/// that did not fit, so its own budget reports the error.
pub const DECODED: i32 = 18;
/// The output-byte allowance would be passed. The caller charges [`Counters::output`] after the decoded bytes.
pub const OUTPUT: i32 = 19;

/// The bytes a symbol can need. The longest symbol takes 48 range decisions, and each decision reads at most one
/// byte, so the TypeScript decoder buffers 64 bytes before each LZMA1 symbol.
pub const LOOKAHEAD: usize = 64;

/// Why [`Lzma::run`] returned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    /// The call is complete: the output is full, the step slice is used, or the stream ended (see
    /// [`Lzma::termination`]).
    Done,
    /// The caller must buffer [`Counters::need`] bytes, then call again with the new window.
    NeedInput,
    /// The LZMA2 chunk is finished. The caller reads the next chunk header, then calls again.
    NeedChunk,
    /// The stream is invalid or a limit was reached. The value is one of the error constants in this module.
    Error(i32),
}

impl Status {
    /// The status as one number: `0` done, `1` need input, `2` need chunk, or `ERROR_BASE - e`.
    #[must_use]
    pub const fn code(self) -> i32 {
        match self {
            Self::Done => 0,
            Self::NeedInput => 1,
            Self::NeedChunk => 2,
            Self::Error(error) => ERROR_BASE - error,
        }
    }
}

/// How the stream ended, as [`Lzma::run`] found it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Termination {
    /// The stream has not ended.
    Pending,
    /// An LZMA1 end marker.
    EndMarker,
    /// The declared size, with an optional end marker that was absent.
    Size,
}

/// The stream facts that the caller owns and passes to [`Lzma::run`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Frame {
    /// The stream is raw LZMA2: chunks, no inner end marker.
    pub lzma2: bool,
    /// The end marker is optional once the declared size is written.
    pub optional: bool,
    /// The declared size, when there is one.
    pub size: Option<u64>,
    /// The source has no bytes left beyond the window.
    pub exhausted: bool,
    /// The step count at which this output quantum started.
    pub start_steps: u64,
}

/// The counters that the caller owns. The kernel reads them on entry and writes them back before it returns.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counters {
    /// Steps used so far in the whole stream.
    pub steps: u64,
    /// Range decisions so far in the whole stream.
    pub decisions: u64,
    /// The step limit of the whole stream.
    pub max_steps: u64,
    /// The range-decision limit of the whole stream.
    pub max_decisions: u64,
    /// The decoded bytes this call may charge before the caller's budget fails.
    pub decoded_left: u64,
    /// The output bytes this call may charge before the caller's budget fails.
    pub output_left: u64,
    /// Out: decoded bytes charged in this call.
    pub decoded: u64,
    /// Out: output bytes charged in this call.
    pub output: u64,
    /// Out: window bytes read in this call.
    pub consumed: u64,
    /// Out: output bytes written in this call.
    pub written: u64,
    /// Out: the bytes to buffer after [`Status::NeedInput`].
    pub need: u64,
}

impl Counters {
    fn step(&mut self, count: u64) -> Result<(), i32> {
        if count > self.max_steps.saturating_sub(self.steps) {
            return Err(STEPS);
        }
        self.steps += count;
        Ok(())
    }

    fn decision(&mut self) -> Result<(), i32> {
        if self.decisions >= self.max_decisions {
            return Err(DECISIONS);
        }
        self.decisions += 1;
        self.step(1)
    }

    fn decode(&mut self, count: u64) -> Result<(), i32> {
        let fits = count <= self.decoded_left.saturating_sub(self.decoded);
        self.decoded += count;
        if fits { Ok(()) } else { Err(DECODED) }
    }

    fn emit(&mut self, count: u64) -> Result<(), i32> {
        let fits = count <= self.output_left.saturating_sub(self.output);
        self.output += count;
        if fits { Ok(()) } else { Err(OUTPUT) }
    }
}

/// The packed bytes of one call, read from the front.
struct Input<'a> {
    window: &'a [u8],
    at: usize,
}

impl Input<'_> {
    const fn left(&self) -> usize {
        self.window.len() - self.at
    }
}

/// One LZMA or LZMA2 stream's kernel state. The dictionary is allocated once, for the stream's dictionary size.
#[derive(Clone, Debug)]
pub struct Lzma {
    dictionary: Vec<u8>,
    /// Flat model spans, as in `Kernel.probs` in `src/codec/lzma/mod.ts`: match/rep 0..431; distance slots 432..687;
    /// special distances 688..801; alignment 802..817; lengths 818..1845; literals 1846 onward.
    probs: Vec<u16>,
    lc: u32,
    lp: u32,
    pb: u32,
    state: u32,
    reps: [u64; 4],
    position: usize,
    history: u64,
    total: u64,
    range: u32,
    code: u32,
    pending: u64,
    distance: u64,
    literal: i32,
    /// `-1` selects no packed-chunk fence (LZMA1 and raw chunks); otherwise each range byte uses one.
    chunk_packed: i64,
    chunk_output: u64,
    raw: bool,
    /// A raw chunk asked for its bytes, so the next call writes them.
    raw_ready: bool,
    termination: Termination,
}

impl Lzma {
    /// A state with a dictionary of `dictionary` bytes, or `None` when the allocation fails. A Wasm host cannot
    /// recover from a failed allocation, so the adapters report it as a status instead.
    #[must_use]
    pub fn new(dictionary: usize) -> Option<Self> {
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(dictionary).ok()?;
        bytes.resize(dictionary, 0);
        Some(Self {
            dictionary: bytes,
            probs: Vec::new(),
            lc: 0,
            lp: 0,
            pb: 0,
            state: 0,
            reps: [0; 4],
            position: 0,
            history: 0,
            total: 0,
            range: u32::MAX,
            code: 0,
            pending: 0,
            distance: 0,
            literal: -1,
            chunk_packed: -1,
            chunk_output: 0,
            raw: false,
            raw_ready: false,
            termination: Termination::Pending,
        })
    }

    /// The bytes written so far.
    #[must_use]
    pub const fn total(&self) -> u64 {
        self.total
    }

    /// How the stream ended, after [`Lzma::run`] returned [`Status::Done`].
    #[must_use]
    pub const fn termination(&self) -> Termination {
        self.termination
    }

    /// Sets the `lc`, `lp` and `pb` properties from the properties byte, and resets the model. The caller has checked
    /// the byte, the memory policy and the step charge, as `Kernel.properties()` does.
    pub fn properties(&mut self, value: u8) {
        let lc = u32::from(value % 9);
        let rest = u32::from(value / 9);
        let lp = rest % 5;
        let pb = rest / 5;
        let length = 1846 + 768 * (1usize << (lc + lp));
        self.probs.clear();
        self.probs.resize(length, 1024);
        self.lc = lc;
        self.lp = lp;
        self.pb = pb;
        self.state = 0;
        self.reps = [0; 4];
    }

    /// Resets the model and the repeated distances, as an LZMA2 state reset does.
    pub fn reset(&mut self) {
        self.probs.fill(1024);
        self.state = 0;
        self.reps = [0; 4];
    }

    /// Forgets the dictionary history, as an LZMA2 dictionary reset does.
    pub const fn reset_dictionary(&mut self) {
        self.position = 0;
        self.history = 0;
    }

    /// Starts an LZMA2 chunk: `packed` range bytes (`-1` for a raw chunk) and `output` bytes to write.
    pub const fn chunk(&mut self, packed: i64, output: u64, raw: bool) {
        self.chunk_packed = packed;
        self.chunk_output = output;
        self.raw = raw;
        self.raw_ready = false;
    }

    fn byte(&mut self, input: &mut Input<'_>) -> Result<u8, i32> {
        if self.chunk_packed == 0 {
            return Err(CHUNK_PACKED);
        }
        let Some(&value) = input.window.get(input.at) else {
            return Err(ENDED);
        };
        input.at += 1;
        if self.chunk_packed > 0 {
            self.chunk_packed -= 1;
        }
        Ok(value)
    }

    fn initialize_from(&mut self, input: &mut Input<'_>) -> Result<(), i32> {
        self.range = u32::MAX;
        self.code = 0;
        if self.byte(input)? != 0 {
            return Err(ZERO);
        }
        for _ in 0..4 {
            self.code = (self.code << 8) | u32::from(self.byte(input)?);
        }
        if self.code >= self.range {
            return Err(INITIAL);
        }
        Ok(())
    }

    /// Starts the range coder from the first five bytes of `window`. [`Counters::consumed`] reports the bytes read.
    pub fn initialize(&mut self, window: &[u8], counters: &mut Counters) -> Status {
        let mut input = Input { window, at: 0 };
        let result = self.initialize_from(&mut input);
        counters.consumed = input.at as u64;
        match result {
            Ok(()) => Status::Done,
            Err(error) => Status::Error(error),
        }
    }

    fn normalize(&mut self, input: &mut Input<'_>) -> Result<(), i32> {
        if self.range < 0x0100_0000 {
            self.range <<= 8;
            self.code = (self.code << 8) | u32::from(self.byte(input)?);
        }
        if self.code >= self.range {
            return Err(INTERVAL);
        }
        Ok(())
    }

    fn bit(&mut self, at: usize, input: &mut Input<'_>, counters: &mut Counters) -> Result<u32, i32> {
        counters.decision()?;
        let probability = match self.probs.get(at) {
            Some(&value) if (31..=2017).contains(&value) => u32::from(value),
            _ => return Err(PROBABILITY),
        };
        let bound = (self.range >> 11) * probability;
        let bit = if self.code < bound {
            self.range = bound;
            self.probs[at] = (probability + ((2048 - probability) >> 5)) as u16;
            0
        } else {
            self.range -= bound;
            self.code -= bound;
            self.probs[at] = (probability - (probability >> 5)) as u16;
            1
        };
        self.normalize(input)?;
        Ok(bit)
    }

    fn tree(
        &mut self,
        base: usize,
        count: u32,
        reverse: bool,
        input: &mut Input<'_>,
        counters: &mut Counters,
    ) -> Result<u64, i32> {
        let mut node = 1usize;
        let mut value = 0u64;
        for i in 0..count {
            let bit = self.bit(base + node, input, counters)?;
            node = node * 2 + bit as usize;
            if reverse {
                value += u64::from(bit) << i;
            }
        }
        Ok(if reverse { value } else { (node - (1 << count)) as u64 })
    }

    fn direct(&mut self, count: u64, input: &mut Input<'_>, counters: &mut Counters) -> Result<u64, i32> {
        let mut value = 0u64;
        for _ in 0..count {
            counters.decision()?;
            self.range >>= 1;
            let bit = u64::from(self.code >= self.range);
            if bit == 1 {
                self.code -= self.range;
            }
            value = value * 2 + bit;
            self.normalize(input)?;
        }
        Ok(value)
    }

    fn length(
        &mut self,
        base: usize,
        position: usize,
        input: &mut Input<'_>,
        counters: &mut Counters,
    ) -> Result<u64, i32> {
        if self.bit(base, input, counters)? == 0 {
            return self.tree(base + 2 + position * 8, 3, false, input, counters);
        }
        if self.bit(base + 1, input, counters)? == 0 {
            return Ok(8 + self.tree(base + 130 + position * 8, 3, false, input, counters)?);
        }
        Ok(16 + self.tree(base + 258, 8, false, input, counters)?)
    }

    fn previous(&self, distance: u64) -> Result<u8, i32> {
        let length = self.dictionary.len() as u64;
        if distance < 1 || distance > length || distance > self.history {
            return Err(HISTORY);
        }
        Ok(self.dictionary[((self.position as u64 + length - distance) % length) as usize])
    }

    /// `Kernel.symbol()`: decodes one literal, match or repetition. Returns `true` for an end marker.
    fn symbol(&mut self, input: &mut Input<'_>, counters: &mut Counters) -> Result<bool, i32> {
        let position = (self.history % (1 << self.pb)) as usize;
        let state_position = self.state as usize * 16 + position;
        if self.bit(state_position, input, counters)? == 0 {
            let previous = if self.history == 0 {
                0
            } else {
                u32::from(self.previous(1)?)
            };
            let context =
                (self.history % (1 << self.lp)) as usize * (1 << self.lc) + (previous >> (8 - self.lc)) as usize;
            let base = 1846 + context * 768;
            let mut node = 1usize;
            if self.state >= 7 {
                let mut matched = u32::from(self.previous(self.reps[0] + 1)?);
                while node < 256 {
                    let expected = (matched >> 7) as usize;
                    matched = (matched * 2) & 255;
                    let bit = self.bit(base + (1 + expected) * 256 + node, input, counters)? as usize;
                    node = node * 2 + bit;
                    if bit != expected {
                        break;
                    }
                }
            }
            while node < 256 {
                node = node * 2 + self.bit(base + node, input, counters)? as usize;
            }
            self.literal = (node - 256) as i32;
            self.pending = 1;
            self.state = if self.state < 4 {
                0
            } else if self.state < 10 {
                self.state - 3
            } else {
                self.state - 6
            };
            return Ok(false);
        }
        self.literal = -1;
        if self.bit(192 + self.state as usize, input, counters)? == 0 {
            self.reps[3] = self.reps[2];
            self.reps[2] = self.reps[1];
            self.reps[1] = self.reps[0];
            let length = self.length(818, position, input, counters)?;
            let slot = self.tree(432 + length.min(3) as usize * 64, 6, false, input, counters)?;
            let mut distance = slot;
            if slot >= 4 {
                let count = slot / 2 - 1;
                distance = (2 + slot % 2) << count;
                // The packed table omits the unused first cell of the specification's 115-cell distance array.
                distance += if slot < 14 {
                    self.tree(
                        (688 + distance - slot - 1) as usize,
                        count as u32,
                        true,
                        input,
                        counters,
                    )?
                } else {
                    self.direct(count - 4, input, counters)? * 16 + self.tree(802, 4, true, input, counters)?
                };
            }
            self.state = if self.state < 7 { 7 } else { 10 };
            if distance == 0xffff_ffff {
                if self.code != 0 {
                    return Err(EOS_RANGE);
                }
                return Ok(true);
            }
            self.reps[0] = distance;
            self.pending = length + 2;
        } else {
            if self.history == 0 {
                return Err(REPETITION);
            }
            if self.bit(204 + self.state as usize, input, counters)? == 0 {
                if self.bit(240 + state_position, input, counters)? == 0 {
                    self.state = if self.state < 7 { 9 } else { 11 };
                    self.pending = 1;
                }
            } else {
                let index = if self.bit(216 + self.state as usize, input, counters)? == 0 {
                    1
                } else if self.bit(228 + self.state as usize, input, counters)? == 1 {
                    3
                } else {
                    2
                };
                let distance = self.reps[index];
                for i in (1..=index).rev() {
                    self.reps[i] = self.reps[i - 1];
                }
                self.reps[0] = distance;
            }
            if self.pending == 0 {
                self.pending = self.length(1332, position, input, counters)? + 2;
                self.state = if self.state < 7 { 8 } else { 11 };
            }
        }
        self.distance = self.reps[0] + 1;
        self.previous(self.distance)?;
        Ok(false)
    }

    /// `Kernel.put()`: charges and writes `count` bytes of the current symbol or raw chunk.
    fn put(
        &mut self,
        out: &mut [u8],
        count: u64,
        frame: &Frame,
        input: &mut Input<'_>,
        counters: &mut Counters,
    ) -> Result<(), i32> {
        if frame.size.is_some_and(|size| count > size.saturating_sub(self.total)) {
            return Err(OUTPUT_SIZE);
        }
        if frame.lzma2 && count > self.chunk_output {
            return Err(CHUNK_SIZE);
        }
        counters.step(count)?;
        counters.decode(count)?;
        counters.emit(count)?;
        let length = self.dictionary.len();
        let at = counters.written as usize;
        if self.raw {
            for target in &mut out[at..at + count as usize] {
                let value = self.byte(input)?;
                *target = value;
                self.dictionary[self.position] = value;
                self.position += 1;
                if self.position == length {
                    self.position = 0;
                }
                self.history += 1;
                self.total += 1;
                counters.written += 1;
            }
        } else if self.literal >= 0 {
            let value = self.literal as u8;
            out[at] = value;
            self.dictionary[self.position] = value;
            self.position += 1;
            if self.position == length {
                self.position = 0;
            }
            self.history += 1;
            self.total += 1;
            counters.written += 1;
        } else {
            // `symbol()` checked the distance against the history, which only grows, so every read stays valid.
            let mut from = (self.position + length - self.distance as usize) % length;
            for target in &mut out[at..at + count as usize] {
                let value = self.dictionary[from];
                from += 1;
                if from == length {
                    from = 0;
                }
                *target = value;
                self.dictionary[self.position] = value;
                self.position += 1;
                if self.position == length {
                    self.position = 0;
                }
            }
            self.history += count;
            self.total += count;
            counters.written += count;
        }
        self.pending -= count;
        if frame.lzma2 {
            self.chunk_output -= count;
        }
        Ok(())
    }

    /// The body of `Kernel.quantum()`: decodes into `out` until it is full, 65,536 steps have been used since
    /// [`Frame::start_steps`], the stream ends, or the caller must await. `out` is the unwritten rest of the
    /// caller's output quantum; [`Counters::written`] reports the bytes written.
    pub fn run(&mut self, window: &[u8], out: &mut [u8], frame: &Frame, counters: &mut Counters) -> Status {
        counters.decoded = 0;
        counters.output = 0;
        counters.written = 0;
        counters.need = 0;
        let mut input = Input { window, at: 0 };
        let status = match self.run_from(&mut input, out, frame, counters) {
            Ok(status) => status,
            Err(error) => Status::Error(error),
        };
        counters.consumed = input.at as u64;
        status
    }

    fn run_from(
        &mut self,
        input: &mut Input<'_>,
        out: &mut [u8],
        frame: &Frame,
        counters: &mut Counters,
    ) -> Result<Status, i32> {
        loop {
            let space = out.len() as u64 - counters.written;
            if space == 0 || self.termination != Termination::Pending {
                return Ok(Status::Done);
            }
            if frame.lzma2 {
                if self.chunk_output == 0 {
                    if self.pending != 0 {
                        return Err(CROSSES);
                    }
                    if self.chunk_packed >= 0 && (self.chunk_packed != 0 || self.code != 0) {
                        return Err(EXTENT);
                    }
                    return Ok(Status::NeedChunk);
                }
                if self.raw {
                    let count = self.chunk_output.min(space);
                    if !self.raw_ready {
                        // The TypeScript loop awaits these bytes before it writes them, even when they are buffered.
                        self.raw_ready = true;
                        counters.need = count;
                        return Ok(Status::NeedInput);
                    }
                    self.raw_ready = false;
                    self.pending = count;
                }
            } else if self.pending == 0 && frame.size == Some(self.total) && frame.optional && self.code == 0 {
                self.termination = Termination::Size;
                return Ok(Status::Done);
            }
            if self.pending == 0 {
                if !frame.lzma2 && input.left() < LOOKAHEAD && !frame.exhausted {
                    counters.need = LOOKAHEAD as u64;
                    return Ok(Status::NeedInput);
                }
                if self.symbol(input, counters)? {
                    if frame.lzma2 {
                        return Err(INNER_EOS);
                    }
                    self.termination = Termination::EndMarker;
                    return Ok(Status::Done);
                }
                if frame
                    .size
                    .is_some_and(|size| self.pending > size.saturating_sub(self.total))
                {
                    return Err(SYMBOL_SIZE);
                }
                if frame.lzma2 && self.pending > self.chunk_output {
                    return Err(SYMBOL_CHUNK);
                }
            }
            let count = self.pending.min(space);
            self.put(out, count, frame, input, counters)?;
            if counters.steps - frame.start_steps >= 65_536 {
                return Ok(Status::Done);
            }
        }
    }
}

/// The length of the number array that [`Lzma::call`] reads and writes.
pub const NUMBERS: usize = 20;

/// The operation that [`Lzma::call`] runs: [`Lzma::run`].
pub const RUN: u32 = 0;
/// The operation that [`Lzma::call`] runs: [`Lzma::properties`] with `numbers[15]`.
pub const PROPERTIES: u32 = 1;
/// The operation that [`Lzma::call`] runs: [`Lzma::reset`].
pub const RESET: u32 = 2;
/// The operation that [`Lzma::call`] runs: [`Lzma::reset_dictionary`].
pub const RESET_DICTIONARY: u32 = 3;
/// The operation that [`Lzma::call`] runs: [`Lzma::initialize`].
pub const INITIALIZE: u32 = 4;
/// The operation that [`Lzma::call`] runs: [`Lzma::chunk`] with `numbers[15..18]`.
pub const CHUNK: u32 = 5;

impl Lzma {
    /// Runs operation `op` for an adapter that passes the counters as [`NUMBERS`] floats:
    ///
    /// | Index | In                                  | Out                          |
    /// | ----- | ----------------------------------- | ---------------------------- |
    /// | 0     | steps                               | steps                        |
    /// | 1     | decisions                           | decisions                    |
    /// | 2     | step limit                          |                              |
    /// | 3     | decision limit                      |                              |
    /// | 4     | decoded bytes allowed               |                              |
    /// | 5     | output bytes allowed                |                              |
    /// | 6     |                                     | decoded bytes charged        |
    /// | 7     |                                     | output bytes charged         |
    /// | 8     |                                     | window bytes read            |
    /// | 9     |                                     | output bytes written         |
    /// | 10    | steps at the start of the quantum   |                              |
    /// | 11    | flags: 1 LZMA2, 2 optional marker, 4 has size, 8 source exhausted |  |
    /// | 12    | declared size                       |                              |
    /// | 13    |                                     | total bytes written          |
    /// | 14    |                                     | termination: 0 pending, 1 end marker, 2 size |
    /// | 15    | properties byte, or chunk packed size (`-1` raw) |                 |
    /// | 16    | chunk output size                   |                              |
    /// | 17    | `1` for a raw chunk                 |                              |
    /// | 18    |                                     | bytes to buffer after need-input |
    /// | 19    | reserved                            |                              |
    ///
    /// Returns [`Status::code`], or `ERROR_BASE + 1` for an unknown operation or a short array.
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_precision_loss
    )]
    pub fn call(&mut self, op: u32, window: &[u8], out: &mut [u8], numbers: &mut [f64]) -> i32 {
        if numbers.len() < NUMBERS {
            return ERROR_BASE + 1;
        }
        let mut counters = Counters {
            steps: numbers[0] as u64,
            decisions: numbers[1] as u64,
            max_steps: numbers[2] as u64,
            max_decisions: numbers[3] as u64,
            decoded_left: numbers[4] as u64,
            output_left: numbers[5] as u64,
            ..Counters::default()
        };
        let flags = numbers[11] as u32;
        let frame = Frame {
            lzma2: flags & 1 != 0,
            optional: flags & 2 != 0,
            size: (flags & 4 != 0).then_some(numbers[12] as u64),
            exhausted: flags & 8 != 0,
            start_steps: numbers[10] as u64,
        };
        let status = match op {
            RUN => self.run(window, out, &frame, &mut counters),
            PROPERTIES => {
                let value = numbers[15];
                if !(0.0..225.0).contains(&value) {
                    return ERROR_BASE + 1;
                }
                self.properties(value as u8);
                Status::Done
            }
            RESET => {
                self.reset();
                Status::Done
            }
            RESET_DICTIONARY => {
                self.reset_dictionary();
                Status::Done
            }
            INITIALIZE => self.initialize(window, &mut counters),
            CHUNK => {
                self.chunk(numbers[15] as i64, numbers[16] as u64, numbers[17] != 0.0);
                Status::Done
            }
            _ => return ERROR_BASE + 1,
        };
        numbers[0] = counters.steps as f64;
        numbers[1] = counters.decisions as f64;
        numbers[6] = counters.decoded as f64;
        numbers[7] = counters.output as f64;
        numbers[8] = counters.consumed as f64;
        numbers[9] = counters.written as f64;
        numbers[13] = self.total as f64;
        numbers[14] = match self.termination {
            Termination::Pending => 0.0,
            Termination::EndMarker => 1.0,
            Termination::Size => 2.0,
        };
        numbers[18] = counters.need as f64;
        status.code()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counters() -> Counters {
        Counters {
            max_steps: u64::MAX / 2,
            max_decisions: u64::MAX / 2,
            decoded_left: u64::MAX / 2,
            output_left: u64::MAX / 2,
            ..Counters::default()
        }
    }

    #[test]
    fn a_range_coder_needs_a_zero_byte_and_a_code_below_its_range() {
        let mut state = Lzma::new(4096).unwrap();
        let mut counters = counters();
        assert_eq!(state.initialize(&[1, 0, 0, 0, 0], &mut counters), Status::Error(ZERO));
        assert_eq!(
            state.initialize(&[0, 0xff, 0xff, 0xff, 0xff], &mut counters),
            Status::Error(INITIAL)
        );
        assert_eq!(state.initialize(&[0, 0, 0], &mut counters), Status::Error(ENDED));
        assert_eq!(counters.consumed, 3);
        assert_eq!(state.initialize(&[0, 0, 0, 0, 0, 9], &mut counters), Status::Done);
        assert_eq!(counters.consumed, 5);
    }

    #[test]
    fn an_lzma2_raw_chunk_asks_for_its_bytes_and_then_copies_them() {
        let mut state = Lzma::new(4096).unwrap();
        state.chunk(-1, 3, true);
        let frame = Frame {
            lzma2: true,
            ..Frame::default()
        };
        let mut counters = counters();
        let mut out = [0u8; 8];
        assert_eq!(state.run(b"abc", &mut out, &frame, &mut counters), Status::NeedInput);
        assert_eq!(counters.need, 3);
        assert_eq!(state.run(b"abc", &mut out, &frame, &mut counters), Status::NeedChunk);
        assert_eq!(&out[..3], b"abc");
        assert_eq!(counters.written, 3);
        assert_eq!(counters.consumed, 3);
        assert_eq!((counters.steps, counters.decoded, counters.output), (3, 3, 3));
        assert_eq!(state.total(), 3);
    }

    #[test]
    fn a_raw_chunk_without_its_bytes_fails_after_the_charges() {
        let mut state = Lzma::new(4096).unwrap();
        state.chunk(-1, 3, true);
        let frame = Frame {
            lzma2: true,
            ..Frame::default()
        };
        let mut counters = counters();
        let mut out = [0u8; 8];
        assert_eq!(state.run(b"ab", &mut out, &frame, &mut counters), Status::NeedInput);
        assert_eq!(state.run(b"ab", &mut out, &frame, &mut counters), Status::Error(ENDED));
        assert_eq!(counters.steps, 3);
        assert_eq!(counters.decoded, 3);
    }

    #[test]
    fn a_decoded_byte_failure_reports_the_amount_that_did_not_fit() {
        let mut state = Lzma::new(4096).unwrap();
        state.chunk(-1, 3, true);
        let frame = Frame {
            lzma2: true,
            ..Frame::default()
        };
        let mut counters = counters();
        counters.decoded_left = 2;
        let mut out = [0u8; 8];
        assert_eq!(state.run(b"abc", &mut out, &frame, &mut counters), Status::NeedInput);
        assert_eq!(
            state.run(b"abc", &mut out, &frame, &mut counters),
            Status::Error(DECODED)
        );
        assert_eq!((counters.steps, counters.decoded, counters.output), (3, 3, 0));
    }

    #[test]
    fn an_lzma1_stream_waits_for_a_full_lookahead_unless_the_source_is_exhausted() {
        let mut state = Lzma::new(4096).unwrap();
        state.properties(93);
        assert_eq!(state.initialize(&[0, 0, 0, 0, 0], &mut counters()), Status::Done);
        let mut frame = Frame::default();
        let mut counters = counters();
        let mut out = [0u8; 8];
        assert_eq!(state.run(&[0; 10], &mut out, &frame, &mut counters), Status::NeedInput);
        assert_eq!(counters.need, 64);
        assert_eq!(counters.steps, 0);
        frame.exhausted = true;
        // A zero code decodes literal zero bits until the window runs out.
        assert_eq!(state.run(&[0; 10], &mut out, &frame, &mut counters), Status::Done);
        assert!(counters.written > 0);
    }

    #[test]
    fn the_number_array_round_trips_through_call() {
        let mut state = Lzma::new(4096).unwrap();
        let mut numbers = [0f64; NUMBERS];
        numbers[2] = 1e12;
        numbers[3] = 1e12;
        numbers[4] = 1e12;
        numbers[5] = 1e12;
        numbers[15] = 93.0;
        assert_eq!(state.call(PROPERTIES, &[], &mut [], &mut numbers), 0);
        numbers[15] = 225.0;
        assert_eq!(state.call(PROPERTIES, &[], &mut [], &mut numbers), ERROR_BASE + 1);
        assert_eq!(state.call(INITIALIZE, &[0, 0, 0, 0, 0], &mut [], &mut numbers), 0);
        assert_eq!(numbers[8], 5.0);
        assert_eq!(state.call(9, &[], &mut [], &mut numbers), ERROR_BASE + 1);
        assert_eq!(state.call(RUN, &[], &mut [], &mut numbers[..3]), ERROR_BASE + 1);
    }
}
