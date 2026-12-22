//! One bounded, versioned packet for foreign index consumers.

use alloc::{vec, vec::Vec};

use super::{LIMIT, MAX_INPUT, status};
use crate::xar::{Checksum, Data, Digest, Encoding, Entry, Index, IndexLimits};

/// Maximum packet width for a buffered index result.
pub const MAX_INDEX: usize = 8 << 20;

/// Verify and encode the buffered archive index. Offsets are heap-relative in
/// entry data. The packet header carries the absolute heap position.
///
/// # Errors
///
/// Returns the same format, integrity, and resource statuses as a member read.
/// An error returns no partial packet.
pub fn index(source: &[u8]) -> Result<Vec<u8>, i32> {
    if source.len() > MAX_INPUT {
        return Err(LIMIT);
    }
    let mut history = vec![0; 32 * 1024];
    let index = Index::open(source, &mut history, IndexLimits::default()).map_err(status)?;
    encode(index.checksum(), index.heap_offset(), index.entries(), |entry| {
        index.data(entry)
    })
}

/// Keep XARI serialization identical for buffered and positional indexes.
pub(super) fn encode<'a>(
    checksum: Checksum,
    heap_offset: usize,
    entries: &[Entry],
    payload: impl Fn(usize) -> Option<&'a Data>,
) -> Result<Vec<u8>, i32> {
    let mut packet = Packet(b"XARI".to_vec());
    packet.u32(1)?;
    packet.u32(match checksum {
        Checksum::None => 0,
        Checksum::Sha1 => 1,
        Checksum::Sha256 => 3,
        Checksum::Sha512 => 4,
    })?;
    packet.u32(heap_offset)?;
    packet.u32(entries.len())?;
    for (ordinal, entry) in entries.iter().enumerate() {
        packet.field(entry.id.as_bytes())?;
        packet.field(entry.path.as_bytes())?;
        packet.field(entry.kind.as_bytes())?;
        let data = payload(ordinal);
        packet.u32(usize::from(data.is_some()))?;
        if let Some(data) = data {
            packet.data(data)?;
        }
        packet.u32(entry.attributes.len())?;
        for attribute in &entry.attributes {
            packet.field(attribute.name.as_bytes())?;
            packet.data(&attribute.data)?;
        }
    }
    Ok(packet.0)
}

/// Version-one packet writer. Every append checks the total size before growing.
struct Packet(Vec<u8>);

impl Packet {
    fn append(&mut self, bytes: &[u8]) -> Result<(), i32> {
        if bytes.len() > MAX_INDEX - self.0.len() {
            return Err(LIMIT);
        }
        self.0.extend_from_slice(bytes);
        Ok(())
    }

    fn u32(&mut self, value: usize) -> Result<(), i32> {
        self.append(&u32::try_from(value).map_err(|_| LIMIT)?.to_le_bytes())
    }

    fn field(&mut self, bytes: &[u8]) -> Result<(), i32> {
        self.u32(bytes.len())?;
        self.append(bytes)
    }

    /// Layout of entry data and extended-attribute data is identical.
    fn data(&mut self, data: &Data) -> Result<(), i32> {
        self.append(&data.range.start.to_le_bytes())?;
        self.append(&(data.range.end - data.range.start).to_le_bytes())?;
        self.append(&data.size.to_le_bytes())?;
        let encoding = match &data.encoding {
            Encoding::Stored => "application/octet-stream",
            Encoding::Zlib => "application/x-gzip",
            Encoding::Bzip => "application/x-bzip2",
            Encoding::Lzma => "application/x-lzma",
            Encoding::Xz => "application/x-xz",
            Encoding::Other(label) => label,
        };
        self.field(encoding.as_bytes())?;
        self.digest(data.archived.as_ref())?;
        self.digest(data.extracted.as_ref())
    }

    /// A zero-width algorithm field marks absence. Expected digests are raw bytes.
    fn digest(&mut self, digest: Option<&Digest>) -> Result<(), i32> {
        if let Some(digest) = digest {
            self.field(digest.algorithm.as_bytes())?;
            self.field(&digest.bytes)
        } else {
            self.u32(0)
        }
    }
}
