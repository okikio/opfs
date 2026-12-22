//! Trailer indexing and bounded member reads and writes for Lzip version 1.

use alloc::vec::Vec;
use core::ops::Range;

use crate::crc32;
use crate::lzma::{AloneError, decode_exact};

const HEADER_BYTES: usize = 6;
const TRAILER_BYTES: usize = 20;
const MIN_MEMBER_BYTES: usize = 36;
// Lzip fixes lc=3, lp=0, pb=2. LZMA packs those values into the property byte.
const PROPERTIES: u8 = 93;

pub mod binding;
mod write;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use write::{BatchWriteError, write_parallel};
pub use write::{MAX_MEMBER_INPUT, WriteError, Writer};

/// Why a Lzip index or selected member could not be read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    /// The size or signature does not describe a complete member.
    Framing,
    /// The header does not use version 1.
    Version,
    /// The header dictionary code is invalid.
    Dictionary,
    /// The index exceeded its member limit or could not allocate another record.
    IndexLimit,
    /// The trailer's decoded size differs from the destination length.
    OutputSize,
    /// The LZMA payload or its work limits prevented decoding.
    Decode(AloneError),
    /// The trailer CRC does not match the decoded bytes.
    Checksum,
}

/// Structural metadata from a member header and trailer. The payload is still unverified.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Member {
    /// Byte range of the complete compressed member, relative to the indexed input.
    pub range: Range<usize>,
    /// Unverified decoded size from the trailer.
    pub decoded_bytes: u64,
}

/// Index a complete sequence by following trailer extents backward.
///
/// The returned members are in on-disk order. Only fixed headers and trailers are read.
/// An empty member is accepted in a sequence, matching the TypeScript reader and XZ Utils.
///
/// # Errors
/// Rejects empty input, incomplete or invalid framing, and more than `max_members`
/// records. It also reports an index allocation failure.
pub fn index(input: &[u8], max_members: usize) -> Result<Vec<Member>, Error> {
    if input.is_empty() {
        return Err(Error::Framing);
    }
    let mut members = Vec::new();
    let mut end = input.len();
    while end != 0 {
        if members.len() == max_members {
            return Err(Error::IndexLimit);
        }
        let (trailer, start) = locate(&input[..end])?;
        dictionary(&input[start..start + HEADER_BYTES])?;
        members.try_reserve(1).map_err(|_| Error::IndexLimit)?;
        members.push(Member {
            range: start..end,
            decoded_bytes: trailer.decoded_bytes,
        });
        end = start;
    }
    members.reverse();
    Ok(members)
}

/// Decode one complete member into an exact-size caller buffer and verify its CRC.
///
/// A selected member returned by [`index`] can be passed as a subslice. The decoder
/// admits at most 8 MiB of dictionary space, 64 Mi range decisions, and 128 Mi
/// steps. The caller owns the buffer and must treat it as scratch until success.
///
/// # Errors
/// Reports invalid framing, mismatched sizes, exhausted limits, or a CRC mismatch.
pub fn decode_member(input: &[u8], output: &mut [u8]) -> Result<(), Error> {
    let payload = payload(input)?;
    if payload.trailer.decoded_bytes != output.len() as u64 {
        return Err(Error::OutputSize);
    }
    payload.decode(output)
}

struct Payload<'a> {
    packed: &'a [u8],
    dictionary: usize,
    trailer: Trailer,
}

impl Payload<'_> {
    /// The caller admits the exact decoded length before giving the decoder a buffer.
    fn decode(self, output: &mut [u8]) -> Result<(), Error> {
        decode_exact(self.packed, output, PROPERTIES, self.dictionary, None).map_err(Error::Decode)?;
        if crc32(output, u32::MAX) ^ u32::MAX != self.trailer.crc {
            return Err(Error::Checksum);
        }
        Ok(())
    }
}

fn payload(input: &[u8]) -> Result<Payload<'_>, Error> {
    let (trailer, start) = locate(input)?;
    if start != 0 {
        return Err(Error::Framing);
    }
    Ok(Payload {
        packed: &input[HEADER_BYTES..input.len() - TRAILER_BYTES],
        dictionary: dictionary(&input[..HEADER_BYTES])?,
        trailer,
    })
}

struct Trailer {
    crc: u32,
    decoded_bytes: u64,
}

/// Read the last trailer of a prefix and locate its header before any narrowing.
fn locate(input: &[u8]) -> Result<(Trailer, usize), Error> {
    let (_, trailer) = input.split_last_chunk::<TRAILER_BYTES>().ok_or(Error::Framing)?;
    let extent = u64::from_le_bytes(trailer[12..].try_into().unwrap());
    if !(MIN_MEMBER_BYTES as u64..=input.len() as u64).contains(&extent) {
        return Err(Error::Framing);
    }
    let decoded_bytes = u64::from_le_bytes(trailer[4..12].try_into().unwrap());
    let crc = u32::from_le_bytes(trailer[..4].try_into().unwrap());
    Ok((Trailer { crc, decoded_bytes }, input.len() - extent as usize))
}

/// The dictionary code subtracts a fractional sixteenth from its power-of-two base.
fn dictionary(header: &[u8]) -> Result<usize, Error> {
    if &header[..4] != b"LZIP" {
        return Err(Error::Framing);
    }
    if header[4] != 1 {
        return Err(Error::Version);
    }
    let code = header[5];
    let exponent = code & 31;
    if !(12..=29).contains(&exponent) {
        return Err(Error::Dictionary);
    }
    let base = 1usize << exponent;
    let bytes = base - (base / 16) * usize::from(code >> 5);
    if bytes < 4096 {
        return Err(Error::Dictionary);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILE: &[u8; 141] = include_bytes!("../tests/fixtures/lzip/concatenated.lz");
    const EMPTY: &[u8; 36] = include_bytes!("../tests/fixtures/lzip/empty.lz");
    const FIRST: &[u8; 25] = b"Lzip independent fixture\n";
    const SECOND: &[u8; 47] = b"Second member with a distinct dictionary code.\n";

    #[test]
    fn lzip_indexes_distinct_members_and_decodes_a_selected_range() {
        let mut file = *FILE;
        // A corrupt earlier payload does not prevent a structural index or a later decode.
        file[7] ^= 1;
        let members = index(&file, 2).unwrap();
        assert_eq!(
            members[0],
            Member {
                range: 0..60,
                decoded_bytes: 25
            }
        );
        assert_eq!(
            members[1],
            Member {
                range: 60..141,
                decoded_bytes: 47
            }
        );
        let mut output = [0; 47];
        assert_eq!(decode_member(&file[members[1].range.clone()], &mut output), Ok(()));
        assert_eq!(&output, SECOND);
        let mut first = [0; 25];
        assert_eq!(decode_member(&FILE[..60], &mut first), Ok(()));
        assert_eq!(&first, FIRST);
    }

    #[test]
    fn lzip_rejects_corrupt_trailers_and_exhausted_limits() {
        assert_eq!(index(&[], 1), Err(Error::Framing));
        assert_eq!(index(FILE, 1), Err(Error::IndexLimit));
        assert_eq!(index(&FILE[..FILE.len() - 1], 2), Err(Error::Framing));
        assert_eq!(decode_member(FILE, &mut [0; 47]), Err(Error::Framing));
        let mut guard = [0xa5; 24];
        assert_eq!(decode_member(&FILE[..60], &mut guard), Err(Error::OutputSize));
        assert_eq!(guard, [0xa5; 24]);

        let mut file = *FILE;
        let mut output = [0; 47];
        file[121] ^= 1;
        assert_eq!(decode_member(&file[60..], &mut output), Err(Error::Checksum));
        file[65] = 30;
        assert_eq!(index(&file, 2), Err(Error::Dictionary));
        file[65] = 24; // A 16 MiB dictionary is valid framing but exceeds this decoder's ceiling.
        assert!(index(&file, 2).is_ok());
        assert_eq!(
            decode_member(&file[60..], &mut output),
            Err(Error::Decode(AloneError::Limit))
        );
        file[133..].fill(0xff);
        assert_eq!(index(&file, 2), Err(Error::Framing));
    }

    #[test]
    fn lzip_accepts_empty_members_and_requires_the_end_marker() {
        assert_eq!(decode_member(EMPTY, &mut []), Ok(()));
        let mut file = EMPTY.to_vec();
        file.extend_from_slice(FILE);
        assert_eq!(
            index(&file, 3).unwrap()[0],
            Member {
                range: 0..36,
                decoded_bytes: 0
            }
        );

        // liblzma 5.8.4 LZMA1EXT emits this payload with the end marker disabled.
        // It is valid size-terminated LZMA1 but cannot be a Lzip member.
        let payload = [
            0x00, 0x30, 0x9d, 0x4a, 0xd5, 0x93, 0xd5, 0xe0, 0xf6, 0x77, 0x25, 0xd7, 0x3b, 0x9a, 0xb0, 0x38, 0x45, 0xde,
            0xb3, 0xb5, 0x7a, 0x9a, 0xe4, 0xee, 0x8a, 0x00,
        ];
        let expected = b"authored XAR oracle\n";
        let mut member = b"LZIP\x01\x0c".to_vec();
        member.extend_from_slice(&payload);
        member.extend_from_slice(&(crc32(expected, u32::MAX) ^ u32::MAX).to_le_bytes());
        member.extend_from_slice(&(expected.len() as u64).to_le_bytes());
        member.extend_from_slice(&((payload.len() + HEADER_BYTES + TRAILER_BYTES) as u64).to_le_bytes());
        let mut output = [0; 20];
        assert!(matches!(decode_member(&member, &mut output), Err(Error::Decode(_))));
        let mut alone = [0x5d, 0, 0x10, 0, 0, 20, 0, 0, 0, 0, 0, 0, 0].to_vec();
        alone.extend_from_slice(&payload);
        assert_eq!(crate::lzma::decode_alone(&alone, &mut output), Ok(()));
        assert_eq!(&output, expected);
    }
}
