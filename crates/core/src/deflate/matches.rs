//! Fixed Huffman encoding with one bounded match candidate per three-byte hash.

use super::{DISTANCES, LENGTH_BITS, LENGTHS};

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

/// Try one fixed block. The index is cleared per block, so matches never reference earlier blocks.
pub(super) fn candidate(
    input: &[u8],
    output: &mut [u8; CANDIDATE_BYTES],
    positions: &mut [u16; FIXED_MATCH_SLOTS],
    carry: Carry,
    final_block: bool,
    total: usize,
) -> Option<(usize, Carry)> {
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

    let mut at = 0;
    while at + 2 < input.len() {
        let key = hash(input, at, shift);
        let previous = positions[key];
        positions[key] = (at + 1) as u16;
        if previous != 0 {
            let from = usize::from(previous) - 1;
            if input[from..from + 3] == input[at..at + 3] {
                let maximum = (input.len() - at).min(258);
                let mut count = 3;
                while count < maximum && input[from + count] == input[at + count] {
                    count += 1;
                }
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

    // Count a partial byte once, even when its bits span two logical blocks. This keeps the
    // complete stream within its all-stored bound without dropping valid carry bits.
    let partial = usize::from(bits.carry.width != 0);
    if bits.written + partial - usize::from(carry.width != 0) > input.len() + 5 {
        return None;
    }
    if final_block && partial != 0 {
        bits.bytes[bits.written] = bits.carry.bits as u8;
        bits.written += 1;
        bits.carry = Carry::default();
    }
    Some((bits.written, bits.carry))
}
