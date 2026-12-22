//! XAR reads over immutable caller buffers.

use opfs_core::xar::binding;

use crate::{OK, RANGE, guard, input};

/// Return the required XAR index packet width. Copy the whole packet if the
/// capacity suffices. A zero capacity queries the size. Failures and short
/// buffers preserve the destination.
///
/// # Safety
/// The archive must remain valid and immutable for the call. A nonempty
/// destination must be writable and disjoint from it.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_index(
    archive: *const u8,
    archive_len: usize,
    destination: *mut u8,
    capacity: usize,
) -> i32 {
    guard(|| {
        if archive_len > binding::MAX_INPUT || capacity > binding::MAX_INDEX {
            return binding::LIMIT;
        }
        let Some(source) = input(archive, archive_len) else {
            return RANGE;
        };
        if capacity != 0 && destination.is_null() {
            return RANGE;
        }
        let packet = match binding::index(source) {
            Ok(packet) => packet,
            Err(status) => return status,
        };
        if packet.len() <= capacity {
            // SAFETY: the ABI grants a valid disjoint destination of this capacity.
            unsafe { std::ptr::copy_nonoverlapping(packet.as_ptr(), destination, packet.len()) };
        }
        packet.len() as i32
    })
}

/// Reads a selected regular file into the caller's destination and writes a
/// 16-byte XAR receipt on success. Failures preserve both outputs. The archive
/// is indexed independently on each call.
///
/// # Safety
///
/// Nonempty archive and UTF-8 path spans must be valid and immutable for the call.
/// Destination and receipt spans must be valid for writing, disjoint from each
/// other and from all input spans. A null destination is allowed for length zero.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_read(
    archive: *const u8,
    archive_len: usize,
    path: *const u8,
    path_len: usize,
    offset: u64,
    destination: *mut u8,
    length: usize,
    flags: u32,
    receipt: *mut u8,
) -> i32 {
    guard(|| {
        if archive_len > binding::MAX_INPUT || length > binding::MAX_OUTPUT || path_len > binding::MAX_PATH {
            return binding::LIMIT;
        }
        let (Some(archive), Some(path)) = (input(archive, archive_len), input(path, path_len)) else {
            return RANGE;
        };
        if (length != 0 && destination.is_null()) || receipt.is_null() {
            return RANGE;
        }
        let (bytes, written) = match binding::read(archive, path, offset, length, flags) {
            Ok(value) => value,
            Err(status) => return status,
        };
        let record = binding::encode_receipt(&written);
        // SAFETY: the ABI grants live, disjoint destination and receipt ranges
        // exclusive for this call. The Rust buffers stay live for both copies.
        unsafe {
            if length != 0 {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), destination, length);
            }
            std::ptr::copy_nonoverlapping(record.as_ptr(), receipt, record.len());
        }
        OK
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xar_ffi_previews_apple_payload_and_preserves_failed_outputs() {
        let archive = include_bytes!("../../core/tests/fixtures/xar/apple-gzip-sha256.xar");
        let mut output = [0; 7];
        let mut receipt = [0; binding::RECEIPT_BYTES];
        let mut read = |path: &[u8], offset, flags| {
            // SAFETY: all spans are live and the stack outputs are disjoint.
            unsafe {
                opfs_xar_read(
                    archive.as_ptr(),
                    archive.len(),
                    path.as_ptr(),
                    path.len(),
                    offset,
                    output.as_mut_ptr(),
                    output.len(),
                    flags,
                    receipt.as_mut_ptr(),
                )
            }
        };
        assert_eq!(read(b"hello.txt", 9, 0), OK);
        assert_eq!(read(&[0xff], 0, 0), RANGE);
        assert_eq!(read(b"hello.txt", 20, 0), RANGE);
        assert_eq!(read(b"hello.txt", 9, 2), RANGE);
        assert_eq!(&output, b"XAR ora");
        assert_eq!(receipt, [28, 0, 0, 0, 20, 0, 0, 0, 7, 0, 0, 0, 2, 2, 0, 0]);
    }
}
