//! Streaming checksum, digest and decoder kernels for `@okikio/opfs`.
//!
//! Each kernel follows the bytes in chunks and gives the same results as the TypeScript code in `src/hash.ts`:
//!
//! | Kernel   | Algorithm                                  |
//! | -------- | ------------------------------------------ |
//! | [`crc32`] | CRC-32 (ISO-HDLC, reflected `0xEDB88320`) |
//! | [`Crc64`] | CRC-64/XZ (reflected `0xC96C5795D7870F42`) |
//! | [`Sha256`] | SHA-256 (FIPS 180-4), incremental        |
//!
//! [`bzip`] holds the resumable BZip2 block phases, which `src/codec/bzip/mod.ts` calls for each block.
//!
//! [`lzma`] holds the resumable LZMA range decoder and symbol loop, which `src/codec/lzma/mod.ts` calls for each
//! output quantum.
//!
//! [`lz4`] holds the LZ4 block decoder and XXH32, which `src/codec/lz4/mod.ts` calls for each block.
//! [`lzo`] validates and writes raw LZO1X blocks with caller-owned output and encoder scratch.
//!
//! The crate has no host imports. The checksum and LZ4 kernels do not allocate; the `alloc` feature adds [`bzip`] and
//! [`lzma`], whose states own their block table or dictionary. The Wasm, Node-API and C ABI adapters share the crate as is.
//! The tables are built at compile time, so nothing runs when a host loads the module.
#![no_std]

#[cfg(feature = "alloc")]
extern crate alloc;

#[cfg(all(feature = "threads", not(target_family = "wasm")))]
extern crate std;

#[cfg(feature = "table")]
pub mod table;

pub mod binhex;
pub mod deflate;
pub mod lz4;
pub mod lzo;
mod match_prefix;
pub mod snappy;
pub mod xar;

#[cfg(feature = "alloc")]
pub mod bzip;

#[cfg(feature = "alloc")]
pub mod lzma;

#[cfg(feature = "alloc")]
pub mod lzip;

#[cfg(feature = "alloc")]
pub mod xz;

use sha2::Digest;

/// Eight slice-by-8 CRC-32 tables. Table 0 is the byte table; table `k` advances `k` more zero bytes.
const CRC32_TABLES: [[u32; 256]; 8] = crc32_tables(0xedb8_8320);

const fn crc32_tables(polynomial: u32) -> [[u32; 256]; 8] {
    let mut tables = [[0u32; 256]; 8];
    let mut value = 0;
    while value < 256 {
        let mut state = value as u32;
        let mut bit = 0;
        while bit < 8 {
            state = (state >> 1) ^ (polynomial & 0u32.wrapping_sub(state & 1));
            bit += 1;
        }
        tables[0][value] = state;
        value += 1;
    }
    let mut slice = 1;
    while slice < 8 {
        let mut value = 0;
        while value < 256 {
            let previous = tables[slice - 1][value];
            tables[slice][value] = (previous >> 8) ^ tables[0][(previous & 0xff) as usize];
            value += 1;
        }
        slice += 1;
    }
    tables
}

/// Advances a CRC-32 register over `bytes` and returns the new register.
///
/// The register starts at `0xffffffff` and the caller applies the final XOR, so one value can follow a member
/// across many chunks, as `crc32` in `src/hash.ts` does.
#[must_use]
pub fn crc32(bytes: &[u8], state: u32) -> u32 {
    crc32_slices(bytes, state, &CRC32_TABLES)
}

/// The reflected CRC-32 kernels share the slicing loop and select their own polynomial at compile time.
#[inline]
fn crc32_slices(bytes: &[u8], state: u32, t: &[[u32; 256]; 8]) -> u32 {
    let mut crc = state;
    let mut chunks = bytes.chunks_exact(8);
    for chunk in &mut chunks {
        let low = crc ^ u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        crc = t[7][(low & 0xff) as usize]
            ^ t[6][((low >> 8) & 0xff) as usize]
            ^ t[5][((low >> 16) & 0xff) as usize]
            ^ t[4][(low >> 24) as usize]
            ^ t[3][chunk[4] as usize]
            ^ t[2][chunk[5] as usize]
            ^ t[1][chunk[6] as usize]
            ^ t[0][chunk[7] as usize];
    }
    for &byte in chunks.remainder() {
        crc = (crc >> 8) ^ t[0][((crc ^ u32::from(byte)) & 0xff) as usize];
    }
    crc
}

/// The CRC-64/XZ byte table, built at compile time.
const CRC64_TABLE: [u64; 256] = crc64_table();

const fn crc64_table() -> [u64; 256] {
    let mut table = [0u64; 256];
    let mut value = 0;
    while value < 256 {
        let mut state = value as u64;
        let mut bit = 0;
        while bit < 8 {
            state = (state >> 1) ^ (0xc96c_5795_d787_0f42 & 0u64.wrapping_sub(state & 1));
            bit += 1;
        }
        table[value] = state;
        value += 1;
    }
    table
}

/// An incremental CRC-64/XZ check.
#[derive(Clone, Debug)]
pub struct Crc64 {
    state: u64,
}

impl Default for Crc64 {
    fn default() -> Self {
        Self::new()
    }
}

impl Crc64 {
    /// Starts a new message.
    #[must_use]
    pub const fn new() -> Self {
        Self { state: u64::MAX }
    }

    /// Starts a new message on this value.
    pub fn reset(&mut self) {
        self.state = u64::MAX;
    }

    /// Adds the next bytes of the message.
    pub fn update(&mut self, bytes: &[u8]) {
        let mut state = self.state;
        for &byte in bytes {
            state = CRC64_TABLE[((state ^ u64::from(byte)) & 0xff) as usize] ^ (state >> 8);
        }
        self.state = state;
    }

    /// The check value. The register is not reset.
    #[must_use]
    pub const fn value(&self) -> u64 {
        self.state ^ u64::MAX
    }
}

/// An incremental SHA-256 digest.
#[derive(Clone, Debug, Default)]
pub struct Sha256 {
    inner: sha2::Sha256,
}

impl Sha256 {
    /// Starts a new message.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts a new message on this value.
    pub fn reset(&mut self) {
        self.inner = sha2::Sha256::new();
    }

    /// Adds the next bytes of the message.
    pub fn update(&mut self, bytes: &[u8]) {
        self.inner.update(bytes);
    }

    /// The 32-byte digest of the bytes so far. The state is not reset.
    #[must_use]
    pub fn digest(&self) -> [u8; 32] {
        self.inner.clone().finalize().into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bitwise(bytes: &[u8], mut state: u32) -> u32 {
        for &byte in bytes {
            state ^= u32::from(byte);
            for _ in 0..8 {
                state = (state >> 1) ^ (0xedb8_8320 & 0u32.wrapping_sub(state & 1));
            }
        }
        state
    }

    #[test]
    fn crc32_matches_the_check_value_and_the_bitwise_form() {
        assert_eq!(crc32(b"123456789", u32::MAX) ^ u32::MAX, 0xcbf4_3926);
        let bytes: [u8; 300] = core::array::from_fn(|at| (at as u8).wrapping_mul(31).wrapping_add(7));
        for length in 0..bytes.len() {
            assert_eq!(
                crc32(&bytes[..length], 0x1234_5678),
                bitwise(&bytes[..length], 0x1234_5678)
            );
        }
        let (head, tail) = bytes.split_at(77);
        assert_eq!(crc32(tail, crc32(head, u32::MAX)), crc32(&bytes, u32::MAX));
    }

    #[test]
    fn crc64_matches_the_xz_check_value_across_chunks() {
        let mut check = Crc64::new();
        check.update(b"1234");
        check.update(b"56789");
        assert_eq!(check.value(), 0x995d_c9bb_df19_39fa);
        check.reset();
        assert_eq!(check.value(), 0);
    }

    #[test]
    fn sha256_matches_the_fips_vector_across_chunks() {
        let mut digest = Sha256::new();
        digest.update(b"a");
        digest.update(b"bc");
        assert_eq!(digest.digest()[..4], [0xba, 0x78, 0x16, 0xbf],);
        digest.reset();
        assert_eq!(digest.digest()[..4], [0xe3, 0xb0, 0xc4, 0x42]);
    }
}
