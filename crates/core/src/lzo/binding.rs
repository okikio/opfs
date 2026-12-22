//! Status and buffer contract shared by the raw LZO1X C and Wasm ABIs.

use alloc::vec::Vec;

use super::{ReadError, WriteError, decode_block, encode_block, scratch_words};

/// Cap for each borrowed input and writable output extent.
pub const MAX_BYTES: usize = 64 << 20;
/// Invalid caller extent.
pub const RANGE: i32 = -2;
/// The output budget or an allocation limit was exceeded.
pub const LIMIT: i32 = -10;
/// The block's instructions, history, or terminal marker are malformed.
pub const FORMAT: i32 = -11;
/// The block requires an unsupported bitstream version.
pub const VERSION: i32 = -14;

/// Decode with no extra allocation. The output is unchanged on failure.
///
/// # Errors
/// Rejects over-budget, malformed, and wrong-size requests with negative ABI statuses.
pub fn read(source: &[u8], destination: &mut [u8]) -> Result<(), i32> {
    if source.len() > MAX_BYTES || destination.len() > MAX_BYTES {
        return Err(LIMIT);
    }
    decode_block(source, destination).map_err(|error| match error {
        ReadError::Budget => LIMIT,
        ReadError::Size => RANGE,
        ReadError::Version => VERSION,
        ReadError::Truncated | ReadError::History | ReadError::Terminal => FORMAT,
    })
}

/// Encode with only a private match table. The output is unchanged on failure.
///
/// # Errors
/// Rejects over-budget or unsuccessful allocations with a negative ABI status.
pub fn write(source: &[u8], destination: &mut [u8]) -> Result<usize, i32> {
    if source.len() > MAX_BYTES || destination.len() > MAX_BYTES {
        return Err(LIMIT);
    }
    let words = scratch_words(source.len());
    let mut scratch = Vec::new();
    scratch.try_reserve_exact(words).map_err(|_| LIMIT)?;
    scratch.resize(words, 0);
    encode_block(source, destination, &mut scratch).map_err(|error| match error {
        WriteError::Input | WriteError::Output | WriteError::Scratch => LIMIT,
    })
}
