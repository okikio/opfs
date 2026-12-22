//! Bounded prefix comparison over two immutable views of compression input.

/// Compare overlapping, immutable byte ranges in wire order. The caller bounds both
/// ranges by the same remaining input so the vector loop can never read past either one.
pub(crate) fn prefix(left: &[u8], right: &[u8]) -> usize {
    scan(left, right, tile)
}

/// The selected comparison supplies the width, which also bounds both unaligned loads.
#[inline]
fn scan<const WIDTH: usize>(left: &[u8], right: &[u8], tile: impl Fn(&[u8; WIDTH], &[u8; WIDTH]) -> usize) -> usize {
    let mut left = left.chunks_exact(WIDTH);
    let mut right = right.chunks_exact(WIDTH);
    let full = left.len() * WIDTH;
    for (offset, (a, b)) in left.by_ref().zip(right.by_ref()).enumerate() {
        let count = tile(
            a.try_into().expect("full match tile"),
            b.try_into().expect("full match tile"),
        );
        if count != WIDTH {
            return offset * WIDTH + count;
        }
    }
    full + left
        .remainder()
        .iter()
        .zip(right.remainder())
        .take_while(|(a, b)| a == b)
        .count()
}

#[cfg(not(any(
    all(target_arch = "wasm32", target_feature = "simd128"),
    all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2"),
    all(
        feature = "native-simd",
        target_arch = "aarch64",
        target_feature = "neon",
        target_endian = "little"
    )
)))]
#[inline]
fn tile(left: &[u8; 8], right: &[u8; 8]) -> usize {
    let difference = u64::from_le_bytes(*left) ^ u64::from_le_bytes(*right);
    difference.trailing_zeros() as usize / 8
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(unsafe_code)]
#[inline]
fn tile(left: &[u8; 16], right: &[u8; 16]) -> usize {
    use core::arch::wasm32::{i8x16_bitmask, i8x16_eq, v128_load};

    // SAFETY: Both arrays contain sixteen readable bytes. v128_load accepts unaligned
    // pointers. The SIMD artifact is built with the required instruction set.
    let equal = unsafe { i8x16_eq(v128_load(left.as_ptr().cast()), v128_load(right.as_ptr().cast())) };
    (!i8x16_bitmask(equal)).trailing_zeros() as usize
}

#[cfg(all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2"))]
#[allow(unsafe_code)]
#[inline]
fn tile(left: &[u8; 16], right: &[u8; 16]) -> usize {
    use core::arch::x86_64::{_mm_cmpeq_epi8, _mm_loadu_si128, _mm_movemask_epi8};

    // SAFETY: Both arrays contain sixteen readable bytes and the loads are unaligned.
    // This kernel is selected only when SSE2 is enabled for the target.
    let equal = unsafe {
        _mm_movemask_epi8(_mm_cmpeq_epi8(
            _mm_loadu_si128(left.as_ptr().cast()),
            _mm_loadu_si128(right.as_ptr().cast()),
        ))
    };
    (!(equal as u16)).trailing_zeros() as usize
}

#[cfg(all(
    feature = "native-simd",
    target_arch = "aarch64",
    target_feature = "neon",
    target_endian = "little"
))]
#[allow(unsafe_code)]
#[inline]
fn tile(left: &[u8; 16], right: &[u8; 16]) -> usize {
    use core::arch::aarch64::{veorq_u8, vgetq_lane_u64, vld1q_u8, vreinterpretq_u64_u8};

    // SAFETY: Both arrays contain sixteen readable bytes and the loads are unaligned.
    // This kernel is selected only on little-endian targets with NEON enabled.
    let difference = unsafe { vreinterpretq_u64_u8(veorq_u8(vld1q_u8(left.as_ptr()), vld1q_u8(right.as_ptr()))) };
    let low = unsafe { vgetq_lane_u64::<0>(difference) };
    if low != 0 {
        return low.trailing_zeros() as usize / 8;
    }
    8 + unsafe { vgetq_lane_u64::<1>(difference) }.trailing_zeros() as usize / 8
}
