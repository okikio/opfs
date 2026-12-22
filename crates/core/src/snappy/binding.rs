//! Status and staging shared by the Snappy C ABI, Node-API and Wasm adapters.

use alloc::vec::Vec;

use super::{CHUNK_BYTES, ChunkData, Error};

/// Largest chunk body allowed by the framing format's 24-bit length field.
pub const MAX_INPUT: usize = (1 << 24) - 1;
/// The input or output width is outside the binding profile.
pub const LIMIT: i32 = -10;
/// Framing or its raw block grammar is invalid.
pub const FORMAT: i32 = -11;
/// The checksum does not match the complete decoded chunk.
pub const CHECKSUM: i32 = -12;
/// The destination size does not exactly match the declared width.
pub const RANGE: i32 = -2;

/// Decode one chunk body, including its leading masked CRC32C, into private staging.
///
/// The caller publishes the returned bytes only after this function succeeds.
/// Chunk type 0 means compressed and type 1 means stored. Frame cursors own identification and sequencing.
///
/// # Errors
///
/// Returns the common binding statuses for limits, width mismatches, invalid blocks and missing integrity.
pub fn read(kind: u32, source: &[u8], length: u32) -> Result<Vec<u8>, i32> {
    if source.len() > MAX_INPUT || length as usize > CHUNK_BYTES {
        return Err(LIMIT);
    }
    let chunk = ChunkData::open(kind, source).map_err(status)?;
    if chunk.size != length as usize {
        return Err(RANGE);
    }
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(chunk.size).map_err(|_| LIMIT)?;
    bytes.resize(chunk.size, 0);
    chunk.verify(&mut bytes).map_err(status)?;
    Ok(bytes)
}

/// Keep checksum and resource statuses distinct at every foreign boundary.
fn status(error: Error) -> i32 {
    match error {
        Error::Checksum => CHECKSUM,
        Error::Limit => LIMIT,
        Error::Capacity => RANGE,
        _ => FORMAT,
    }
}
