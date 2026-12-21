//! Buffered exact-size profile shared by the C ABI, Node-API and Wasm.

use alloc::vec::Vec;

use super::{Error, Format, Limits, decode};

/// Maximum admitted compressed bytes per binding call.
pub const MAX_INPUT: usize = 32 * 1024 * 1024;
/// Maximum admitted decoded bytes per binding call.
pub const MAX_OUTPUT: usize = 16 * 1024 * 1024;
/// The shared status for a bad byte range or a format selector outside this ABI.
pub const RANGE: i32 = -2;
/// Input, output, block or allocation admission failed.
pub const BUDGET: i32 = -10;
/// The bitstream, framing or exact output size was invalid.
pub const INVALID: i32 = -11;
/// A header or payload checksum disagreed with the data.
pub const CHECKSUM: i32 = -12;
/// A framed preset dictionary was requested.
pub const DICTIONARY: i32 = -13;

/// Decode raw (0), zlib (1) or gzip (2) into private memory and return only after exact verification.
///
/// # Errors
///
/// Returns the shared binding status for an invalid selector, size, frame or allocation.
pub fn read(input: &[u8], format: u32, length: u32) -> Result<Vec<u8>, i32> {
    let length = length as usize;
    if input.len() > MAX_INPUT || length > MAX_OUTPUT {
        return Err(BUDGET);
    }
    let format = match format {
        0 => Format::Raw,
        1 => Format::Zlib,
        2 => Format::Gzip,
        _ => return Err(RANGE),
    };
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(length).map_err(|_| BUDGET)?;
    bytes.resize(length, 0);
    let mut history = [0; 32768];
    let limits = Limits {
        input_bytes: MAX_INPUT,
        output_bytes: length.saturating_add(1),
        blocks: 1_048_576,
    };
    let written = decode(format, input, &mut bytes, &mut history, limits).map_err(|error| match error {
        Error::InputLimit | Error::BlockLimit => BUDGET,
        Error::Checksum => CHECKSUM,
        Error::Dictionary => DICTIONARY,
        _ => INVALID,
    })?;
    if written != length {
        return Err(INVALID);
    }
    Ok(bytes)
}
