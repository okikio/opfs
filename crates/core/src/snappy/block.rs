//! Snappy's raw preamble and literal/copy tags, independent of its framing.

use super::Error;

/// Read the decoded size from a raw Snappy block preamble.
///
/// # Errors
///
/// Refuses a truncated or overflowing 32-bit declaration. The preamble alone does not validate any tags.
pub fn block_size(input: &[u8]) -> Result<usize, Error> {
    split_block(input).map(|(size, _)| size)
}

/// Decode a complete raw Snappy block into caller-owned storage.
///
/// # Errors
///
/// Refuses an invalid block or a destination smaller than the declared size. An error can leave provisional bytes
/// in the destination. Success returns the written length and leaves any remaining destination bytes untouched.
pub fn decode_block(input: &[u8], output: &mut [u8]) -> Result<usize, Error> {
    let (size, tags) = split_block(input)?;
    let output = output.get_mut(..size).ok_or(Error::Capacity)?;
    decode_payload(tags, output)?;
    Ok(size)
}

/// Decode after the frame caller has admitted the exact destination and checked its decoded work.
pub(super) fn decode_payload(mut input: &[u8], output: &mut [u8]) -> Result<(), Error> {
    let mut written = 0;
    while let Some((&tag, rest)) = input.split_first() {
        input = rest;
        let upper = usize::from(tag >> 2);
        let kind = tag & 3;
        if kind == 0 {
            let length_minus_one = if upper < 60 {
                upper
            } else {
                number(&mut input, upper - 59)?
            };
            let length = length_minus_one.checked_add(1).ok_or(Error::Size)?;
            if length > output.len() - written {
                return Err(Error::Size);
            }
            let (literal, rest) = input.split_at_checked(length).ok_or(Error::Truncated)?;
            output[written..written + length].copy_from_slice(literal);
            written += length;
            input = rest;
            continue;
        }
        let (distance, length) = match kind {
            1 => ((usize::from(tag & 224) << 3) | number(&mut input, 1)?, (upper & 7) + 4),
            2 => (number(&mut input, 2)?, upper + 1),
            _ => (number(&mut input, 4)?, upper + 1),
        };
        if distance == 0 || distance > written {
            return Err(Error::Distance);
        }
        if length > output.len() - written {
            return Err(Error::Size);
        }
        let (history, tail) = output.split_at_mut(written);
        if !super::repeat::fill(history, &mut tail[..length], distance) {
            // Seed at most one repeat from history. Each following copy can double the initialized window.
            let mut copied = distance.min(length);
            tail[..copied].copy_from_slice(&history[written - distance..written - distance + copied]);
            while copied < length {
                let next = copied.min(length - copied);
                tail.copy_within(..next, copied);
                copied += next;
            }
        }
        written += length;
    }
    if written == output.len() {
        Ok(())
    } else {
        Err(Error::Size)
    }
}

/// Parse an unsigned little-endian varint without allowing the fifth byte to overflow u32.
pub(super) fn split_block(mut input: &[u8]) -> Result<(usize, &[u8]), Error> {
    let mut size = 0u32;
    for shift in (0..=28).step_by(7) {
        let (&byte, rest) = input.split_first().ok_or(Error::Truncated)?;
        input = rest;
        if shift == 28 && byte > 15 {
            return Err(Error::Size);
        }
        size |= u32::from(byte & 127) << shift;
        if byte < 128 {
            return Ok((usize::try_from(size).map_err(|_| Error::Size)?, input));
        }
    }
    Err(Error::Size)
}

/// Copy the encoded field into a four-byte little-endian word so the caller can check additions in its native width.
fn number(input: &mut &[u8], width: usize) -> Result<usize, Error> {
    let (bytes, rest) = input.split_at_checked(width).ok_or(Error::Truncated)?;
    *input = rest;
    let mut word = [0; 4];
    word[..width].copy_from_slice(bytes);
    usize::try_from(u32::from_le_bytes(word)).map_err(|_| Error::Size)
}
