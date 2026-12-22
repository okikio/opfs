//! LZ4 block codecs and bounded modern and legacy frames.
//!
//! FrameDecoder owns the native frame phases, cumulative admission and staging. The TypeScript
//! implementation can also call the block and XXH32 kernels independently.
//!
//! [`sequences`] follows `sequences()` in `src/codec/lz4/block.ts` check for check. Each [`Lz4Error`] value is the
//! index of the same message in the TypeScript table, so a native failure throws the same error as the TypeScript
//! kernel does.

#[cfg(feature = "alloc")]
pub mod binding;
mod frame;
pub use frame::{
    DictionaryRequest, FrameDecoder, FrameError, FrameHeader, FrameLimits, FrameOffer, FrameProgress, FrameStatus,
    FrameStep,
};

/// Fixed plaintext size of a legacy LZ4 block, except for the final block.
pub const LEGACY_BLOCK_BYTES: usize = 8 * 1024 * 1024;
/// liblz4's maximum encoded size for a full legacy block.
pub const LEGACY_PACKED_MAXIMUM: usize = LEGACY_BLOCK_BYTES + LEGACY_BLOCK_BYTES / 255 + 16;
const LEGACY_MAGIC: [u8; 4] = 0x184c_2102u32.to_le_bytes();

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
mod parallel;
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use parallel::{
    ParallelFrameError, decode_frame_parallel, decode_frame_parallel_with_dictionary, decode_legacy_frame_parallel,
};

mod sequence;
pub use sequence::{SequenceDecoder, SequenceLimits, SequenceProgress};

mod encode;
#[cfg(test)]
mod legacy_tests;
mod write;
pub use encode::{MATCH_SLOTS, MAX_BLOCK_BYTES, encode_block, encode_block_with_dictionary, encode_legacy_block};
pub use write::{
    EncodeDictionary, EncodeError, EncodeLimits, EncodeOptions, EncodeProgress, EncodeStep, EncodeStrategy,
    FrameEncoder,
};
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
pub use write::{
    ParallelEncodeError, ParallelFrameEncoder, encode_frame_parallel, encode_frame_parallel_linked,
    encode_frame_parallel_with_dictionary, encode_legacy_frame_parallel,
};

/// Why a block is invalid. The value is the index of the message in `LZ4_ERRORS` in `src/codec/lz4/block.ts`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum Lz4Error {
    /// "LZ4 extended length is truncated."
    LengthTruncated = 1,
    /// "LZ4 length exceeds block maximum."
    LengthExceeds = 2,
    /// "LZ4 literal extent exceeds block."
    LiteralExceeds = 3,
    /// "LZ4 match offset is truncated."
    OffsetTruncated = 4,
    /// "LZ4 match offset exceeds available history."
    OffsetExceeds = 5,
    /// "LZ4 match exceeds block maximum."
    MatchExceeds = 6,
    /// "LZ4 block ends with a match rather than a literal sequence."
    EndsWithMatch = 7,
    /// "LZ4 block violates terminal literal/match constraints."
    Terminal = 8,
    /// The output is not exactly the decoded length. Only a host that passes a wrong length sees it.
    Output = 9,
}

/// Reads an LZ4 length that starts at `base`: a nibble of 15 continues in bytes until one is below 255.
fn length(input: &[u8], at: &mut usize, base: usize, maximum: usize) -> Result<usize, Lz4Error> {
    let mut value = base;
    if base == 15 {
        let mut extra = 255;
        while extra == 255 {
            let Some(&byte) = input.get(*at) else {
                return Err(Lz4Error::LengthTruncated);
            };
            *at += 1;
            extra = usize::from(byte);
            // The TypeScript check is `extra > maximum - value`, which is true for any byte once `value > maximum`.
            if value > maximum || extra > maximum - value {
                return Err(Lz4Error::LengthExceeds);
            }
            value += extra;
        }
    }
    Ok(value)
}

/// Walks the sequences of one block after `history` bytes of earlier output, and returns the decoded size.
///
/// With `output`, it also writes the block there; `output` must be exactly the size that a measuring call returned.
/// `previous` is the history the matches may read; a measuring call passes only its length through `history`.
///
/// # Errors
///
/// Returns the first [`Lz4Error`] that the TypeScript kernel would throw for the same bytes.
pub fn sequences(
    input: &[u8],
    history: usize,
    maximum: usize,
    mut output: Option<(&mut [u8], &[u8])>,
) -> Result<usize, Lz4Error> {
    if let Some((out, previous)) = &output {
        if out.len() != maximum || previous.len() != history {
            return Err(Lz4Error::Output);
        }
    }
    let mut at = 0;
    let mut position = 0;
    let mut last_match: Option<usize> = None;
    let mut last_literals = 0;
    while at < input.len() {
        let token = input[at];
        at += 1;
        let literals = length(input, &mut at, usize::from(token >> 4), maximum)?;
        if literals > input.len() - at || literals > maximum - position {
            return Err(Lz4Error::LiteralExceeds);
        }
        if let Some((out, _)) = &mut output {
            out[position..position + literals].copy_from_slice(&input[at..at + literals]);
        }
        at += literals;
        position += literals;
        last_literals = literals;
        if at == input.len() {
            break;
        }
        if input.len() - at < 2 {
            return Err(Lz4Error::OffsetTruncated);
        }
        let offset = usize::from(input[at]) | usize::from(input[at + 1]) << 8;
        at += 2;
        if offset == 0 || offset > history + position {
            return Err(Lz4Error::OffsetExceeds);
        }
        let matched = length(input, &mut at, usize::from(token & 15), maximum)? + 4;
        if matched > maximum - position {
            return Err(Lz4Error::MatchExceeds);
        }
        last_match = Some(position);
        if let Some((out, previous)) = &mut output {
            copy_match(out, previous, position, offset, matched);
        }
        position += matched;
        if at == input.len() {
            return Err(Lz4Error::EndsWithMatch);
        }
    }
    let terminal = last_match.is_some_and(|start| last_literals < 5 || position - start < 12);
    if input.is_empty() || terminal {
        return Err(Lz4Error::Terminal);
    }
    Ok(position)
}

/// The status base of the Wasm and C ABI exports: block error `e` is reported as `ERROR_BASE - e`, which stays clear
/// of their own negative statuses.
pub const ERROR_BASE: i32 = -16;

/// [`sequences`] without output, as a host status: the decoded size, or `ERROR_BASE - e`.
///
/// A status is an `i32`, so `maximum` is capped at `i32::MAX`.
#[must_use]
#[allow(clippy::cast_possible_truncation, clippy::cast_possible_wrap)]
pub fn measure_status(block: &[u8], history: usize, maximum: usize) -> i32 {
    // The cap keeps every size below i32::MAX, so the casts below cannot truncate or wrap.
    let maximum = maximum.min(i32::MAX as usize);
    sequences(block, history, maximum, None)
        .map_or_else(|error| ERROR_BASE - i32::from(error as u8), |size| size as i32)
}

/// [`sequences`] into `out`, as a host status: `0`, or `ERROR_BASE - e`.
#[must_use]
pub fn decode_status(block: &[u8], previous: &[u8], out: &mut [u8]) -> i32 {
    let length = out.len();
    sequences(block, previous.len(), length, Some((out, previous)))
        .map_or_else(|error| ERROR_BASE - i32::from(error as u8), |_| 0)
}

/// Copies a match of `length` bytes that starts `offset` bytes back. Bytes before the block come from `previous`.
fn copy_match(out: &mut [u8], previous: &[u8], position: usize, offset: usize, length: usize) {
    let mut index = 0;
    // The part of the match that lies in earlier blocks.
    while index < length && position + index < offset {
        out[position + index] = previous[previous.len() + position + index - offset];
        index += 1;
    }
    if index == length {
        return;
    }
    let from = position + index - offset;
    if offset >= length - index {
        // Source and target do not overlap: one copy.
        out.copy_within(from..from + length - index, position + index);
    } else {
        // An overlapping match repeats the last `offset` bytes; copy one byte at a time, as the format defines.
        for step in index..length {
            out[position + step] = out[position + step - offset];
        }
    }
}

/// The five XXH32 primes.
const P1: u32 = 0x9e37_79b1;
const P2: u32 = 0x85eb_ca77;
const P3: u32 = 0xc2b2_ae3d;
const P4: u32 = 0x27d4_eb2f;
const P5: u32 = 0x1656_67b1;

/// One accumulator round.
const fn round(value: u32, lane: u32) -> u32 {
    value
        .wrapping_add(lane.wrapping_mul(P2))
        .rotate_left(13)
        .wrapping_mul(P1)
}

/// Reads a little-endian lane.
fn lane(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

/// An incremental XXH32 with seed zero, as LZ4 frames use it. The same contract as `XxHash32` in `block.ts`.
#[derive(Clone, Debug)]
pub struct XxHash32 {
    lanes: [u32; 4],
    total: u64,
    tail: [u8; 16],
    length: usize,
}

impl Default for XxHash32 {
    fn default() -> Self {
        Self::new()
    }
}

impl XxHash32 {
    /// A hash of no bytes.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            lanes: [P1.wrapping_add(P2), P2, 0, 0u32.wrapping_sub(P1)],
            total: 0,
            tail: [0; 16],
            length: 0,
        }
    }

    /// Starts a new message.
    pub fn reset(&mut self) {
        *self = Self::new();
    }

    /// Consumes one 16-byte stripe.
    fn stripe(&mut self, bytes: &[u8]) {
        for (index, value) in self.lanes.iter_mut().enumerate() {
            *value = round(*value, lane(&bytes[index * 4..]));
        }
    }

    /// Adds the next bytes of the message.
    pub fn update(&mut self, mut bytes: &[u8]) {
        self.total += bytes.len() as u64;
        if self.length > 0 {
            let take = (16 - self.length).min(bytes.len());
            self.tail[self.length..self.length + take].copy_from_slice(&bytes[..take]);
            self.length += take;
            bytes = &bytes[take..];
            if self.length < 16 {
                return;
            }
            let tail = self.tail;
            self.stripe(&tail);
            self.length = 0;
        }
        let mut stripes = bytes.chunks_exact(16);
        for stripe in &mut stripes {
            self.stripe(stripe);
        }
        let rest = stripes.remainder();
        self.tail[..rest.len()].copy_from_slice(rest);
        self.length = rest.len();
    }

    /// The hash of the bytes so far. The state is not reset.
    #[must_use]
    #[allow(clippy::cast_possible_truncation)]
    pub fn digest(&self) -> u32 {
        let [a, b, c, d] = self.lanes;
        let mut hash = if self.total >= 16 {
            a.rotate_left(1)
                .wrapping_add(b.rotate_left(7))
                .wrapping_add(c.rotate_left(12))
                .wrapping_add(d.rotate_left(18))
        } else {
            P5
        };
        // XXH32 adds the length modulo 2^32.
        hash = hash.wrapping_add(self.total as u32);
        let tail = &self.tail[..self.length];
        let mut words = tail.chunks_exact(4);
        for word in &mut words {
            hash = hash
                .wrapping_add(lane(word).wrapping_mul(P3))
                .rotate_left(17)
                .wrapping_mul(P4);
        }
        for &byte in words.remainder() {
            hash = hash
                .wrapping_add(u32::from(byte).wrapping_mul(P5))
                .rotate_left(11)
                .wrapping_mul(P1);
        }
        hash ^= hash >> 15;
        hash = hash.wrapping_mul(P2);
        hash ^= hash >> 13;
        hash = hash.wrapping_mul(P3);
        hash ^ (hash >> 16)
    }
}

/// The XXH32 of `bytes` with seed zero.
#[must_use]
pub fn xxh32(bytes: &[u8]) -> u32 {
    let mut hash = XxHash32::new();
    hash.update(bytes);
    hash.digest()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xxh32_matches_the_reference_vectors_across_chunks() {
        assert_eq!(xxh32(b""), 0x02cc_5d05);
        assert_eq!(xxh32(b"a"), 0x550d_7456);
        assert_eq!(xxh32(b"abc"), 0x32d1_53ff);
        let data: [u8; 100] = core::array::from_fn(|index| (index * 7) as u8);
        let whole = xxh32(&data);
        for split in [1, 15, 16, 17, 50] {
            let mut hash = XxHash32::new();
            hash.update(&data[..split]);
            hash.update(&data[split..]);
            assert_eq!(hash.digest(), whole);
        }
    }

    #[test]
    fn a_block_decodes_literals_and_an_overlapping_match() {
        // token 0x1F: 1 literal, match length 15+n; here a run of 'a' repeated through an overlapping offset of 1.
        let block = [0x1f, b'a', 1, 0, 0, 0x50, b'b', b'c', b'd', b'e', b'f'];
        let size = sequences(&block, 0, 64, None).unwrap();
        assert_eq!(size, 1 + 19 + 5);
        let mut out = [0u8; 25];
        assert_eq!(sequences(&block, 0, 25, Some((&mut out, &[]))), Ok(25));
        assert_eq!(&out[..20], &[b'a'; 20]);
        assert_eq!(&out[20..], b"bcdef");
    }

    #[test]
    fn invalid_blocks_give_the_typescript_errors() {
        assert_eq!(sequences(&[], 0, 64, None), Err(Lz4Error::Terminal));
        assert_eq!(sequences(&[0x10, b'a', 0], 0, 64, None), Err(Lz4Error::OffsetTruncated));
        assert_eq!(
            sequences(&[0x10, b'a', 9, 0, 0x10, b'b'], 0, 64, None),
            Err(Lz4Error::OffsetExceeds)
        );
        assert_eq!(sequences(&[0xf0], 0, 64, None), Err(Lz4Error::LengthTruncated));
        assert_eq!(sequences(&[0x50, 1, 2], 0, 64, None), Err(Lz4Error::LiteralExceeds));
        assert_eq!(
            sequences(&[0x10, b'a', 1, 0], 0, 64, None),
            Err(Lz4Error::EndsWithMatch)
        );
    }
}

#[cfg(test)]
mod dictionary_tests;
