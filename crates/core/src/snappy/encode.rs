//! Bounded raw encoding with one recent position per four-byte hash.

use super::{CHUNK_BYTES, Error};
use crate::match_prefix::prefix;

const POSITIONS: usize = 1 << 12;

/// Reusable bounded scratch for Snappy's fast strategy.
///
/// Supply a buffer as wide as the largest chunk to encode, up to
/// [`CHUNK_BYTES`]. This owner holds an 8 KiB position table and borrows the
/// payload storage. Committed packet bytes never borrow the scratch.
pub struct Encoder<'a> {
    positions: [u16; POSITIONS],
    bytes: &'a mut [u8],
}

impl<'a> Encoder<'a> {
    /// Borrow caller-owned scratch for use by successive independent chunks.
    pub const fn new(bytes: &'a mut [u8]) -> Self {
        Self {
            positions: [0; POSITIONS],
            bytes,
        }
    }

    /// Return a raw payload only when it is strictly smaller than the input.
    pub(super) fn smaller(&mut self, input: &[u8]) -> Result<Option<&[u8]>, Error> {
        debug_assert!(input.len() <= CHUNK_BYTES);
        if input.len() < 8 {
            return Ok(None);
        }
        let bytes = self.bytes.get_mut(..input.len()).ok_or(Error::Capacity)?;
        self.positions.fill(0);
        let size = compress(input, &mut bytes[..input.len() - 1], &mut self.positions);
        Ok(size.map(|size| &bytes[..size]))
    }
}

/// Encode into provisional storage. Running out of scratch means the raw block cannot save space.
fn compress(input: &[u8], output: &mut [u8], positions: &mut [u16; POSITIONS]) -> Option<usize> {
    let mut at = 0;
    let mut remaining = input.len();
    // The framed chunk limit ensures the preamble uses at most three bytes.
    while remaining >= 128 {
        output[at] = (remaining as u8 & 127) | 128;
        at += 1;
        remaining >>= 7;
    }
    output[at] = remaining as u8;
    at += 1;

    let mut cursor = 0;
    let mut anchor = 0;
    while cursor + 4 <= input.len() {
        let word = read_word(input, cursor);
        let slot = (word.wrapping_mul(0x9e37_79b1) >> 20) as usize;
        let previous = usize::from(positions[slot]);
        // Zero marks an unoccupied slot. Four bytes remain, so cursor plus one fits a u16.
        positions[slot] = (cursor + 1) as u16;
        let Some(previous) = previous.checked_sub(1) else {
            cursor += 1;
            continue;
        };
        if read_word(input, previous) != word {
            cursor += 1;
            continue;
        }

        let distance = cursor - previous;
        // The first word matched. Give the prefix kernel equally bounded immutable tails.
        let end = previous + (input.len() - cursor);
        let mut length = 4 + prefix(&input[cursor + 4..], &input[previous + 4..end]);
        at = literal(&input[anchor..cursor], output, at)?;
        cursor += length;
        anchor = cursor;
        while length > 0 {
            let count = length.min(64);
            let distance = distance as u16;
            let [low, high] = distance.to_le_bytes();
            if (4..=11).contains(&count) && distance < 2048 {
                output
                    .get_mut(at..at + 2)?
                    .copy_from_slice(&[1 | (((count - 4) as u8) << 2) | (high << 5), low]);
                at += 2;
            } else {
                output
                    .get_mut(at..at + 3)?
                    .copy_from_slice(&[2 | (((count - 1) as u8) << 2), low, high]);
                at += 3;
            }
            length -= count;
        }
    }
    literal(&input[anchor..], output, at)
}

fn read_word(input: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(input[at..at + 4].try_into().expect("four in-bounds bytes"))
}

/// Emit a literal only when its whole encoding fits in the provisional destination.
fn literal(input: &[u8], output: &mut [u8], at: usize) -> Option<usize> {
    if input.is_empty() {
        return Some(at);
    }
    let last = input.len() - 1;
    let width = match input.len() {
        1..=60 => 0,
        61..=256 => 1,
        _ => 2,
    };
    let end = at + 1 + width + input.len();
    let dest = output.get_mut(at..end)?;
    dest[0] = (if width == 0 { last } else { 59 + width }) as u8 * 4;
    dest[1..1 + width].copy_from_slice(&(last as u16).to_le_bytes()[..width]);
    dest[1 + width..].copy_from_slice(input);
    Some(end)
}
