//! SIMD tiles for long copies of a short repeating Snappy history word.

/// Fill long repeating matches when one 16-byte tile holds a whole number of repeats.
#[cfg(any(
    all(target_arch = "wasm32", target_feature = "simd128"),
    all(feature = "native-simd", target_arch = "aarch64", target_feature = "neon"),
    all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2")
))]
#[inline]
pub(super) fn fill(history: &[u8], output: &mut [u8], distance: usize) -> bool {
    if output.len() < 32 || distance > 16 || !distance.is_power_of_two() {
        return false;
    }
    let seed = &history[history.len() - distance..];
    let pattern = match seed[..] {
        [byte] => [byte; 16],
        [a, b] => (u128::from(u16::from_le_bytes([a, b])) * 0x0001_0001_0001_0001_0001_0001_0001_0001).to_le_bytes(),
        [a, b, c, d] => {
            (u128::from(u32::from_le_bytes([a, b, c, d])) * 0x0000_0001_0000_0001_0000_0001_0000_0001).to_le_bytes()
        }
        [a, b, c, d, e, f, g, h] => (u128::from(u64::from_le_bytes([a, b, c, d, e, f, g, h]))
            * 0x0000_0000_0000_0001_0000_0000_0000_0001)
            .to_le_bytes(),
        _ => seed.try_into().expect("sixteen-byte Snappy repeat"),
    };
    store_tiles(output, &pattern);
    true
}

#[cfg(not(any(
    all(target_arch = "wasm32", target_feature = "simd128"),
    all(feature = "native-simd", target_arch = "aarch64", target_feature = "neon"),
    all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2")
)))]
#[inline]
pub(super) fn fill(_: &[u8], _: &mut [u8], _: usize) -> bool {
    false
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(unsafe_code)]
#[inline]
fn store_tiles(output: &mut [u8], pattern: &[u8; 16]) {
    use core::arch::wasm32::{v128_load, v128_store};

    // SAFETY: the pattern contains sixteen initialized bytes. SIMD is required by this Wasm artifact.
    let value = unsafe { v128_load(pattern.as_ptr().cast()) };
    let mut tiles = output.chunks_exact_mut(16);
    for tile in &mut tiles {
        // SAFETY: each disjoint tile has sixteen writable bytes, with unaligned stores allowed.
        unsafe { v128_store(tile.as_mut_ptr().cast(), value) };
    }
    let tail = tiles.into_remainder();
    tail.copy_from_slice(&pattern[..tail.len()]);
}

#[cfg(all(feature = "native-simd", target_arch = "aarch64", target_feature = "neon"))]
#[allow(unsafe_code)]
#[inline]
fn store_tiles(output: &mut [u8], pattern: &[u8; 16]) {
    use core::arch::aarch64::{vld1q_u8, vst1q_u8};

    // SAFETY: the pattern contains sixteen initialized bytes and NEON is enabled for the target.
    let value = unsafe { vld1q_u8(pattern.as_ptr()) };
    let mut tiles = output.chunks_exact_mut(16);
    for tile in &mut tiles {
        // SAFETY: each tile is a disjoint sixteen-byte writable range. Byte vectors may be unaligned.
        unsafe { vst1q_u8(tile.as_mut_ptr(), value) };
    }
    let tail = tiles.into_remainder();
    tail.copy_from_slice(&pattern[..tail.len()]);
}

#[cfg(all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2"))]
#[allow(unsafe_code)]
#[inline]
fn store_tiles(output: &mut [u8], pattern: &[u8; 16]) {
    use core::arch::x86_64::{_mm_loadu_si128, _mm_storeu_si128};

    // SAFETY: the pattern contains sixteen initialized bytes and SSE2 is enabled for the target.
    let value = unsafe { _mm_loadu_si128(pattern.as_ptr().cast()) };
    let mut tiles = output.chunks_exact_mut(16);
    for tile in &mut tiles {
        // SAFETY: each disjoint tile contains sixteen writable bytes and this store accepts unaligned pointers.
        unsafe { _mm_storeu_si128(tile.as_mut_ptr().cast(), value) };
    }
    let tail = tiles.into_remainder();
    tail.copy_from_slice(&pattern[..tail.len()]);
}
