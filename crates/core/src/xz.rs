//! Bounded reads from an immutable, in-memory XZ single stream.
//!
//! The index owns compact block extents. It borrows the original input and only
//! decodes blocks that intersect the requested range. Each selected block is
//! decoded through its end so that the stored check covers the complete block.

use alloc::vec::Vec;

use crate::lzma::{self, Counters, Frame, Lzma, Status};
use crate::{Crc64, Sha256, crc32};

/// The largest encoded stream accepted by the buffered profile.
pub const MAX_INPUT: usize = 32 * 1024 * 1024;
/// The largest returned range accepted by the buffered profile.
pub const MAX_OUTPUT: usize = 16 * 1024 * 1024;
const MAX_DECODED: u64 = 64 * 1024 * 1024;
const MAX_BLOCKS: usize = 65_536;
const MAX_PADDING: usize = 1024 * 1024;
const MAX_DICTIONARY: usize = 8 * 1024 * 1024;

/// A failure shared by the Cargo and foreign consumers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum Error {
    /// The stream, block or LZMA2 framing is invalid.
    Invalid = -16,
    /// A valid format option is outside the supported profile.
    Unsupported = -17,
    /// A stored header, index or block check did not match.
    Checksum = -18,
    /// A bounded allocation, input, output or decoder limit was reached.
    Budget = -19,
    /// The selected range lies outside the indexed output.
    Range = -20,
}

fn crc(bytes: &[u8]) -> u32 {
    !crc32(bytes, u32::MAX)
}

fn verify(bytes: &[u8], check: &[u8]) -> Result<(), Error> {
    if crc(bytes).to_le_bytes() != check {
        return Err(Error::Checksum);
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct Fields<'a>(&'a [u8]);

impl<'a> Fields<'a> {
    fn take(&mut self, length: usize) -> Result<&'a [u8], Error> {
        let (result, tail) = self.0.split_at_checked(length).ok_or(Error::Invalid)?;
        self.0 = tail;
        Ok(result)
    }

    fn byte(&mut self) -> Result<u8, Error> {
        Ok(self.take(1)?[0])
    }

    fn be16(&mut self) -> Result<usize, Error> {
        let bytes = self.take(2)?;
        Ok(usize::from(u16::from_be_bytes([bytes[0], bytes[1]])))
    }

    fn vli(&mut self) -> Result<u64, Error> {
        let mut value = 0;
        for index in 0..9 {
            let byte = self.byte()?;
            value |= u64::from(byte & 127) << (7 * index);
            if byte < 128 {
                return if index > 0 && byte == 0 {
                    Err(Error::Invalid)
                } else {
                    Ok(value)
                };
            }
        }
        Err(Error::Invalid)
    }
}

/// The hot range-selection fields remain contiguous and independent of the input bytes.
struct Block {
    offset: u64,
    size: u64,
    packed: core::ops::Range<usize>,
    check_at: usize,
    dictionary: u8,
}

/// A validated single-stream index that borrows the encoded bytes.
pub struct Archive<'a> {
    source: &'a [u8],
    size: u64,
    check: u8,
    blocks: Vec<Block>,
}

impl<'a> Archive<'a> {
    /// Validates framing and block extents without decoding compressed payloads.
    pub fn open(source: &'a [u8]) -> Result<Self, Error> {
        Self::open_with_blocks(source, MAX_BLOCKS)
    }

    /// Admit a caller's block limit before allocating the index.
    pub(crate) fn open_with_blocks(source: &'a [u8], blocks: usize) -> Result<Self, Error> {
        if source.len() > MAX_INPUT {
            return Err(Error::Budget);
        }
        if source.len() < 32 || source.len() % 4 != 0 {
            return Err(Error::Invalid);
        }
        // Most padded streams can retire 64 bytes per iteration. The tail
        // still counts individual aligned words at the stream boundary.
        let bulk = source
            .rchunks_exact(64)
            .take(MAX_PADDING / 64 + 1)
            .take_while(|chunk| zeros(chunk))
            .count()
            * 64;
        let padding = bulk
            + source[..source.len() - bulk]
                .rchunks_exact(4)
                .take_while(|chunk| *chunk == [0; 4])
                .count()
                * 4;
        if padding > MAX_PADDING {
            return Err(Error::Budget);
        }
        let end = source.len() - padding;
        if end < 32 || source[..6] != *b"\xfd7zXZ\0" || source[end - 2..end] != *b"YZ" {
            return Err(Error::Invalid);
        }
        let footer = &source[end - 12..end];
        verify(&source[6..8], &source[8..12])?;
        verify(&footer[4..10], &footer[..4])?;
        if source[6..8] != footer[8..10] {
            return Err(Error::Invalid);
        }
        let check = source[7];
        let check_bytes = match (source[6], check) {
            (0, 0) => 0,
            (0, 1) => 4,
            (0, 4) => 8,
            (0, 10) => 32,
            _ => return Err(Error::Unsupported),
        };
        let index_len = (u64::from(u32::from_le_bytes(footer[4..8].try_into().unwrap())) + 1) * 4;
        if index_len > 8 * 1024 * 1024 {
            return Err(Error::Budget);
        }
        let index_at = (end - 12)
            .checked_sub(index_len as usize)
            .filter(|&at| at >= 12)
            .ok_or(Error::Invalid)?;
        let (index, check_bytes_index) = source[index_at..end - 12].split_at(index_len as usize - 4);
        verify(index, check_bytes_index)?;
        let mut index = Fields(index);
        if index.byte()? != 0 {
            return Err(Error::Invalid);
        }
        let count = index.vli()?;
        if count > blocks.min(MAX_BLOCKS) as u64 {
            return Err(Error::Budget);
        }
        if count > (index.0.len() / 2) as u64 {
            return Err(Error::Invalid);
        }
        let mut blocks = Vec::new();
        blocks.try_reserve_exact(count as usize).map_err(|_| Error::Budget)?;
        let mut physical = 12;
        let mut offset = 0u64;
        for _ in 0..count {
            let unpadded = usize::try_from(index.vli()?).map_err(|_| Error::Invalid)?;
            let size = index.vli()?;
            let padded = unpadded.checked_add(3).ok_or(Error::Invalid)? & !3;
            if physical >= index_at || padded > index_at - physical {
                return Err(Error::Invalid);
            }
            let header_len = (usize::from(source[physical]) + 1) * 4;
            if header_len < 8 || header_len + check_bytes >= unpadded {
                return Err(Error::Invalid);
            }
            let header = &source[physical..physical + header_len];
            verify(&header[..header_len - 4], &header[header_len - 4..])?;
            let mut fields = Fields(&header[1..header_len - 4]);
            let flags = fields.byte()?;
            if flags & 63 != 0 {
                return Err(Error::Unsupported);
            }
            let packed_len = unpadded - header_len - check_bytes;
            if (flags & 64 != 0 && fields.vli()? != packed_len as u64) || (flags & 128 != 0 && fields.vli()? != size) {
                return Err(Error::Invalid);
            }
            if fields.vli()? != 33 || fields.vli()? != 1 {
                return Err(Error::Unsupported);
            }
            let dictionary = fields.byte()?;
            let packed_start = physical + header_len;
            let packed_end = packed_start + packed_len;
            let check_at = physical + padded - check_bytes;
            if dictionary > 40 || !zeros(fields.0) || !zeros(&source[packed_end..check_at]) {
                return Err(Error::Invalid);
            }
            blocks.push(Block {
                offset,
                size,
                packed: packed_start..packed_end,
                check_at,
                dictionary,
            });
            offset = offset.checked_add(size).ok_or(Error::Invalid)?;
            physical += padded;
        }
        if index.0.len() > 3 || !zeros(index.0) || physical != index_at {
            return Err(Error::Invalid);
        }
        Ok(Self {
            source,
            check,
            size: offset,
            blocks,
        })
    }

    /// Reads independent blocks on at most four native threads.
    ///
    /// A lane owns a disjoint output range and keeps its own decoder state.
    /// The aggregate selected output is admitted before spawning. Discard the
    /// destination after an error. Each lane has the scalar CPU-work limit.
    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    pub fn read_parallel(&self, offset: u64, output: &mut [u8]) -> Result<(), Error> {
        let limit = offset
            .checked_add(output.len() as u64)
            .filter(|&end| end <= self.size)
            .ok_or(Error::Range)?;
        if output.len() > MAX_OUTPUT {
            return Err(Error::Budget);
        }
        if output.is_empty() {
            return Ok(());
        }
        let start = self.blocks.partition_point(|block| block.offset + block.size <= offset);
        let end = self.blocks.partition_point(|block| block.offset < limit);
        let selected = &self.blocks[start..end];
        if selected.len() <= 1 {
            return self.read(offset, output);
        }
        selected.iter().try_fold(MAX_DECODED, |left, block| {
            left.checked_sub(block.size).ok_or(Error::Budget)
        })?;
        let blocks_per_lane = selected.len().div_ceil(4);
        std::thread::scope(|scope| {
            let mut lanes = Vec::new();
            let mut tail = output;
            let mut from = offset;
            for until in selected
                .iter()
                .skip(blocks_per_lane)
                .step_by(blocks_per_lane)
                .map(|block| block.offset)
                .chain(core::iter::once(limit))
            {
                let (destination, remaining) = tail.split_at_mut((until - from) as usize);
                lanes.push(std::thread::Builder::new().spawn_scoped(scope, move || self.read(from, destination)));
                tail = remaining;
                from = until;
            }
            let mut result = Ok(());
            for lane in lanes {
                result = result.and(
                    lane.map_err(|_| Error::Budget)
                        .and_then(|lane| lane.join().map_err(|_| Error::Budget))
                        .and_then(core::convert::identity),
                );
            }
            result
        })
    }

    /// Total indexed output length in bytes.
    #[must_use]
    pub const fn size(&self) -> u64 {
        self.size
    }

    /// Reads a selected range, verifying each intersecting block before returning success.
    ///
    /// The caller must discard the output after an error. The output may contain
    /// data from an earlier, independently verified block.
    pub fn read(&self, offset: u64, output: &mut [u8]) -> Result<(), Error> {
        let limit = offset
            .checked_add(output.len() as u64)
            .filter(|&end| end <= self.size)
            .ok_or(Error::Range)?;
        if output.len() > MAX_OUTPUT {
            return Err(Error::Budget);
        }
        if output.is_empty() {
            return Ok(());
        }
        let mut decoded_left = MAX_DECODED;
        let mut counters = decode_counters();
        for block in &self.blocks[self.blocks.partition_point(|block| block.offset + block.size <= offset)..] {
            if block.offset >= limit {
                break;
            }
            let from = offset.max(block.offset);
            let until = limit.min(block.offset + block.size);
            if until <= from {
                continue;
            }
            decoded_left = decoded_left.checked_sub(block.size).ok_or(Error::Budget)?;
            self.decode(
                block,
                from - block.offset,
                &mut output[(from - offset) as usize..(until - offset) as usize],
                &mut counters,
            )?;
        }
        Ok(())
    }

    /// Verify every indexed block, including zero-output blocks. The caller
    /// provides an exact-size private workspace and discards it on failure.
    #[cfg(feature = "xar")]
    pub(crate) fn read_all(&self, output: &mut [u8]) -> Result<(), Error> {
        if self.size != output.len() as u64 {
            return Err(Error::Range);
        }
        if self.size > MAX_DECODED {
            return Err(Error::Budget);
        }
        let mut counters = decode_counters();
        for block in &self.blocks {
            let end = (block.offset + block.size) as usize;
            self.decode(block, 0, &mut output[block.offset as usize..end], &mut counters)?;
        }
        Ok(())
    }

    fn decode(&self, block: &Block, from: u64, output: &mut [u8], counters: &mut Counters) -> Result<(), Error> {
        let dictionary = if block.dictionary == 40 {
            u64::from(u32::MAX)
        } else {
            u64::from(2 | (block.dictionary & 1)) << (u32::from(block.dictionary / 2) + 11)
        };
        if dictionary > MAX_DICTIONARY as u64 {
            return Err(Error::Budget);
        }
        let mut kernel = Lzma::new(dictionary as usize).ok_or(Error::Budget)?;
        let mut packed = Fields(&self.source[block.packed.clone()]);
        let mut crc32_state = u32::MAX;
        let mut crc64 = Crc64::new();
        let mut sha256 = Sha256::new();
        let mut scratch = [0; 16 * 1024];
        let mut needs_dictionary = true;
        let mut needs_properties = true;
        let mut needs_state = true;
        let mut model_size = 0;
        let mut position = 0;
        let until = from + output.len() as u64;
        loop {
            let control = packed.byte()?;
            if control == 0 {
                break;
            }
            if (3..128).contains(&control) {
                return Err(Error::Invalid);
            }
            if control == 1 || control >= 224 {
                kernel.reset_dictionary();
                needs_dictionary = false;
                needs_properties = true;
            }
            if needs_dictionary {
                return Err(Error::Invalid);
            }
            let raw = control < 128;
            let size = if raw { 0 } else { usize::from(control & 31) << 16 } + packed.be16()? + 1;
            if size as u64 > block.size - position {
                return Err(Error::Invalid);
            }
            let chunk = if raw {
                needs_state = true;
                kernel.chunk(-1, size as u64, true);
                packed.take(size)?
            } else {
                let length = packed.be16()? + 1;
                if control >= 192 {
                    let properties = packed.byte()?;
                    let contexts = properties % 9 + (properties / 9) % 5;
                    if properties >= 225 || contexts > 4 {
                        return Err(Error::Invalid);
                    }
                    model_size = 1846 + (768 << contexts);
                    reset_charge(counters, model_size)?;
                    kernel.properties(properties);
                    needs_properties = false;
                } else if needs_properties || (control < 160 && needs_state) {
                    return Err(Error::Invalid);
                } else if control >= 160 {
                    reset_charge(counters, model_size)?;
                    kernel.reset();
                }
                needs_state = false;
                kernel.chunk(length as i64, size as u64, false);
                packed.take(length)?
            };
            let mut window = chunk;
            if !raw {
                status(kernel.initialize(window, counters))?;
                window = &window[counters.consumed as usize..];
            }
            loop {
                let frame = Frame {
                    lzma2: true,
                    size: Some(block.size),
                    exhausted: true,
                    start_steps: counters.steps,
                    ..Frame::default()
                };
                counters.decoded_left = block.size - position;
                counters.output_left = block.size - position;
                let result = kernel.run(window, &mut scratch, &frame, counters);
                status(result)?;
                window = &window[counters.consumed as usize..];
                let bytes = &scratch[..counters.written as usize];
                match self.check {
                    1 => crc32_state = crc32(bytes, crc32_state),
                    4 => crc64.update(bytes),
                    10 => sha256.update(bytes),
                    _ => (),
                }
                let end = position + bytes.len() as u64;
                let low = from.max(position);
                let high = until.min(end);
                if low < high {
                    output[(low - from) as usize..(high - from) as usize]
                        .copy_from_slice(&bytes[(low - position) as usize..(high - position) as usize]);
                }
                position = end;
                match result {
                    Status::NeedChunk if window.is_empty() => break,
                    Status::NeedChunk => return Err(Error::Invalid),
                    Status::NeedInput if raw && counters.need <= window.len() as u64 => (),
                    Status::Done if counters.consumed != 0 || counters.written != 0 => (),
                    _ => return Err(Error::Invalid),
                }
            }
        }
        if !packed.0.is_empty() || position != block.size {
            return Err(Error::Invalid);
        }
        let actual = &self.source[block.check_at..];
        let valid = match self.check {
            1 => actual.starts_with(&(!crc32_state).to_le_bytes()),
            4 => actual.starts_with(&crc64.value().to_le_bytes()),
            10 => actual.starts_with(&sha256.digest()),
            _ => true,
        };
        if !valid {
            return Err(Error::Checksum);
        }
        Ok(())
    }
}

/// One work allowance for all blocks decoded by each read.
fn decode_counters() -> Counters {
    Counters {
        max_steps: 128 * 1024 * 1024,
        max_decisions: 64 * 1024 * 1024,
        ..Counters::default()
    }
}

fn reset_charge(counters: &mut Counters, size: u64) -> Result<(), Error> {
    if size > counters.max_steps - counters.steps {
        return Err(Error::Budget);
    }
    counters.steps += size;
    Ok(())
}

fn status(result: Status) -> Result<(), Error> {
    match result {
        Status::Error(lzma::STEPS | lzma::DECISIONS | lzma::OUTPUT | lzma::DECODED) => Err(Error::Budget),
        Status::Error(_) => Err(Error::Invalid),
        _ => Ok(()),
    }
}

/// Reports whether this build enabled a vector padding check.
#[must_use]
pub const fn padding_simd() -> bool {
    cfg!(any(
        all(target_arch = "wasm32", target_feature = "simd128"),
        all(
            feature = "native-simd",
            target_arch = "aarch64",
            target_feature = "neon"
        ),
        all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2")
    ))
}

#[cfg(all(feature = "native-simd", target_arch = "aarch64", target_feature = "neon"))]
#[allow(unsafe_code)]
fn vector_zero(bytes: &[u8]) -> bool {
    use core::arch::aarch64::{vld1q_u8, vmaxvq_u8};
    let mut chunks = bytes.chunks_exact(16);
    // SAFETY: NEON is enabled for this target and each slice has sixteen readable bytes.
    if chunks
        .by_ref()
        .any(|chunk| unsafe { vmaxvq_u8(vld1q_u8(chunk.as_ptr())) != 0 })
    {
        return false;
    }
    chunks.remainder().iter().all(|&byte| byte == 0)
}

#[cfg(all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2"))]
#[allow(unsafe_code)]
fn vector_zero(bytes: &[u8]) -> bool {
    use core::arch::x86_64::{__m128i, _mm_cmpeq_epi8, _mm_loadu_si128, _mm_movemask_epi8, _mm_setzero_si128};
    let mut chunks = bytes.chunks_exact(16);
    // SAFETY: SSE2 is enabled for this target and the unaligned load has sixteen readable bytes.
    if chunks.by_ref().any(|chunk| unsafe {
        _mm_movemask_epi8(_mm_cmpeq_epi8(
            _mm_loadu_si128(chunk.as_ptr().cast::<__m128i>()),
            _mm_setzero_si128(),
        )) != 65535
    }) {
        return false;
    }
    chunks.remainder().iter().all(|&byte| byte == 0)
}

/// Checks padding without carrying a vector-width requirement into the baseline artifact.
fn zeros(bytes: &[u8]) -> bool {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::{v128, v128_any_true, v128_load};
        let mut chunks = bytes.chunks_exact(16);
        if chunks.by_ref().any(|chunk| {
            // SAFETY: each slice has sixteen readable bytes and v128_load permits unaligned pointers.
            #[allow(unsafe_code)]
            unsafe {
                v128_any_true(v128_load(chunk.as_ptr().cast::<v128>()))
            }
        }) {
            return false;
        }
        chunks.remainder().iter().all(|&value| value == 0)
    }
    #[cfg(any(
        all(feature = "native-simd", target_arch = "aarch64", target_feature = "neon"),
        all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2")
    ))]
    {
        vector_zero(bytes)
    }
    #[cfg(not(any(
        all(target_arch = "wasm32", target_feature = "simd128"),
        all(feature = "native-simd", target_arch = "aarch64", target_feature = "neon"),
        all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2")
    )))]
    bytes.iter().all(|&value| value == 0)
}

/// Allocates a private result and returns it only after each selected block passes its check.
pub fn read_range(source: &[u8], offset: u64, length: usize) -> Result<Vec<u8>, Error> {
    if length > MAX_OUTPUT {
        return Err(Error::Budget);
    }
    let archive = Archive::open(source)?;
    let mut output = Vec::new();
    output.try_reserve_exact(length).map_err(|_| Error::Budget)?;
    output.resize(length, 0);
    archive.read(offset, &mut output)?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &[u8] = include_bytes!("../tests/fixtures/xz.xz");

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    #[test]
    fn reads_disjoint_output_on_native_threads() {
        let archive = Archive::open(FIXTURE).unwrap();
        let mut output = [0; 4600];
        archive.read_parallel(4000, &mut output).unwrap();
        assert_eq!(output.as_slice(), read_range(FIXTURE, 4000, 4600).unwrap());

        let mut corrupt = FIXTURE.to_vec();
        corrupt[archive.blocks[0].check_at] ^= 1;
        let archive = Archive::open(&corrupt).unwrap();
        assert_eq!(archive.read_parallel(4000, &mut output), Err(Error::Checksum));
    }

    #[test]
    fn reads_across_independent_blocks() {
        let archive = Archive::open(FIXTURE).unwrap();
        assert_eq!(archive.size(), 12288);
        let bytes = read_range(FIXTURE, 4000, 4600).unwrap();
        for (at, &value) in (4000..8600).zip(&bytes) {
            assert_eq!(usize::from(value), (at * 71 + at / 256) % 256);
        }
    }

    #[test]
    fn bounds_ranges_and_checks_only_selected_blocks() {
        let first = &Archive::open(FIXTURE).unwrap().blocks[0];
        let mut corrupt = FIXTURE.to_vec();
        corrupt[first.check_at] ^= 1;
        assert_eq!(read_range(&corrupt, 0, 1), Err(Error::Checksum));
        assert!(read_range(&corrupt, 4096, 14).is_ok());
        assert_eq!(read_range(FIXTURE, 12288, 1), Err(Error::Range));
        assert_eq!(read_range(FIXTURE, 0, MAX_OUTPUT + 1), Err(Error::Budget));
        for end in 0..FIXTURE.len() - 64 {
            assert!(Archive::open(&FIXTURE[..end]).is_err());
        }
    }
}
