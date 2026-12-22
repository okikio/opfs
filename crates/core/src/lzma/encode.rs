//! Greedy LZMA1 encoding for the fixed Lzip properties lc=3, lp=0, pb=2.

use alloc::vec::Vec;

use crate::match_prefix::prefix;

const PROBABILITY_SCALE: u32 = 2048;
const NORMALIZE_AT: u32 = 1 << 24;
const LITERAL_BASE: usize = 1846;
const MATCH_LENGTH_BASE: usize = 818;
const REPEAT_LENGTH_BASE: usize = 1332;
const MAX_MATCH: usize = 273;
const DICTIONARY: usize = 1 << 16;
const NONE: u32 = u32::MAX;

pub(crate) enum EncodeError {
    Output,
    Allocation,
}

/// Expose a writable span for the next resolved range-coder bytes.
pub(crate) trait EncodeOutput {
    fn span(&mut self, at: usize, end: usize) -> Result<&mut [u8], EncodeError>;
}

impl EncodeOutput for [u8] {
    fn span(&mut self, at: usize, end: usize) -> Result<&mut [u8], EncodeError> {
        self.get_mut(at..end).ok_or(EncodeError::Output)
    }
}

/// Model and match scratch can be reset between independent members.
#[derive(Default)]
pub(crate) struct Encoder {
    probs: Vec<u16>,
    recent: Vec<u32>,
}

impl Encoder {
    pub(crate) fn write<Output: EncodeOutput + ?Sized>(
        &mut self,
        input: &[u8],
        output: &mut Output,
    ) -> Result<usize, EncodeError> {
        let hash_bits = (usize::BITS - input.len().leading_zeros()).clamp(2, 14);
        reset(&mut self.recent, 1 << hash_bits, NONE)?;
        reset(&mut self.probs, LITERAL_BASE + 8 * 768, (PROBABILITY_SCALE / 2) as u16)?;
        let mut range = Range {
            low: 0,
            width: u32::MAX,
            cache: 0,
            pending: 1,
            probs: &mut self.probs,
            output,
            written: 0,
        };
        let last_word = input.len().checked_sub(4);
        let mut state = 0;
        let mut distance = 0;
        let mut at = 0;
        while at < input.len() {
            let previous = match last_word {
                Some(last) if at <= last => remember(&mut self.recent, hash_bits, input, at),
                _ => NONE,
            };
            let position = at & 3;
            let from = previous as usize;
            let state_position = state * 16 + position;
            if previous != NONE && at - from <= DICTIONARY && word(input, from) == word(input, at) {
                let next_distance = at - from;
                let limit = MAX_MATCH.min(input.len() - at);
                // Both ranges are immutable and can overlap. The common prefix
                // routine selects the target's safe scalar or SIMD comparison.
                let length = 4 + prefix(&input[from + 4..from + limit], &input[at + 4..at + limit]);
                range.bit(state_position, true)?;
                if distance == next_distance {
                    range.bit(192 + state, true)?;
                    range.bit(204 + state, false)?;
                    range.bit(240 + state_position, true)?;
                    length_code(&mut range, REPEAT_LENGTH_BASE, position, length)?;
                    state = if state < 7 { 8 } else { 11 };
                } else {
                    range.bit(192 + state, false)?;
                    length_code(&mut range, MATCH_LENGTH_BASE, position, length)?;
                    distance_code(&mut range, length, (next_distance - 1) as u32)?;
                    distance = next_distance;
                    state = if state < 7 { 7 } else { 10 };
                }
                let end = at + length;
                let last = last_word.expect("match needs a full word");
                for offset in at + 1..end.min(last + 1) {
                    remember(&mut self.recent, hash_bits, input, offset);
                }
                at = end;
            } else {
                range.bit(state_position, false)?;
                literal(&mut range, input, at, distance, state >= 7)?;
                state = if state < 4 {
                    0
                } else if state < 10 {
                    state - 3
                } else {
                    state - 6
                };
                at += 1;
            }
        }
        let position = at & 3;
        range.bit(state * 16 + position, true)?;
        range.bit(192 + state, false)?;
        length_code(&mut range, MATCH_LENGTH_BASE, position, 2)?;
        distance_code(&mut range, 2, u32::MAX)?;
        range.finish()
    }
}

fn reset<T: Copy>(buffer: &mut Vec<T>, count: usize, value: T) -> Result<(), EncodeError> {
    buffer
        .try_reserve_exact(count.saturating_sub(buffer.len()))
        .map_err(|_| EncodeError::Allocation)?;
    buffer.resize(count, value);
    buffer.fill(value);
    Ok(())
}

fn word(input: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(input[at..at + 4].try_into().expect("admitted match word"))
}

/// Keep the newest candidate for each bounded four-byte hash.
fn remember(recent: &mut [u32], hash_bits: u32, input: &[u8], at: usize) -> u32 {
    let hash = word(input, at).wrapping_mul(0x9e37_79b1) >> (32 - hash_bits);
    core::mem::replace(&mut recent[hash as usize], at as u32)
}

/// Keep a low word and its pending carry separately from published output.
struct Range<'a, Output: ?Sized> {
    low: u64,
    width: u32,
    cache: u8,
    pending: usize,
    probs: &'a mut [u16],
    output: &'a mut Output,
    written: usize,
}

impl<Output: EncodeOutput + ?Sized> Range<'_, Output> {
    fn bit(&mut self, at: usize, bit: bool) -> Result<(), EncodeError> {
        let probability = u32::from(self.probs[at]);
        let bound = (self.width >> 11) * probability;
        if bit {
            self.low += u64::from(bound);
            self.width -= bound;
            self.probs[at] = (probability - (probability >> 5)) as u16;
        } else {
            self.width = bound;
            self.probs[at] = (probability + ((PROBABILITY_SCALE - probability) >> 5)) as u16;
        }
        self.normalize()
    }

    fn tree(&mut self, base: usize, count: u32, value: u32, reverse: bool) -> Result<(), EncodeError> {
        let mut node = 1;
        for i in 0..count {
            let bit = (value >> if reverse { i } else { count - i - 1 }) & 1 != 0;
            self.bit(base + node, bit)?;
            node = node * 2 + usize::from(bit);
        }
        Ok(())
    }

    fn direct(&mut self, count: u32, value: u32) -> Result<(), EncodeError> {
        for i in (0..count).rev() {
            self.width >>= 1;
            if (value >> i) & 1 != 0 {
                self.low += u64::from(self.width);
            }
            self.normalize()?;
        }
        Ok(())
    }

    fn finish(mut self) -> Result<usize, EncodeError> {
        // Five shifts select the final code word and flush pending carry bytes.
        for _ in 0..5 {
            self.shift()?;
        }
        Ok(self.written)
    }

    fn normalize(&mut self) -> Result<(), EncodeError> {
        if self.width < NORMALIZE_AT {
            self.width <<= 8;
            self.shift()?;
        }
        Ok(())
    }

    fn shift(&mut self) -> Result<(), EncodeError> {
        let word = self.low as u32;
        let carry = (self.low >> 32) as u8;
        // A run of 0xff bytes waits for the following byte to resolve its carry.
        if word < 0xff00_0000 || carry != 0 {
            let end = self.written + self.pending;
            let run = self.output.span(self.written, end)?;
            let (first, rest) = run.split_first_mut().expect("pending run includes its first byte");
            *first = self.cache.wrapping_add(carry);
            rest.fill(u8::MAX.wrapping_add(carry));
            self.written = end;
            self.pending = 0;
            self.cache = (word >> 24) as u8;
        }
        self.pending += 1;
        self.low = u64::from(word << 8);
        Ok(())
    }
}

/// Emit the packed length minus two in one of the three length trees.
fn length_code<Output: EncodeOutput + ?Sized>(
    range: &mut Range<'_, Output>,
    base: usize,
    position: usize,
    length: usize,
) -> Result<(), EncodeError> {
    let value = (length - 2) as u32;
    range.bit(base, value >= 8)?;
    if value < 8 {
        return range.tree(base + 2 + position * 8, 3, value, false);
    }
    range.bit(base + 1, value >= 16)?;
    if value < 16 {
        range.tree(base + 130 + position * 8, 3, value - 8, false)
    } else {
        range.tree(base + 258, 8, value - 16, false)
    }
}

/// Wire distances are zero-based. The all-ones distance terminates the stream.
fn distance_code<Output: EncodeOutput + ?Sized>(
    range: &mut Range<'_, Output>,
    length: usize,
    distance: u32,
) -> Result<(), EncodeError> {
    let slot = if distance < 4 {
        distance
    } else {
        let high = 31 - distance.leading_zeros();
        high * 2 + ((distance >> (high - 1)) & 1)
    };
    range.tree(432 + (length - 2).min(3) * 64, 6, slot, false)?;
    if slot < 4 {
        return Ok(());
    }
    let count = (slot >> 1) - 1;
    let base = (2 + (slot & 1)) << count;
    let tail = distance - base;
    if slot < 14 {
        range.tree((688 + base - slot - 1) as usize, count, tail, true)
    } else {
        range.direct(count - 4, tail >> 4)?;
        range.tree(802, 4, tail & 15, true)
    }
}

/// After a match, a literal can reuse the matched-byte context up to its first differing bit.
fn literal<Output: EncodeOutput + ?Sized>(
    range: &mut Range<'_, Output>,
    input: &[u8],
    at: usize,
    distance: usize,
    mut predicted: bool,
) -> Result<(), EncodeError> {
    let previous = at.checked_sub(1).map_or(0, |offset| input[offset]);
    let base = LITERAL_BASE + usize::from(previous >> 5) * 768;
    let matched = if predicted { input[at - distance] } else { 0 };
    let mut node = 1;
    for shift in (0..8).rev() {
        let bit = (input[at] >> shift) & 1;
        let expected = (matched >> shift) & 1;
        let context = if predicted {
            (1 + usize::from(expected)) * 256
        } else {
            0
        };
        range.bit(base + context + node, bit != 0)?;
        predicted &= bit == expected;
        node = node * 2 + usize::from(bit);
    }
    Ok(())
}
