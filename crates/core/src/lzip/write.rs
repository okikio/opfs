//! Complete Lzip version 1 members in caller-owned output storage.

use alloc::vec::Vec;

use super::{HEADER_BYTES, MIN_MEMBER_BYTES, TRAILER_BYTES};
use crate::crc32;
use crate::lzma::{EncodeError, EncodeOutput, Encoder};

/// Largest plaintext extent admitted to one member by this writer.
pub const MAX_MEMBER_INPUT: usize = 8 << 20;

/// Why a Lzip member could not be written.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WriteError {
    /// The input exceeds the member limit.
    Input,
    /// The destination cannot hold the complete member.
    Output,
    /// The writer could not allocate encoder scratch or output staging.
    Allocation,
}

/// Reusable scratch for independent Lzip members with a 64 KiB dictionary.
///
/// Each call resets the probability models and match table. The writer retains
/// those tables across calls and does not retain any input or output.
///
/// ```
/// use opfs_core::lzip::{Writer, decode_member};
///
/// let mut scratch = [0; 128];
/// let bytes = Writer::default().write(b"lzip", &mut scratch).unwrap();
/// let mut plaintext = [0; 4];
/// decode_member(&scratch[..bytes], &mut plaintext).unwrap();
/// assert_eq!(&plaintext, b"lzip");
/// ```
#[derive(Default)]
pub struct Writer {
    encoder: Encoder,
}

impl Writer {
    /// Write a complete independently decodable member and return its exact size.
    ///
    /// An empty input produces a valid empty member. Bytes beyond the returned
    /// extent stay untouched.
    ///
    /// # Errors
    /// Reports input, capacity, or scratch allocation limits. The destination
    /// is scratch until this returns success.
    pub fn write(&mut self, input: &[u8], output: &mut [u8]) -> Result<usize, WriteError> {
        if input.len() > MAX_MEMBER_INPUT {
            return Err(WriteError::Input);
        }
        if output.len() < MIN_MEMBER_BYTES {
            return Err(WriteError::Output);
        }
        let end = output.len() - TRAILER_BYTES;
        let packed = self
            .encoder
            .write(input, &mut output[HEADER_BYTES..end])
            .map_err(write_error)?;
        Ok(frame(input, output, packed))
    }

    /// Keep the foreign destination private until its exact extent is known.
    pub(super) fn write_owned(&mut self, input: &[u8], capacity: usize) -> Result<Vec<u8>, WriteError> {
        let mut bytes = Vec::new();
        self.append(input, &mut bytes, capacity)?;
        Ok(bytes)
    }

    /// Append a member to a lane's private staging without copying earlier members.
    fn append(&mut self, input: &[u8], bytes: &mut Vec<u8>, capacity: usize) -> Result<(), WriteError> {
        if input.len() > MAX_MEMBER_INPUT {
            return Err(WriteError::Input);
        }
        if capacity < MIN_MEMBER_BYTES {
            return Err(WriteError::Output);
        }
        let start = bytes.len();
        let mut output = Staging { bytes, start, capacity };
        let packed = self.encoder.write(input, &mut output).map_err(write_error)?;
        frame(input, &mut output.bytes[start..], packed);
        Ok(())
    }
}

fn write_error(error: EncodeError) -> WriteError {
    match error {
        EncodeError::Output => WriteError::Output,
        EncodeError::Allocation => WriteError::Allocation,
    }
}

/// Complete the frame around an already encoded payload.
fn frame(input: &[u8], output: &mut [u8], packed: usize) -> usize {
    let trailer = HEADER_BYTES + packed;
    let extent = trailer + TRAILER_BYTES;
    output[..HEADER_BYTES].copy_from_slice(b"LZIP\x01\x10");
    output[trailer..trailer + 4].copy_from_slice(&(crc32(input, u32::MAX) ^ u32::MAX).to_le_bytes());
    output[trailer + 4..trailer + 12].copy_from_slice(&(input.len() as u64).to_le_bytes());
    output[trailer + 12..extent].copy_from_slice(&(extent as u64).to_le_bytes());
    extent
}

/// Grow with the encoded bytes while reserving room for the header and trailer.
struct Staging<'a> {
    bytes: &'a mut Vec<u8>,
    start: usize,
    // Remaining capacity for this member, excluding the already staged prefix.
    capacity: usize,
}

impl EncodeOutput for Staging<'_> {
    fn span(&mut self, at: usize, end: usize) -> Result<&mut [u8], EncodeError> {
        let extent = HEADER_BYTES + end + TRAILER_BYTES;
        if extent > self.capacity {
            return Err(EncodeError::Output);
        }
        let extent = self.start + extent;
        if extent > self.bytes.capacity() {
            let next = extent.max(self.bytes.capacity() * 2).min(self.start + self.capacity);
            self.bytes
                .try_reserve_exact(next - self.bytes.len())
                .map_err(|_| EncodeError::Allocation)?;
        }
        self.bytes.resize(extent, 0);
        Ok(&mut self.bytes[self.start + HEADER_BYTES + at..self.start + HEADER_BYTES + end])
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod parallel;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub(super) use parallel::encode_owned;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use parallel::{BatchWriteError, write_parallel};

#[cfg(test)]
mod tests {
    use alloc::{vec, vec::Vec};

    use super::*;
    use crate::lzip::{decode_member, index};

    const GOLDEN: &[u8] = include_bytes!("../../tests/fixtures/lzip/writer.lz");

    fn plaintext() -> [Vec<u8>; 3] {
        let pattern = b"opfs-lzip\0";
        let repeated = (0..8193)
            .map(|at| {
                if at < 8180 {
                    pattern[at % pattern.len()]
                } else {
                    (at * 17) as u8
                }
            })
            .collect();
        let mut seed = 3089u32;
        let mut distant = Vec::with_capacity(8192 + 4097);
        for _ in 0..8192 {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            distant.push((seed >> 24) as u8);
        }
        distant.extend_from_within(..4097);
        [vec![0, 128, 255], repeated, distant]
    }

    #[test]
    fn lzip_writer_matches_the_xz_verified_typescript_members() {
        let members = index(GOLDEN, 3).unwrap();
        assert_eq!(members.len(), 3);
        let mut writer = Writer::default();
        // Run multiple independent members through the same scratch, including a small member after a large one.
        let source = plaintext();
        for index in [0, 1, 2, 0] {
            let input = &source[index];
            let wire = &GOLDEN[members[index].range.clone()];
            let mut output = vec![0xa5; wire.len() + 4];
            let extent = writer.write(input, &mut output).unwrap();
            assert_eq!(extent, wire.len());
            assert_eq!(&output[..extent], wire);
            assert_eq!(&output[extent..], &[0xa5; 4]);
            assert_eq!(writer.write_owned(input, wire.len() - 1), Err(WriteError::Output));
            assert_eq!(writer.write_owned(input, wire.len()).unwrap(), wire);
            assert_eq!(writer.write_owned(input, wire.len() + 4).unwrap(), wire);
            let mut decoded = vec![0; input.len()];
            assert_eq!(decode_member(&output[..extent], &mut decoded), Ok(()));
            assert_eq!(&decoded, input);
        }
    }

    #[test]
    fn lzip_writer_retries_with_an_exact_destination_and_encodes_empty_input() {
        let mut writer = Writer::default();
        let member = &GOLDEN[..39];
        let mut output = [0xa5; 39];
        assert_eq!(writer.write(&[0, 128, 255], &mut output[..38]), Err(WriteError::Output));
        assert_eq!(output[38], 0xa5);
        assert_eq!(writer.write(&[0, 128, 255], &mut output), Ok(39));
        assert_eq!(output, member);
        assert_eq!(writer.write(&[], &mut output[..36]), Ok(36));
        assert_eq!(decode_member(&output[..36], &mut []), Ok(()));
        assert_eq!(
            writer.write(&vec![0; MAX_MEMBER_INPUT + 1], &mut output),
            Err(WriteError::Input)
        );
    }

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    #[test]
    fn lzip_writer_parallel_lanes_match_portable_members_and_return_ordered_errors() {
        let source = plaintext();
        let members = index(GOLDEN, 3).unwrap();
        let mut first = vec![0; members[0].range.len()];
        let mut second = vec![0; members[1].range.len()];
        let mut third = vec![0; members[2].range.len()];
        let mut blank = [0; 36];
        let lengths = write_parallel(&mut [
            (&source[2], &mut third),
            (&source[0], &mut first),
            (&source[1], &mut second),
            (&[], &mut blank),
        ])
        .unwrap();
        assert_eq!(lengths, [third.len(), first.len(), second.len(), blank.len()]);
        assert_eq!(first, &GOLDEN[members[0].range.clone()]);
        assert_eq!(second, &GOLDEN[members[1].range.clone()]);
        assert_eq!(third, &GOLDEN[members[2].range.clone()]);
        assert_eq!(decode_member(&blank, &mut []), Ok(()));
        assert_eq!(
            write_parallel(&mut [(&source[2], &mut third[..1]), (&source[0], &mut first[..1]),]),
            Err(BatchWriteError::Member {
                index: 0,
                error: WriteError::Output
            }),
        );
    }
}
