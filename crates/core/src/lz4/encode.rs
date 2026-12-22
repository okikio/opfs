//! Deterministic greedy LZ4 blocks, equivalent to the TypeScript writer's match selection.

use crate::match_prefix::prefix;

/// Number of u32 positions needed by the independent-block match table.
pub const MATCH_SLOTS: usize = 1 << 14;

/// Maximum bytes in a modern LZ4 data block.
pub const MAX_BLOCK_BYTES: usize = 4 * 1024 * 1024;

/// Encode one independent block into caller-owned space.
///
/// A returned length is strictly smaller than the plaintext. None means the input is outside the
/// supported size or the candidate does not fit and the caller can store the plaintext. The
/// destination is scratch on refusal. Match positions never survive a block.
pub fn encode_block(input: &[u8], output: &mut [u8], positions: &mut [u32; MATCH_SLOTS]) -> Option<usize> {
    if !(13..=MAX_BLOCK_BYTES).contains(&input.len()) {
        return None;
    }
    positions.fill(u32::MAX);
    let last_start = input.len() - 12;
    let last_end = input.len() - 5;
    let ceiling = output.len().min(input.len() - 1);
    let (mut cursor, mut anchor, mut written) = (0, 0, 0);
    while cursor <= last_start {
        let word = read_word(input, cursor);
        let slot = (word.wrapping_mul(0x9e37_79b1) >> 18) as usize;
        let previous = core::mem::replace(&mut positions[slot], cursor as u32) as usize;
        if previous >= cursor || cursor - previous > 65535 || word != read_word(input, previous) {
            cursor += 1;
            continue;
        }
        let offset = cursor - previous;
        // Both views are immutable even when they overlap. Keep five literal bytes beyond the match.
        let remaining = last_end - cursor - 4;
        let matched = 4 + prefix(
            &input[cursor + 4..last_end],
            &input[previous + 4..previous + 4 + remaining],
        );
        let literals = cursor - anchor;
        let extension = matched - 4;
        let needed = 3 + extension_bytes(literals) + literals + extension_bytes(extension);
        if needed > ceiling - written {
            return None;
        }
        output[written] = ((literals.min(15) << 4) | extension.min(15)) as u8;
        written += 1;
        write_extension(output, &mut written, literals);
        output[written..written + literals].copy_from_slice(&input[anchor..cursor]);
        written += literals;
        output[written..written + 2].copy_from_slice(&(offset as u16).to_le_bytes());
        written += 2;
        write_extension(output, &mut written, extension);
        cursor += matched;
        anchor = cursor;
    }

    let tail = input.len() - anchor;
    if 1 + extension_bytes(tail) + tail > ceiling - written {
        return None;
    }
    output[written] = (tail.min(15) << 4) as u8;
    written += 1;
    write_extension(output, &mut written, tail);
    output[written..written + tail].copy_from_slice(&input[anchor..]);
    Some(written + tail)
}

fn read_word(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes before match limit"))
}

/// A saturated nibble needs a terminating byte even when its extension is zero.
const fn extension_bytes(length: usize) -> usize {
    if length < 15 { 0 } else { (length - 15) / 255 + 1 }
}

fn write_extension(output: &mut [u8], at: &mut usize, length: usize) {
    if length < 15 {
        return;
    }
    let mut length = length - 15;
    while length >= 255 {
        output[*at] = 255;
        *at += 1;
        length -= 255;
    }
    output[*at] = length as u8;
    *at += 1;
}
