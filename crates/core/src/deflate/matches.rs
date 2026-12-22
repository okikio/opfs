//! Fixed Huffman encoding with one bounded match candidate per three-byte hash.

use super::{DISTANCES, LENGTH_BITS, LENGTHS};
use crate::match_prefix::prefix;

/// Number of hash slots required by a full logical block.
pub const FIXED_MATCH_SLOTS: usize = 8192;
/// Maximum fixed candidate extent: nine bits per literal, plus header, EOB and incoming carry.
pub(super) const CANDIDATE_BYTES: usize = (9 * super::encode::BLOCK_BYTES + 17).div_ceil(8);

/// Bits that belong to a partially emitted byte in the preceding block.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Carry {
    pub(super) bits: u16,
    pub(super) width: u8,
}

struct Bits<'a> {
    bytes: &'a mut [u8; CANDIDATE_BYTES],
    written: usize,
    carry: Carry,
}

impl Bits<'_> {
    /// Integer fields enter low-bit first. Huffman codes are reversed before this call.
    fn push(&mut self, bits: u16, width: u8) {
        let mut accumulator = u32::from(self.carry.bits) | (u32::from(bits) << self.carry.width);
        self.carry.width += width;
        while self.carry.width >= 8 {
            self.bytes[self.written] = accumulator as u8;
            self.written += 1;
            accumulator >>= 8;
            self.carry.width -= 8;
        }
        self.carry.bits = accumulator as u16;
    }

    fn symbol(&mut self, symbol: usize) {
        let code = FIXED_CODES[symbol];
        self.push(code >> 4, (code & 15) as u8);
    }
}

/// The low four bits store code width. The remaining bits store the reversed RFC 1951 code.
const fn fixed_codes() -> [u16; 286] {
    let mut codes = [0; 286];
    let mut index = 0;
    while index < codes.len() {
        let symbol = index as u16;
        let (value, width) = match symbol {
            0..=143 => (0x30 + symbol, 8),
            144..=255 => (0x190 + symbol - 144, 9),
            256..=279 => (symbol - 256, 7),
            _ => (0xc0 + symbol - 280, 8),
        };
        codes[index] = (value.reverse_bits() >> (16 - width)) << 4 | width;
        index += 1;
    }
    codes
}

static FIXED_CODES: [u16; 286] = fixed_codes();

fn range(bases: &[usize], value: usize) -> usize {
    bases.partition_point(|&base| base <= value) - 1
}

fn hash(bytes: &[u8], at: usize, shift: u32) -> usize {
    let prefix = (u32::from(bytes[at]) << 16) | (u32::from(bytes[at + 1]) << 8) | u32::from(bytes[at + 2]);
    (prefix.wrapping_mul(0x9e37_79b1) >> shift) as usize
}

/// Try one fixed block. The prefix before start is available as history without emitting it.
pub(super) fn candidate(
    input: &[u8],
    output: &mut [u8; CANDIDATE_BYTES],
    positions: &mut [u16; FIXED_MATCH_SLOTS],
    carry: Carry,
    final_block: bool,
    total: usize,
    start: usize,
) -> Option<(usize, Carry)> {
    let (mut length, mut pending) = fixed_block(input, output, positions, carry, final_block, total, start);
    if !fits(input.len() - start, length, pending.width, carry.width) {
        return None;
    }
    if final_block && pending.width != 0 {
        output[length] = pending.bits as u8;
        length += 1;
        pending = Carry::default();
    }
    Some((length, pending))
}

/// Count a partial byte once even when its bits span two logical blocks. This keeps
/// the stream within its all-stored bound without dropping valid carry bits.
pub(super) fn fits(input: usize, whole: usize, pending: u8, incoming: u8) -> bool {
    whole + usize::from(pending != 0) - usize::from(incoming != 0) <= input + 5
}

/// Write a fixed block including its EOB. The returned carry is never padded.
pub(super) fn fixed_block(
    input: &[u8],
    output: &mut [u8; CANDIDATE_BYTES],
    positions: &mut [u16; FIXED_MATCH_SLOTS],
    carry: Carry,
    final_block: bool,
    total: usize,
    start: usize,
) -> (usize, Carry) {
    // Before the first full block the only candidate is a terminal short block.
    let hash_bits = total.clamp(16, FIXED_MATCH_SLOTS).next_power_of_two().trailing_zeros();
    let positions = &mut positions[..1 << hash_bits];
    positions.fill(0);
    let shift = 32 - hash_bits;
    let mut bits = Bits {
        bytes: output,
        written: 0,
        carry,
    };
    bits.push(if final_block { 3 } else { 2 }, 3); // BTYPE=01 and BFINAL.

    // The prefix can be 32 KiB and the payload 16 KiB. Start+payload fits in the u16 index.
    // A triple may cross the history boundary when a short-distance match overlaps it.
    for at in 0..start.min(input.len().saturating_sub(2)) {
        positions[hash(input, at, shift)] = (at + 1) as u16;
    }
    let mut at = start;
    while at + 2 < input.len() {
        let key = hash(input, at, shift);
        let previous = positions[key];
        positions[key] = (at + 1) as u16;
        if previous != 0 {
            let from = usize::from(previous) - 1;
            if at - from <= 32768 && input[from..from + 3] == input[at..at + 3] {
                let maximum = (input.len() - at).min(258);
                let count = 3 + prefix(&input[from + 3..from + maximum], &input[at + 3..at + maximum]);
                let distance = at - from;
                let length_code = range(&LENGTHS, count);
                let distance_code = range(&DISTANCES, distance);
                let extra = (distance_code >> 1).saturating_sub(1) as u8;
                let code = FIXED_CODES[257 + length_code];
                // A distant three-byte match can cost more than its literals.
                if usize::from((code & 15) as u8 + LENGTH_BITS[length_code] + 5 + extra) <= count * 8 {
                    bits.push(code >> 4, (code & 15) as u8);
                    bits.push((count - LENGTHS[length_code]) as u16, LENGTH_BITS[length_code]);
                    bits.push((distance_code as u16).reverse_bits() >> 11, 5);
                    bits.push((distance - DISTANCES[distance_code]) as u16, extra);
                    at += count;
                    // Retain a nearby candidate for the token immediately after this match.
                    if at + 1 < input.len() {
                        positions[hash(input, at - 1, shift)] = at as u16;
                    }
                    continue;
                }
            }
        }
        bits.symbol(usize::from(input[at]));
        at += 1;
    }
    for &literal in &input[at..] {
        bits.symbol(usize::from(literal));
    }
    bits.symbol(256);

    (bits.written, bits.carry)
}

#[cfg(test)]
mod tests {
    use super::prefix;

    #[test]
    fn match_prefix_checks_every_byte_before_the_tail() {
        let input: [u8; 288] = core::array::from_fn(|index| (index * 37 + 193) as u8);
        for alignment in 0..16 {
            let mut copy = [0; 288];
            for width in 0..=255 {
                let expected = &input[alignment..alignment + width];
                copy[15 - alignment..15 - alignment + width].copy_from_slice(expected);
                let actual = &mut copy[15 - alignment..15 - alignment + width];
                assert_eq!(prefix(expected, actual), width);
                for first in 0..width {
                    actual[first] ^= 0x80;
                    assert_eq!(prefix(expected, actual), first);
                    actual[first] ^= 0x80;
                }
            }
        }
        let repeated = [0xff; 256];
        assert_eq!(prefix(&repeated[..255], &repeated[1..]), 255);
    }
}
