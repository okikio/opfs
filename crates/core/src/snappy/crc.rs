//! Castagnoli CRC for Snappy frame integrity.

/// Mask the finalized Castagnoli checksum using the framing format's wrapping addition.
pub(super) fn masked_crc(bytes: &[u8]) -> u32 {
    (!update(bytes)).rotate_right(15).wrapping_add(0xa282_ead8)
}

#[cfg(not(any(
    all(feature = "native-simd", target_arch = "aarch64", target_feature = "crc"),
    all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse4.2")
)))]
fn update(bytes: &[u8]) -> u32 {
    const TABLES: [[u32; 256]; 8] = crate::crc32_tables(0x82f6_3b78);
    crate::crc32_slices(bytes, u32::MAX, &TABLES)
}

#[cfg(any(
    all(feature = "native-simd", target_arch = "aarch64", target_feature = "crc"),
    all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse4.2")
))]
#[allow(unsafe_code)]
fn update(bytes: &[u8]) -> u32 {
    let mut words = bytes.chunks_exact(8);
    let mut state = u32::MAX;
    for word in &mut words {
        let word = u64::from_le_bytes(word.try_into().expect("eight-byte CRC word"));
        // SAFETY: this implementation is compiled only with the target's CRC instructions enabled.
        state = unsafe { word_crc(state, word) };
    }
    for &byte in words.remainder() {
        // SAFETY: the CRC instructions are also available for byte tails.
        state = unsafe { byte_crc(state, byte) };
    }
    state
}

#[cfg(all(feature = "native-simd", target_arch = "aarch64", target_feature = "crc"))]
use core::arch::aarch64::{__crc32cb as byte_crc, __crc32cd as word_crc};

#[cfg(all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse4.2"))]
use core::arch::x86_64::_mm_crc32_u8 as byte_crc;

#[cfg(all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse4.2"))]
#[allow(unsafe_code)]
unsafe fn word_crc(state: u32, word: u64) -> u32 {
    // SAFETY: callers are compiled only with SSE4.2 enabled.
    unsafe { core::arch::x86_64::_mm_crc32_u64(u64::from(state), word) as u32 }
}
