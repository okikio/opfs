//! Move the selected byte to the front without changing entries behind its rank.

#[inline]
pub(super) fn front(order: &mut [u8; 256], rank: usize) -> u8 {
    let byte = order[rank];
    #[cfg(any(
        all(target_arch = "wasm32", target_feature = "simd128"),
        all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2"),
        all(feature = "native-simd", target_arch = "aarch64", target_feature = "neon")
    ))]
    if (1..16).contains(&rank) {
        shift(
            order.first_chunk_mut::<16>().expect("fixed MTF prefix"),
            rank as u8,
            byte,
        );
        return byte;
    }
    order.copy_within(..rank, 1);
    order[0] = byte;
    byte
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(unsafe_code)]
#[inline]
fn shift(prefix: &mut [u8; 16], rank: u8, byte: u8) {
    use core::arch::wasm32::*;
    // SAFETY: The full prefix is initialized and exclusively borrowed. The Wasm
    // loads and stores accept unaligned addresses and this artifact requires SIMD.
    unsafe {
        let old = v128_load(prefix.as_ptr().cast());
        let moved = i8x16_shuffle::<16, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14>(old, u8x16_splat(byte));
        let mask = u8x16_le(
            u8x16(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15),
            u8x16_splat(rank),
        );
        v128_store(prefix.as_mut_ptr().cast(), v128_bitselect(moved, old, mask));
    }
}

#[cfg(all(feature = "native-simd", target_arch = "x86_64", target_feature = "sse2"))]
#[allow(unsafe_code)]
#[inline]
fn shift(prefix: &mut [u8; 16], rank: u8, byte: u8) {
    use core::arch::x86_64::*;
    // SAFETY: The full prefix is initialized and exclusively borrowed. The
    // unaligned load and store use only that prefix. SSE2 is a target feature.
    unsafe {
        let old = _mm_loadu_si128(prefix.as_ptr().cast());
        let moved = _mm_or_si128(_mm_slli_si128::<1>(old), _mm_cvtsi32_si128(i32::from(byte)));
        let positions = _mm_setr_epi8(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15);
        let keep = _mm_cmpgt_epi8(positions, _mm_set1_epi8(rank.cast_signed()));
        _mm_storeu_si128(
            prefix.as_mut_ptr().cast(),
            _mm_or_si128(_mm_and_si128(keep, old), _mm_andnot_si128(keep, moved)),
        );
    }
}

#[cfg(all(feature = "native-simd", target_arch = "aarch64", target_feature = "neon"))]
#[allow(unsafe_code)]
#[inline]
fn shift(prefix: &mut [u8; 16], rank: u8, byte: u8) {
    use core::arch::aarch64::*;
    // SAFETY: The full prefix is initialized and exclusively borrowed. The
    // unaligned load and store use only that prefix. NEON is a target feature.
    unsafe {
        let old = vld1q_u8(prefix.as_ptr());
        let moved = vextq_u8::<15>(vdupq_n_u8(byte), old);
        let positions = vld1q_u8([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].as_ptr());
        let mask = vcleq_u8(positions, vdupq_n_u8(rank));
        vst1q_u8(prefix.as_mut_ptr(), vbslq_u8(mask, moved, old));
    }
}

#[cfg(test)]
mod tests {
    use super::front;

    #[test]
    fn bzip_mtf_matches_rotation_at_every_rank_and_byte() {
        for offset in 0..=u8::MAX {
            let initial: [u8; 256] = core::array::from_fn(|index| (index as u8).wrapping_mul(31).wrapping_add(offset));
            for rank in 0..initial.len() {
                let mut actual = initial;
                let mut expected = initial;
                expected[..=rank].rotate_right(1);
                assert_eq!(front(&mut actual, rank), expected[0]);
                assert_eq!(actual, expected);
            }
        }
    }
}
