//! Exact raw, zlib and gzip framing around the resumable decoder.

use super::{Decoder, Error, Limits, Status};

/// One raw stream or one member around raw DEFLATE.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Format {
    /// RFC 1951 bytes with no wrapper.
    Raw,
    /// RFC 1950 header and Adler-32 trailer. Preset dictionaries are refused.
    Zlib,
    /// One RFC 1952 member with optional header fields and a CRC32/ISIZE trailer.
    Gzip,
}

/// Decode one exact stream and verify its frame, returning the number of bytes written.
///
/// Gzip requires a 32 KiB history window. Zlib uses the declared window, up to 32 KiB. The supplied
/// output can be larger than the decoded stream. No allocation is performed, and any surplus bytes
/// after the final raw block or frame cause refusal.
///
/// # Errors
///
/// Returns a framing, checksum or policy error. On error, any bytes already written have no
/// validity receipt. Treat the output as scratch until this function succeeds.
pub fn decode(
    format: Format,
    input: &[u8],
    output: &mut [u8],
    history: &mut [u8],
    limits: Limits,
) -> Result<usize, Error> {
    if input.len() > limits.input_bytes {
        return Err(Error::InputLimit);
    }
    let (start, end, window) = match format {
        Format::Raw => (0, input.len(), history.len()),
        Format::Zlib => {
            let [method, flags, ..] = input else {
                return Err(Error::Truncated);
            };
            let scale = method >> 4;
            if method & 15 != 8 || scale > 7 || u16::from_be_bytes([*method, *flags]) % 31 != 0 {
                return Err(Error::Header);
            }
            if flags & 32 != 0 {
                return Err(Error::Dictionary);
            }
            (2, input.len().checked_sub(4).ok_or(Error::Truncated)?, 1 << (scale + 8))
        }
        Format::Gzip => (
            gzip_header(input)?,
            input.len().checked_sub(8).ok_or(Error::Truncated)?,
            32768,
        ),
    };
    let packed = input.get(start..end).ok_or(Error::Truncated)?;
    let mut decoder = Decoder::new(history.get_mut(..window).ok_or(Error::Window)?, &[], limits)?;
    let step = decoder.step(packed, output)?;
    match step.status {
        Status::Input => return Err(Error::Truncated),
        Status::Output => return Err(Error::OutputLimit),
        Status::Done if step.read != packed.len() => return Err(Error::Trailing),
        Status::Done => {}
    }
    let decoded = &output[..step.written];
    match format {
        Format::Raw => {}
        Format::Zlib => {
            if input[end..] != adler32(decoded).to_be_bytes() {
                return Err(Error::Checksum);
            }
        }
        Format::Gzip => {
            let crc = !crate::crc32(decoded, u32::MAX);
            if input[end..end + 4] != crc.to_le_bytes() || input[end + 4..] != (decoded.len() as u32).to_le_bytes() {
                return Err(Error::Checksum);
            }
        }
    }
    Ok(step.written)
}

fn gzip_header(input: &[u8]) -> Result<usize, Error> {
    let fixed = input.get(..10).ok_or(Error::Truncated)?;
    if fixed[..3] != [31, 139, 8] || fixed[3] & 224 != 0 {
        return Err(Error::Header);
    }
    let flags = fixed[3];
    let mut at = 10;
    if flags & 4 != 0 {
        let [a, b, ..] = input.get(at..).ok_or(Error::Truncated)? else {
            return Err(Error::Truncated);
        };
        at += 2;
        let length = usize::from(u16::from_le_bytes([*a, *b]));
        if length > input.len() - at {
            return Err(Error::Truncated);
        }
        at += length;
    }
    for flag in [8, 16] {
        if flags & flag != 0 {
            let remaining = input.get(at..).ok_or(Error::Truncated)?;
            at += remaining.iter().position(|&byte| byte == 0).ok_or(Error::Truncated)? + 1;
        }
    }
    if flags & 2 != 0 {
        let [a, b, ..] = input.get(at..).ok_or(Error::Truncated)? else {
            return Err(Error::Truncated);
        };
        let header_crc = !crate::crc32(&input[..at], u32::MAX) as u16;
        if header_crc != u16::from_le_bytes([*a, *b]) {
            return Err(Error::Checksum);
        }
        at += 2;
    }
    Ok(at)
}

/// Each 5552-byte group keeps both unreduced sums within u32.
fn adler32(bytes: &[u8]) -> u32 {
    let (mut low, mut high) = (1u32, 0u32);
    for chunk in bytes.chunks(5552) {
        for &byte in chunk {
            low += u32::from(byte);
            high += low;
        }
        low %= 65521;
        high %= 65521;
    }
    high << 16 | low
}
