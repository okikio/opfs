//! Caller-owned LZO1X C buffers.

use opfs_core::lzo::binding;
use std::slice;

use super::{OK, RANGE, guard, input};

/// Decode one complete raw LZO1X block into an exact destination.
/// A negative status leaves the destination untouched.
///
/// # Safety
/// Nonempty regions must be live and disjoint. The source stays immutable and
/// the caller grants exclusive access to the destination for the call.
/// A zero-length region may use a null pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lzo1x_read(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    length: usize,
) -> i32 {
    // SAFETY: the two regions obey the caller contract above.
    unsafe {
        block(source, source_len, destination, length, |source, target| {
            binding::read(source, target).map_or_else(|status| status, |()| OK)
        })
    }
}

/// Encode one legacy LZO1X block and return its packed length.
/// A negative status preserves the destination; success leaves its suffix untouched.
///
/// # Safety
/// Nonempty regions must be live and disjoint. The source stays immutable and
/// the caller grants exclusive access to the destination for the call.
/// A zero-length region may use a null pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lzo1x_write(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: usize,
) -> i32 {
    // SAFETY: the two regions obey the caller contract above.
    unsafe {
        block(source, source_len, destination, capacity, |source, target| {
            binding::write(source, target).map_or_else(|status| status, |length| length as i32)
        })
    }
}

/// Run a block operation with two bounded, live, disjoint caller regions.
unsafe fn block(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: usize,
    run: fn(&[u8], &mut [u8]) -> i32,
) -> i32 {
    guard(|| {
        if source_len > binding::MAX_BYTES || capacity > binding::MAX_BYTES {
            return binding::LIMIT;
        }
        let Some(source) = input(source, source_len) else {
            return RANGE;
        };
        let output = if capacity == 0 {
            &mut []
        } else if destination.is_null() {
            return RANGE;
        } else {
            // SAFETY: capacity is bounded and the caller grants an exclusive, disjoint destination.
            unsafe { slice::from_raw_parts_mut(destination, capacity) }
        };
        run(source, output)
    })
}
