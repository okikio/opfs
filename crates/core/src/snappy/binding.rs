//! Status and staging shared by the Snappy C ABI, Node-API and Wasm adapters.

use alloc::vec::Vec;

use super::{CHUNK_BYTES, ChunkData, Encoder, Error, write_chunk};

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

/// Largest output packet for a single framed chunk, including its header and CRC.
pub const MAX_PACKET: usize = CHUNK_BYTES + 8;

/// Encode one nonempty chunk into private staging. Strategy zero uses match
/// search and strategy one stores plaintext. The frame owner writes the identifier.
///
/// # Errors
/// Refuses unknown strategies, oversized input or capacity, and insufficient output storage.
pub fn write(strategy: u32, source: &[u8], capacity: u32) -> Result<Vec<u8>, i32> {
    if source.len() > CHUNK_BYTES || capacity as usize > MAX_PACKET {
        return Err(LIMIT);
    }
    if source.is_empty() || strategy > 1 {
        return Err(FORMAT);
    }
    if capacity < 9 {
        return Err(RANGE);
    }
    let capacity = (capacity as usize).min(source.len() + 8);
    let mut packet = Vec::new();
    packet.try_reserve_exact(capacity).map_err(|_| LIMIT)?;
    packet.resize(capacity, 0);
    let written = if strategy == 0 && source.len() >= 8 {
        let mut scratch = Vec::new();
        scratch.try_reserve_exact(source.len()).map_err(|_| LIMIT)?;
        scratch.resize(source.len(), 0);
        write_chunk(source, &mut packet, Some(&mut Encoder::new(&mut scratch)))
    } else {
        write_chunk(source, &mut packet, None)
    }
    .map_err(status)?
    .len();
    packet.truncate(written);
    Ok(packet)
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

/// Maximum input and output extent of one buffered Snappy frame through a foreign adapter.
pub const MAX_FRAME: usize = 64 << 20;
/// Maximum number of wire chunks admitted by a buffered foreign call.
pub const MAX_CHUNKS: u32 = 65_536;
/// A scoped native lane could not be started.
pub const SPAWN: i32 = -13;
/// A scoped lane panicked. No staged bytes are published.
pub const PANIC: i32 = -3;

/// Verify a complete frame into an exact private allocation using scoped native lanes.
///
/// # Errors
///
/// Reports the earliest failure among dispatched lanes and never publishes provisional bytes.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn read_parallel(source: &[u8], capacity: u32, chunks: u32, workers: u32) -> Result<Vec<u8>, i32> {
    use super::{Limits, ParallelError, parallel::FramePlan};
    if source.len() > MAX_FRAME || capacity as usize > MAX_FRAME || chunks > MAX_CHUNKS {
        return Err(LIMIT);
    }
    let limits = Limits {
        input_bytes: MAX_FRAME,
        output_bytes: capacity as usize,
        chunks: chunks as usize,
    };
    let status_parallel = |error| match error {
        ParallelError::Workers => RANGE,
        ParallelError::Frame(error) | ParallelError::Chunk { error, .. } => status(error),
        ParallelError::Spawn(_) => SPAWN,
        ParallelError::Panic(_) => PANIC,
    };
    let plan = FramePlan::new(source, limits, workers as usize).map_err(status_parallel)?;
    let mut output = Vec::new();
    output.try_reserve_exact(plan.size).map_err(|_| LIMIT)?;
    output.resize(plan.size, 0);
    plan.decode(&mut output).map_err(status_parallel)?;
    Ok(output)
}

/// Encode a complete frame privately so a foreign caller publishes only success.
/// # Errors
/// Enforces the binding limits, strategy, capacity, Worker count and lane status.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub fn write_parallel(strategy: u32, source: &[u8], capacity: u32, chunks: u32, workers: u32) -> Result<Vec<u8>, i32> {
    use super::{ParallelWriteError, WriteLimits, WriteStrategy, write_parallel::encode_owned};
    if source.len() > MAX_FRAME || capacity as usize > MAX_FRAME || chunks > MAX_CHUNKS {
        return Err(LIMIT);
    }
    let strategy = match strategy {
        0 => WriteStrategy::Fast,
        1 => WriteStrategy::Stored,
        _ => return Err(FORMAT),
    };
    let limits = WriteLimits {
        plain_bytes: MAX_FRAME,
        wire_bytes: MAX_FRAME,
        chunks: chunks as usize,
    };
    encode_owned(source, capacity as usize, limits, strategy, workers as usize).map_err(|error| match error {
        ParallelWriteError::Workers => RANGE,
        ParallelWriteError::Frame(error) => status(error),
        ParallelWriteError::Spawn(_) => SPAWN,
        ParallelWriteError::Panic(_) => PANIC,
    })
}
