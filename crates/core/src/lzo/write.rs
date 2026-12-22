//! One deterministic version 0 LZO1X block using caller-owned scratch.

use crate::match_prefix::prefix;

const MAX_BLOCK_BYTES: usize = 64 << 20;
const MAX_DISTANCE: usize = 49151;

/// Why a version 0 block could not be written.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WriteError {
    /// The plaintext is larger than the block input limit.
    Input,
    /// The destination cannot contain the complete block.
    Output,
    /// The caller supplied too few match-table words.
    Scratch,
}

/// Match-table words required for a block of this plaintext size.
///
/// The table is empty below four bytes and has at most 16,384 words.
#[must_use]
pub const fn scratch_words(length: usize) -> usize {
    if length < 4 {
        0
    } else {
        let bits = usize::BITS - length.leading_zeros();
        1 << if bits > 14 { 14 } else { bits }
    }
}

/// Conservative output capacity for an admitted block of this plaintext size.
///
/// A literal run of at least four bytes spends at most one extra byte for
/// every four plaintext bytes. Matches cost at most their plaintext length.
/// Reserve room for the initial tiny literal prefix and the terminal marker.
#[must_use]
pub const fn maximum_encoded_len(length: usize) -> Option<usize> {
    if length > MAX_BLOCK_BYTES {
        None
    } else {
        Some(length + length / 4 + 8)
    }
}

/// Write one legacy LZO1X block, leaving the destination unchanged on failure.
///
/// The caller lends match-table scratch for this call. Its previous contents
/// are ignored. Capacity at least [maximum_encoded_len] avoids a preflight
/// pass. Returns the exact output length, leaving the suffix alone.
/// # Errors
/// Rejects source, output, or match scratch beyond the admitted extent.
pub fn encode_block(input: &[u8], output: &mut [u8], scratch: &mut [u32]) -> Result<usize, WriteError> {
    let upper = maximum_encoded_len(input.len()).ok_or(WriteError::Input)?;
    let table = scratch
        .get_mut(..scratch_words(input.len()))
        .ok_or(WriteError::Scratch)?;
    if output.len() < 3 || (output.len() < upper && encode(input, table, None) > output.len()) {
        return Err(WriteError::Output);
    }
    Ok(encode(input, table, Some(output)))
}

/// A counting pass and a writing pass advance the same byte position.
struct Output<'a> {
    bytes: Option<&'a mut [u8]>,
    length: usize,
}

impl Output<'_> {
    fn byte(&mut self, value: u8) {
        if let Some(bytes) = &mut self.bytes {
            bytes[self.length] = value;
        }
        self.length += 1;
    }

    fn literal(&mut self, input: &[u8]) {
        if let Some(bytes) = &mut self.bytes {
            bytes[self.length..self.length + input.len()].copy_from_slice(input);
        }
        self.length += input.len();
    }

    fn extend(&mut self, mut length: usize) {
        while length > 255 {
            self.byte(0);
            length -= 255;
        }
        self.byte(length as u8);
    }

    /// Encode the shortest applicable match form and return its literal-count byte.
    fn matched(&mut self, distance: usize, count: usize) -> usize {
        if distance <= 2048 && count <= 8 {
            let offset = distance - 1;
            let follow = self.length;
            self.byte((((count - 1) << 5) | ((offset & 7) << 2)) as u8);
            self.byte((offset >> 3) as u8);
            return follow;
        }
        let far = distance > 16384;
        let (offset, maximum) = if far { (distance - 16384, 9) } else { (distance - 1, 33) };
        let family = if far { 16 | ((offset >> 11) & 8) } else { 32 };
        self.byte((family | if count <= maximum { count - 2 } else { 0 }) as u8);
        if count > maximum {
            self.extend(count - maximum);
        }
        let follow = self.length;
        self.byte(((offset & 63) << 2) as u8);
        self.byte(((offset & 0x3fff) >> 6) as u8);
        follow
    }

    /// Up to three literals after a match occupy its reserved two-bit field.
    fn run(&mut self, input: &[u8], follow: Option<usize>) {
        let length = input.len();
        match (follow, length) {
            (_, 0) => return,
            (None, 1..=238) => self.byte((17 + length) as u8),
            (Some(at), 1..=3) => {
                if let Some(bytes) = &mut self.bytes {
                    bytes[at] |= length as u8;
                }
            }
            (_, 4..=18) => self.byte((length - 3) as u8),
            _ => {
                self.byte(0);
                self.extend(length - 18);
            }
        }
        self.literal(input);
    }
}

/// Read a hash word only after the match finder proves four bytes are present.
fn word(input: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(input[at..at + 4].try_into().expect("admitted hash word"))
}

/// The match finder tracks one recent position per hash, with zero as an empty slot.
fn encode(input: &[u8], table: &mut [u32], bytes: Option<&mut [u8]>) -> usize {
    const HASH_MULTIPLIER: u32 = 0x9e37_79b1;
    let mut output = Output { bytes, length: 0 };
    table.fill(0);
    let mut literal = 0;
    let mut follow = None;
    let mut at = 0;
    while at + 4 <= input.len() {
        let candidate = word(input, at);
        let shift = 32 - table.len().trailing_zeros();
        let index = (candidate.wrapping_mul(HASH_MULTIPLIER) >> shift) as usize;
        let previous = table[index].checked_sub(1).map(|position| position as usize);
        table[index] = (at + 1) as u32;
        if let Some(previous) = previous {
            let distance = at - previous;
            if distance <= MAX_DISTANCE && word(input, previous) == candidate {
                let length = 4 + prefix(&input[previous + 4..input.len() - distance], &input[at + 4..]);
                output.run(&input[literal..at], follow);
                follow = Some(output.matched(distance, length));
                at += length;
                literal = at;
                continue;
            }
        }
        at += 1;
    }
    output.run(&input[literal..], follow);
    output.literal(&[17, 0, 0]);
    output.length
}
