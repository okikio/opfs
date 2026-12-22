//! Raw LZO1X WebAssembly exports for caller-owned linear memory.

use opfs_core::lzo::binding;

use super::{OK, RANGE, input};

/// Decode one complete block into its exact destination, preserving it on error.
///
/// # Safety
/// Nonempty regions must be live, initialized, and disjoint. The source stays immutable and
/// the destination stays exclusive until the call returns. Empty regions may use null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lzo1x_read(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    length: usize,
) -> i32 {
    // SAFETY: the host grants these two caller-owned regions for the full call.
    unsafe {
        block(source, source_len, destination, length, |source, target| {
            binding::read(source, target).map_or_else(|status| status, |()| OK)
        })
    }
}

/// Write a version 0 block, returning its size and preserving the unused suffix.
///
/// # Safety
/// Nonempty regions must be live, initialized, and disjoint. The source stays immutable and
/// the destination stays exclusive until the call returns. Empty regions may use null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lzo1x_write(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: usize,
) -> i32 {
    // SAFETY: the host grants these two caller-owned regions for the full call.
    unsafe {
        block(source, source_len, destination, capacity, |source, target| {
            binding::write(source, target).map_or_else(|status| status, |length| length as i32)
        })
    }
}

/// Check extents before creating slices from the linear-memory ranges.
unsafe fn block(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: usize,
    run: fn(&[u8], &mut [u8]) -> i32,
) -> i32 {
    if source_len > binding::MAX_BYTES || capacity > binding::MAX_BYTES {
        return binding::LIMIT;
    }
    let Some(source) = input(source, source_len) else {
        return RANGE;
    };
    let target = if capacity == 0 {
        &mut []
    } else if destination.is_null() {
        return RANGE;
    } else {
        // SAFETY: the host grants a live, initialized, exclusive allocation of the checked size.
        unsafe { std::slice::from_raw_parts_mut(destination, capacity) }
    };
    run(source, target)
}
