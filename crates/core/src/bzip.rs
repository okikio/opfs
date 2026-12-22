//! The hot phases of the BZip2 block decoder in `src/codec/bzip/mod.ts`, as a resumable state machine.
//!
//! The TypeScript decoder keeps the stream header, the block header, the selectors, the Huffman code lengths, the
//! source reads, the scheduling yields and the work ledger. It calls this kernel for the four loops that do most of
//! the work in each block:
//!
//! | Phase              | Method               | Work charged in each step                        |
//! | ------------------ | -------------------- | ------------------------------------------------ |
//! | Huffman, MTF, RLE2 | [`Bzip::symbols`]    | one per bit, `index + 1` per MTF move, run fills |
//! | Inverse BWT links  | [`Bzip::invert`]     | one per transformed byte                         |
//! | CRC verification   | [`Bzip::verify`]     | one per BWT visit, then the expanded run length  |
//! | Output replay      | [`Bzip::emit`]       | one per BWT visit                                |
//!
//! Each method charges steps and decoded bytes in the same order as the TypeScript loop and stops where the
//! TypeScript loop would await: [`Status::NeedInput`] where it refills bits and [`Status::Yield`] where it would
//! call its yield callback. The caller does that work, then calls the same method again, which continues where it
//! stopped. So the steps, the decoded bytes, the yields and the first error are the same on every backend.
//!
//! The kernel does not check a cancellation signal; the caller checks it each time the kernel returns.
//! [stream] owns complete member framing for Rust callers.

use alloc::vec;
use alloc::vec::Vec;

/// Fixed-width framing for whole-member foreign sessions.
pub mod binding;
mod mtf;
pub mod stream;
pub mod write;

/// The first status of a block error: error `e` is reported as `ERROR_BASE - e`. It matches `BZIP_STATUS_BASE` in
/// `src/native/types.ts`.
pub const ERROR_BASE: i32 = -16;

/// A RUNA/RUNB run would pass the end of the transformed block.
pub const RUN_EXPANSION: i32 = 0;
/// An MTF symbol names no alphabet entry, or the block is full.
pub const MTF_RANGE: i32 = 1;
/// The block used every selector before its end-of-block symbol.
pub const SELECTORS: i32 = 2;
/// A Huffman code matches no symbol of its table.
pub const SYMBOL: i32 = 3;
/// A bit read asked for more bits than the window holds.
pub const INCOMPLETE: i32 = 4;
/// The block ended after four equal bytes, without their count byte.
pub const RLE: i32 = 5;
/// An inverse BWT link points past the block.
pub const POINTER: i32 = 6;
/// The output replay ended before the verified length.
pub const REPLAY: i32 = 7;
/// The step limit would be passed.
pub const STEPS: i32 = 8;
/// The decoded-byte allowance would be passed. The caller charges [`Counters::decoded`], which includes the
/// amount that did not fit, so its own budget reports the error.
pub const DECODED: i32 = 9;

/// Why a kernel method returned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    /// The phase is complete.
    Done,
    /// Fewer than 20 bits are left in the window. The caller refills, then calls again with the new window.
    NeedInput,
    /// The step count reached the next yield point. The caller yields, moves the yield point, then calls again.
    Yield,
    /// The block is invalid or a limit was reached. The value is one of the error constants in this module.
    Error(i32),
}

impl Status {
    /// The status as one number: `0` done, `1` need input, `2` yield, or `ERROR_BASE - e`.
    #[must_use]
    pub const fn code(self) -> i32 {
        match self {
            Self::Done => 0,
            Self::NeedInput => 1,
            Self::Yield => 2,
            Self::Error(error) => ERROR_BASE - error,
        }
    }
}

/// The counters that the caller owns. The kernel reads them on entry and writes them back before it returns.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counters {
    /// Steps used so far in the whole stream.
    pub steps: u64,
    /// The step count at which the next yield is due.
    pub next_yield: u64,
    /// The step limit of the whole stream.
    pub max_steps: u64,
    /// The decoded bytes this call may charge before the caller's budget fails.
    pub decoded_left: u64,
    /// Whether the caller has a yield callback. Without one, a yield point only moves `next_yield`.
    pub yield_on: bool,
    /// Out: decoded bytes charged in this call. The caller adds them to its budget.
    pub decoded: u64,
    /// Out: bits read from the window in this call.
    pub bits: u64,
}

impl Counters {
    fn step(&mut self, count: u64) -> Result<(), i32> {
        if count > self.max_steps - self.steps {
            return Err(STEPS);
        }
        self.steps += count;
        Ok(())
    }

    fn decode(&mut self, count: u64) -> Result<(), i32> {
        if count > self.decoded_left - self.decoded {
            self.decoded += count;
            return Err(DECODED);
        }
        self.decoded += count;
        Ok(())
    }

    /// A yield point of the TypeScript loop. Returns `true` when the caller must yield now.
    fn due(&mut self) -> bool {
        if self.steps < self.next_yield {
            return false;
        }
        if self.yield_on {
            return true;
        }
        self.next_yield = self.steps.saturating_add(4096);
        false
    }
}

const PREFIX_BITS: usize = 8;
const SYMBOL_BITS: usize = 9;

/// A canonical Huffman table with a direct lookup for short codes.
#[derive(Clone, Debug)]
struct Tree {
    counts: [u16; 21],
    first: [u32; 21],
    starts: [u16; 21],
    symbols: Vec<u16>,
    width: usize,
    prefix: [u16; 1 << PREFIX_BITS],
}

impl Tree {
    /// Build a bounded canonical table, rejecting lengths that overfill the available codes.
    fn new(lengths: &[u8]) -> Option<Self> {
        let mut counts = [0u16; 21];
        let mut width = 0;
        for &length in lengths {
            if !(1..=20).contains(&length) {
                return None;
            }
            let length = usize::from(length);
            counts[length] += 1;
            width = width.max(length);
        }
        let mut first = [0u32; 21];
        let mut starts = [0u16; 21];
        let mut code = 0u32;
        let mut used = 0u16;
        let mut left = 1i32;
        for length in 1..=20 {
            left = left * 2 - i32::from(counts[length]);
            if left < 0 {
                return None;
            }
            code = (code + u32::from(counts[length - 1])) * 2;
            first[length] = code;
            starts[length] = used;
            used += counts[length];
        }
        let mut symbols = vec![0u16; lengths.len()];
        let mut prefix = [0u16; 1 << PREFIX_BITS];
        let mut at = 0;
        for length in 1..=width {
            for (symbol, &value) in lengths.iter().enumerate() {
                if usize::from(value) == length {
                    if length <= PREFIX_BITS {
                        let suffix = PREFIX_BITS - length;
                        let code = first[length] as usize + at - usize::from(starts[length]);
                        let start = code << suffix;
                        prefix[start..start + (1 << suffix)].fill(((length as u16) << SYMBOL_BITS) | symbol as u16);
                    }
                    symbols[at] = symbol as u16;
                    at += 1;
                }
            }
        }
        Some(Self {
            counts,
            first,
            starts,
            symbols,
            width,
            prefix,
        })
    }
}

/// Where [`Bzip::symbols`] continues.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum At {
    /// Before the first symbol: refill, then read it.
    First,
    /// A symbol is in `value`; decide what it is.
    Loop,
    /// Add the run symbol in `value` to the run.
    RunAdd,
    /// Refill, then read the next symbol of a run.
    RunNext,
    /// Fill the run into the block, 4096 bytes per pass.
    Fill,
    /// After the run: a yield point, then back to `Loop`.
    RunEnd,
    /// Refill, then read the symbol after an MTF move.
    MtfNext,
    /// After an MTF move: a yield point, then back to `Loop`.
    MtfEnd,
    /// The end-of-block symbol was read.
    Done,
}

/// The inverse BWT walk of `Walker` in `src/codec/bzip/mod.ts`.
#[derive(Clone, Copy, Debug, Default)]
struct Walk {
    position: u32,
    used: u32,
    previous: i32,
    run: u32,
    value: u8,
}

impl Walk {
    fn start(table: &[u32], origin: usize) -> Self {
        Self {
            position: table[origin] >> 8,
            previous: -1,
            ..Self::default()
        }
    }

    /// `Walker.next()`: the next run length (`1`, or a count byte after four equal bytes), or `None` at the end.
    fn next(&mut self, table: &[u32], position: u32, counters: &mut Counters) -> Result<Option<u32>, i32> {
        if self.used == position {
            if self.run == 4 {
                return Err(RLE);
            }
            return Ok(None);
        }
        if self.position >= position {
            return Err(POINTER);
        }
        counters.step(1)?;
        let packed = table[self.position as usize];
        self.position = packed >> 8;
        self.used += 1;
        let value = (packed & 255) as u8;
        if self.run == 4 {
            self.value = self.previous as u8;
            self.run = 0;
            self.previous = -1;
            return Ok(Some(u32::from(value)));
        }
        self.value = value;
        self.run = if self.previous == i32::from(value) {
            self.run + 1
        } else {
            1
        };
        self.previous = i32::from(value);
        Ok(Some(1))
    }

    fn verify_run(
        &mut self,
        table: &[u32],
        position: u32,
        counters: &mut Counters,
        checksum: &mut u32,
        expanded: &mut u64,
    ) -> Result<Option<u32>, i32> {
        let Some(count) = self.next(table, position, counters)? else {
            return Ok(None);
        };
        counters.step(u64::from(count))?;
        counters.decode(u64::from(count))?;
        *expanded += u64::from(count);
        *checksum = crc_repeat(*checksum, self.value, count);
        Ok(Some(count))
    }
}

/// Convert counts to bucket starts. The final count is the table extent.
fn offsets(frequencies: &mut [u32; 256]) -> Option<u32> {
    let mut total = 0u32;
    for frequency in frequencies {
        let count = *frequency;
        *frequency = total;
        total = total.checked_add(count)?;
    }
    Some(total)
}

/// One transformed block's CRC and exact work, with no expanded plaintext staging.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Verification {
    /// Final non-reflected BZip2 block CRC.
    pub checksum: u32,
    /// Number of expanded bytes consumed by verification.
    pub expanded: u32,
    /// Inverse BWT visits, verification visits and expanded-byte work.
    pub steps: u32,
}

/// Link entropy-decoded bytes in place, then compute their block CRC, ready for ordered replay.
/// The low byte of each table entry is the entropy-decoded byte. Any existing high bits are scratch.
/// # Errors
/// Refuses a malformed extent, inconsistent frequencies, invalid RLE, or exceeded work limits.
/// The table may have been partially linked on error.
pub fn verify_transformed(
    table: &mut [u32],
    origin: usize,
    frequencies: &[u32; 256],
    max_steps: u32,
    max_decoded: u32,
) -> Result<Verification, i32> {
    if table.len() > 900_000 || origin >= table.len() {
        return Err(POINTER);
    }
    let mut starts = *frequencies;
    let position = table.len() as u32;
    if offsets(&mut starts) != Some(position) {
        return Err(POINTER);
    }
    let mut counts = *frequencies;
    let mut counters = Counters {
        max_steps: u64::from(max_steps),
        decoded_left: u64::from(max_decoded),
        next_yield: u64::MAX,
        ..Counters::default()
    };
    for i in 0..position {
        counters.step(1)?;
        let byte = (table[i as usize] & 255) as usize;
        if counts[byte] == 0 {
            return Err(POINTER);
        }
        let slot = starts[byte] as usize;
        table[slot] = (table[slot] & 255) | (i << 8);
        starts[byte] += 1;
        counts[byte] -= 1;
    }
    let mut walk = Walk::start(table, origin);
    let (mut checksum, mut expanded) = (u32::MAX, 0);
    while walk
        .verify_run(table, position, &mut counters, &mut checksum, &mut expanded)?
        .is_some()
    {}
    Ok(Verification {
        checksum: checksum ^ u32::MAX,
        expanded: expanded as u32,
        steps: counters.steps as u32,
    })
}

/// One BZip2 stream's kernel state. The transformed block table is allocated once, for the advertised block size.
#[derive(Clone, Debug)]
pub struct Bzip {
    table: Vec<u32>,
    trees: Vec<Tree>,
    selectors: Vec<u8>,
    mtf: [u8; 256],
    frequencies: [u32; 256],
    alphabet: u16,
    origin: u32,
    at: At,
    value: u32,
    selector: usize,
    selected: u32,
    position: u32,
    run: u64,
    weight: u64,
    offset: u64,
    index: u32,
    walk: Walk,
    checksum: u32,
    expanded: u64,
    #[cfg(all(feature = "threads", not(target_family = "wasm")))]
    replay_visits: u32,
    pending: u32,
    written: usize,
}

/// Non-reflected BZip2 CRC-32 contributions for a byte followed by zero through seven zero bytes.
const CRC_TABLES: [[u32; 256]; 8] = crc_tables();

const fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut value = (i as u32) << 24;
        let mut bit = 0;
        while bit < 8 {
            value = (value << 1) ^ if value & 0x8000_0000 != 0 { 0x04c1_1db7 } else { 0 };
            bit += 1;
        }
        table[i] = value;
        i += 1;
    }
    table
}

const fn crc_tables() -> [[u32; 256]; 8] {
    let mut tables = [[0; 256]; 8];
    tables[0] = crc_table();
    let mut distance = 1;
    while distance < tables.len() {
        let mut byte = 0;
        while byte < 256 {
            let previous = tables[distance - 1][byte];
            tables[distance][byte] = (previous << 8) ^ tables[0][(previous >> 24) as usize];
            byte += 1;
        }
        distance += 1;
    }
    tables
}

#[inline]
fn crc_byte(crc: u32, value: u8) -> u32 {
    (crc << 8) ^ CRC_TABLES[0][(crc >> 24) as usize ^ usize::from(value)]
}

/// Fold RLE1 repeats eight at a time. The last four bytes contribute the same
/// value in every full group. The first four XOR with the incoming register.
#[inline]
fn crc_repeat(mut crc: u32, value: u8, mut count: u32) -> u32 {
    if count >= 8 {
        let index = usize::from(value);
        let tail = CRC_TABLES[3][index] ^ CRC_TABLES[2][index] ^ CRC_TABLES[1][index] ^ CRC_TABLES[0][index];
        let word = u32::from_be_bytes([value; 4]);
        while count >= 8 {
            let [a, b, c, d] = (crc ^ word).to_be_bytes().map(usize::from);
            crc = CRC_TABLES[7][a] ^ CRC_TABLES[6][b] ^ CRC_TABLES[5][c] ^ CRC_TABLES[4][d] ^ tail;
            count -= 8;
        }
    }
    for _ in 0..count {
        crc = crc_byte(crc, value);
    }
    crc
}

/// Reads one bit at `bit` in `window`, most significant bit first.
fn bit_at(window: &[u8], bit: u64) -> u32 {
    u32::from((window[(bit >> 3) as usize] >> (7 - (bit & 7))) & 1)
}

impl Bzip {
    /// A state for blocks of at most `block_bytes` transformed bytes.
    #[must_use]
    pub fn new(block_bytes: u32) -> Self {
        Self {
            table: vec![0; block_bytes as usize],
            trees: Vec::new(),
            selectors: Vec::new(),
            mtf: [0; 256],
            frequencies: [0; 256],
            alphabet: 0,
            origin: 0,
            at: At::First,
            value: 0,
            selector: 0,
            selected: 0,
            position: 0,
            run: 0,
            weight: 0,
            offset: 0,
            index: 0,
            walk: Walk::default(),
            checksum: 0,
            expanded: 0,
            #[cfg(all(feature = "threads", not(target_family = "wasm")))]
            replay_visits: 0,
            pending: 0,
            written: 0,
        }
    }

    /// Starts a block. `alphabet` holds the used byte values, `lengths` holds `trees` tables of
    /// `alphabet.len() + 2` code lengths each, and `origin` is the BWT origin from the block header.
    ///
    /// Returns `false` when the shapes do not agree.
    pub fn start(&mut self, alphabet: &[u8], selectors: &[u8], lengths: &[u8], trees: usize, origin: u32) -> bool {
        let symbols = alphabet.len() + 2;
        if alphabet.is_empty()
            || alphabet.len() > 256
            || !(1..=6).contains(&trees)
            || selectors.is_empty()
            || selectors.len() > 32767
            || lengths.len() != symbols * trees
        {
            return false;
        }
        if selectors.iter().any(|&selector| usize::from(selector) >= trees) {
            return false;
        }
        let Some(tables) = lengths.chunks_exact(symbols).map(Tree::new).collect() else {
            return false;
        };
        self.trees = tables;
        self.selectors.clear();
        self.selectors.reserve_exact(selectors.len());
        self.selectors.extend_from_slice(selectors);
        self.mtf = [0; 256];
        self.mtf[..alphabet.len()].copy_from_slice(alphabet);
        self.frequencies = [0; 256];
        self.alphabet = alphabet.len() as u16;
        self.origin = origin;
        self.at = At::First;
        self.selector = 0;
        self.selected = 0;
        self.position = 0;
        true
    }

    /// The transformed length of the block, after [`Bzip::symbols`] returned [`Status::Done`].
    #[must_use]
    pub const fn position(&self) -> u32 {
        self.position
    }

    /// The block CRC, after [`Bzip::verify`] returned [`Status::Done`].
    #[must_use]
    pub const fn checksum(&self) -> u32 {
        !self.checksum
    }

    /// The expanded length of the block, after [`Bzip::verify`] returned [`Status::Done`].
    #[must_use]
    pub const fn expanded(&self) -> u64 {
        self.expanded
    }

    /// Decodes one Huffman symbol, as `next()` and `symbol()` do in `src/codec/bzip/mod.ts`.
    fn next(&mut self, window: &[u8], bit: &mut u64, counters: &mut Counters) -> Result<u32, i32> {
        if self.selected == 0 {
            // The TypeScript selector index starts at -1; `selector` counts the selectors already used.
            if self.selector >= self.selectors.len() {
                return Err(SELECTORS);
            }
            self.selector += 1;
            self.selected = 50;
        }
        self.selected -= 1;
        let tree = &self.trees[usize::from(self.selectors[self.selector - 1])];
        let total = window.len() as u64 * 8;
        if total - *bit >= PREFIX_BITS as u64 {
            let from = (*bit / 8) as usize;
            let shift = (*bit % 8) as u32;
            let first = u16::from(window[from]) << shift;
            let next = if shift == 0 {
                0
            } else {
                u16::from(window[from + 1]) >> (8 - shift)
            };
            let entry = tree.prefix[usize::from((first | next) as u8)];
            let length = u64::from(entry >> SYMBOL_BITS);
            // When the symbol would cross the work limit, the bit loop stops at
            // the same bit as the scalar reference and reports its partial charge.
            if length != 0 && length <= counters.max_steps.saturating_sub(counters.steps) {
                counters.step(length)?;
                *bit += length;
                return Ok(u32::from(entry & ((1 << SYMBOL_BITS) - 1)));
            }
        }
        let mut code = 0u32;
        for length in 1..=tree.width {
            if *bit >= total {
                return Err(INCOMPLETE);
            }
            counters.step(1)?;
            code = code * 2 + bit_at(window, *bit);
            *bit += 1;
            let delta = i64::from(code) - i64::from(tree.first[length]);
            if delta >= 0 && delta < i64::from(tree.counts[length]) {
                let at = usize::from(tree.starts[length]) + delta as usize;
                return Ok(u32::from(tree.symbols[at]));
            }
        }
        Err(SYMBOL)
    }

    /// Decodes Huffman symbols, MTF moves and RUNA/RUNB runs into the transformed block, from the window's bits
    /// starting at bit `bit` (0..8 of the first byte). [`Counters::bits`] reports the bits read.
    pub fn symbols(&mut self, window: &[u8], bit: u8, counters: &mut Counters) -> Status {
        counters.decoded = 0;
        let start = u64::from(bit.min(7));
        let mut at = start;
        let status = self.symbols_from(window, &mut at, counters);
        counters.bits = at - start;
        status
    }

    fn symbols_from(&mut self, window: &[u8], bit: &mut u64, counters: &mut Counters) -> Status {
        let total = window.len() as u64 * 8;
        let eob = u32::from(self.alphabet) + 1;
        let block = self.table.len() as u64;
        loop {
            match self.at {
                At::First | At::RunNext | At::MtfNext => {
                    if total - *bit < 20 {
                        return Status::NeedInput;
                    }
                    let value = match self.next(window, bit, counters) {
                        Ok(value) => value,
                        Err(error) => return Status::Error(error),
                    };
                    self.value = value;
                    self.at = match self.at {
                        At::First => At::Loop,
                        At::MtfNext => At::MtfEnd,
                        _ if value < 2 => At::RunAdd,
                        _ => {
                            if let Err(error) = counters.decode(self.run) {
                                return Status::Error(error);
                            }
                            self.offset = 0;
                            At::Fill
                        }
                    };
                }
                At::Loop => {
                    if self.value == eob {
                        self.at = At::Done;
                        return Status::Done;
                    }
                    if self.value < 2 {
                        self.run = 0;
                        self.weight = 1;
                        self.at = At::RunAdd;
                        continue;
                    }
                    let index = self.value - 1;
                    if index >= u32::from(self.alphabet) || u64::from(self.position) == block {
                        return Status::Error(MTF_RANGE);
                    }
                    if let Err(error) = counters.step(u64::from(index) + 1) {
                        return Status::Error(error);
                    }
                    if let Err(error) = counters.decode(1) {
                        return Status::Error(error);
                    }
                    let byte = mtf::front(&mut self.mtf, index as usize);
                    self.table[self.position as usize] = u32::from(byte);
                    self.position += 1;
                    self.frequencies[usize::from(byte)] += 1;
                    self.at = At::MtfNext;
                }
                At::RunAdd => {
                    let add = u64::from(self.value + 1).saturating_mul(self.weight);
                    if add > block - u64::from(self.position) - self.run {
                        return Status::Error(RUN_EXPANSION);
                    }
                    self.run += add;
                    self.weight = self.weight.saturating_mul(2);
                    self.at = At::RunNext;
                }
                At::Fill => {
                    if self.offset >= self.run {
                        let byte = self.mtf[0];
                        self.frequencies[usize::from(byte)] += self.run as u32;
                        self.position += self.run as u32;
                        self.at = At::RunEnd;
                        continue;
                    }
                    let count = (self.run - self.offset).min(4096);
                    if let Err(error) = counters.step(count) {
                        return Status::Error(error);
                    }
                    let from = (u64::from(self.position) + self.offset) as usize;
                    self.table[from..from + count as usize].fill(u32::from(self.mtf[0]));
                    self.offset += 4096;
                    if counters.due() {
                        return Status::Yield;
                    }
                }
                At::RunEnd => {
                    self.at = At::Loop;
                    if counters.due() {
                        return Status::Yield;
                    }
                }
                At::MtfEnd => {
                    self.at = At::Loop;
                    if counters.due() {
                        return Status::Yield;
                    }
                }
                At::Done => return Status::Done,
            }
        }
    }

    /// Links the transformed block into the inverse BWT vector, one step per byte, yielding every 4096 bytes when due.
    pub fn invert(&mut self, counters: &mut Counters) -> Status {
        counters.decoded = 0;
        counters.bits = 0;
        if self.at == At::Done {
            // First call for this block: turn byte frequencies into start offsets.
            offsets(&mut self.frequencies).expect("entropy counts fit the admitted block");
            self.index = 0;
            self.at = At::First;
        }
        while self.index < self.position {
            let i = self.index;
            if let Err(error) = counters.step(1) {
                return Status::Error(error);
            }
            let byte = (self.table[i as usize] & 255) as usize;
            let slot = self.frequencies[byte];
            self.frequencies[byte] = slot + 1;
            self.table[slot as usize] |= i << 8;
            self.index += 1;
            if i & 4095 == 0 && counters.due() {
                return Status::Yield;
            }
        }
        self.walk = self.walker();
        self.checksum = u32::MAX;
        self.expanded = 0;
        #[cfg(all(feature = "threads", not(target_family = "wasm")))]
        {
            self.replay_visits = self.position;
        }
        self.pending = 0;
        Status::Done
    }

    fn walker(&self) -> Walk {
        Walk::start(&self.table, self.origin as usize)
    }

    /// Walks the block once to compute its CRC and expanded length.
    pub fn verify(&mut self, counters: &mut Counters) -> Status {
        counters.decoded = 0;
        counters.bits = 0;
        loop {
            let _count = match self.walk.verify_run(
                &self.table,
                self.position,
                counters,
                &mut self.checksum,
                &mut self.expanded,
            ) {
                Ok(Some(count)) => count,
                Ok(None) => break,
                Err(error) => return Status::Error(error),
            };
            // A terminal RLE count of zero was consumed by verification but is
            // past the end of the plaintext span that replay must fill.
            #[cfg(all(feature = "threads", not(target_family = "wasm")))]
            if _count == 0 && self.walk.used == self.position {
                self.replay_visits = self.position - 1;
            }
            if counters.due() {
                return Status::Yield;
            }
        }
        self.walk = self.walker();
        self.pending = 0;
        self.written = 0;
        Status::Done
    }

    /// Fills `out` with the next replayed bytes. The caller charged the output, the decoded bytes and the steps
    /// for `out.len()` bytes before the first call, and passes the same `out` again after a yield.
    pub fn emit(&mut self, out: &mut [u8], counters: &mut Counters) -> Status {
        counters.decoded = 0;
        counters.bits = 0;
        while self.written < out.len() {
            if self.pending == 0 {
                match self.walk.next(&self.table, self.position, counters) {
                    Ok(Some(0)) => continue,
                    Ok(Some(count)) => self.pending = count,
                    Ok(None) => return Status::Error(REPLAY),
                    Err(error) => return Status::Error(error),
                }
            }
            let size = (self.pending as usize).min(out.len() - self.written);
            out[self.written..self.written + size].fill(self.walk.value);
            self.written += size;
            self.pending -= size as u32;
            if self.written & 4095 == 0 && counters.due() {
                return Status::Yield;
            }
        }
        self.written = 0;
        Status::Done
    }
}

/// The length of the number array that [`Bzip::call`] reads and writes.
pub const NUMBERS: usize = 9;

/// The phase that [`Bzip::call`] runs: [`Bzip::symbols`].
pub const SYMBOLS: u32 = 0;
/// The phase that [`Bzip::call`] runs: [`Bzip::invert`].
pub const INVERT: u32 = 1;
/// The phase that [`Bzip::call`] runs: [`Bzip::verify`].
pub const VERIFY: u32 = 2;
/// The phase that [`Bzip::call`] runs: [`Bzip::emit`].
pub const EMIT: u32 = 3;

impl Bzip {
    /// Runs phase `op` for an adapter that passes the counters as [`NUMBERS`] floats:
    ///
    /// | Index | In                     | Out                                      |
    /// | ----- | ---------------------- | ---------------------------------------- |
    /// | 0     | steps                  | steps                                    |
    /// | 1     | next yield             | next yield                               |
    /// | 2     | step limit             |                                          |
    /// | 3     | decoded bytes allowed  |                                          |
    /// | 4     | `1` with a yield, else `0` |                                      |
    /// | 5     |                        | decoded bytes charged                    |
    /// | 6     |                        | bits read                                |
    /// | 7     |                        | block length (symbols), CRC (verify)     |
    /// | 8     |                        | expanded length (verify)                 |
    ///
    /// Returns [`Status::code`], or `ERROR_BASE + 1` for an unknown phase or a short array.
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_precision_loss
    )]
    pub fn call(&mut self, op: u32, window: &[u8], bit: u8, out: &mut [u8], numbers: &mut [f64]) -> i32 {
        if numbers.len() < NUMBERS {
            return ERROR_BASE + 1;
        }
        let mut counters = Counters {
            steps: numbers[0] as u64,
            next_yield: numbers[1] as u64,
            max_steps: numbers[2] as u64,
            decoded_left: numbers[3] as u64,
            yield_on: numbers[4] != 0.0,
            decoded: 0,
            bits: 0,
        };
        let status = match op {
            SYMBOLS => self.symbols(window, bit, &mut counters),
            INVERT => self.invert(&mut counters),
            VERIFY => self.verify(&mut counters),
            EMIT => self.emit(out, &mut counters),
            _ => return ERROR_BASE + 1,
        };
        numbers[0] = counters.steps as f64;
        numbers[1] = counters.next_yield as f64;
        numbers[5] = counters.decoded as f64;
        numbers[6] = counters.bits as f64;
        if status == Status::Done {
            match op {
                SYMBOLS => numbers[7] = f64::from(self.position),
                VERIFY => {
                    numbers[7] = f64::from(self.checksum());
                    numbers[8] = self.expanded as f64;
                }
                _ => {}
            }
        }
        status.code()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counters() -> Counters {
        Counters {
            max_steps: u64::MAX / 2,
            next_yield: u64::MAX / 2,
            decoded_left: u64::MAX / 2,
            ..Counters::default()
        }
    }

    #[test]
    fn the_crc_table_matches_the_bzip2_polynomial() {
        assert_eq!(CRC_TABLES[0][1], 0x04c1_1db7);
        assert_eq!(CRC_TABLES[0][255], 0xb1f7_40b4);
    }

    #[test]
    fn bzip_crc_windows_match_the_bitwise_reference_for_every_repeat_length() {
        for byte in 0..=u8::MAX {
            let state = u32::from(byte).wrapping_mul(0x9325_4ef7) ^ u32::MAX;
            let mut expected = state;
            for count in 0..=255 {
                assert_eq!(crc_repeat(state, byte, count), expected, "{byte} repeated {count}");
                expected ^= u32::from(byte) << 24;
                for _ in 0..8 {
                    expected = (expected << 1) ^ if expected >> 31 != 0 { 0x04c1_1db7 } else { 0 };
                }
            }
        }
    }

    #[test]
    fn bzip_prefix_lookup_preserves_symbols_bits_and_budget_refusals() {
        let canonical = [(0, 1), (4, 3), (5, 3), (384, 9), (385, 9), (790528, 20)];
        let lengths = [1, 3, 3, 9, 9, 20];
        let mut decoder = Bzip::new(16);
        for (symbol, (code, width)) in canonical.into_iter().enumerate() {
            for offset in 0..8 {
                let window = (code as u32) << (32 - offset - width);
                for allowance in 0..=width {
                    assert!(decoder.start(b"abcd", &[0], &lengths, 1, 0));
                    let mut counters = Counters {
                        max_steps: allowance,
                        ..counters()
                    };
                    let mut bit = offset;
                    let result = decoder.next(&window.to_be_bytes(), &mut bit, &mut counters);
                    assert_eq!(
                        result,
                        if allowance == width {
                            Ok(symbol as u32)
                        } else {
                            Err(STEPS)
                        }
                    );
                    assert_eq!(bit, offset + allowance);
                    assert_eq!(counters.steps, allowance);
                }
            }
        }
    }

    #[test]
    fn bzip_borrowed_verification_matches_the_cursor_and_refuses_bad_admission() {
        let mut frequencies = [0; 256];
        frequencies[b'A' as usize] = 1;
        let mut table = [u32::from(b'A')];
        let result = verify_transformed(&mut table, 0, &frequencies, 3, 1).unwrap();
        assert_eq!(result.checksum, crc_byte(u32::MAX, b'A') ^ u32::MAX);
        assert_eq!(result.expanded, 1);
        assert_eq!(result.steps, 3);
        assert_eq!(table, [u32::from(b'A')]);
        assert_eq!(verify_transformed(&mut table, 0, &frequencies, 2, 1), Err(STEPS));
        assert_eq!(verify_transformed(&mut table, 0, &frequencies, 3, 0), Err(DECODED));

        frequencies[b'A' as usize] = 0;
        frequencies[b'B' as usize] = 1;
        assert_eq!(verify_transformed(&mut table, 0, &frequencies, 3, 1), Err(POINTER));
        assert_eq!(verify_transformed(&mut table, 1, &frequencies, 3, 1), Err(POINTER));
    }

    #[test]
    fn a_block_with_a_bad_shape_does_not_start() {
        let mut state = Bzip::new(16);
        assert!(!state.start(&[], &[0], &[1, 1], 1, 0));
        assert!(!state.start(&[97], &[3], &[1, 2, 2], 1, 0));
        assert!(state.start(&[97], &[0], &[1, 2, 2], 1, 0));
    }

    #[test]
    fn a_short_window_asks_for_input_before_any_work() {
        let mut state = Bzip::new(16);
        assert!(state.start(&[97], &[0], &[1, 2, 2], 1, 0));
        let mut counters = counters();
        assert_eq!(state.symbols(&[0, 0], 0, &mut counters), Status::NeedInput);
        assert_eq!(counters.steps, 0);
        assert_eq!(counters.bits, 0);
    }

    #[test]
    fn one_literal_decodes_through_every_phase() {
        // Alphabet {97}; symbols RUNA=0 (code 0), RUNB=1 (code 10), EOB=2 (code 11).
        // Codes: RUNA -> one 'a' run of 1; then EOB.
        let mut state = Bzip::new(16);
        assert!(state.start(&[97], &[0], &[1, 2, 2], 1, 0));
        let mut counters = counters();
        // Bits: 0 (RUNA) 11 (EOB), then zero padding to 20+ bits each time.
        let window = [0b0110_0000, 0, 0, 0, 0, 0];
        assert_eq!(state.symbols(&window, 0, &mut counters), Status::Done);
        assert_eq!(counters.bits, 3);
        assert_eq!(state.position(), 1);
        assert_eq!(state.invert(&mut counters), Status::Done);
        assert_eq!(state.verify(&mut counters), Status::Done);
        assert_eq!(state.expanded(), 1);
        let mut out = [0u8; 1];
        assert_eq!(state.emit(&mut out, &mut counters), Status::Done);
        assert_eq!(out, [97]);
    }

    #[test]
    fn the_step_limit_stops_at_the_charge_that_does_not_fit() {
        let mut state = Bzip::new(16);
        assert!(state.start(&[97], &[0], &[1, 2, 2], 1, 0));
        let mut counters = counters();
        counters.max_steps = 2;
        let window = [0b0110_0000, 0, 0, 0, 0, 0];
        assert_eq!(state.symbols(&window, 0, &mut counters), Status::Error(STEPS));
        assert_eq!(counters.steps, 2);
    }
}
