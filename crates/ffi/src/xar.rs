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
        if archive_len > binding::MAX_INPUT || length > binding::MAX_OUTPUT || path_len > binding::MAX_SELECTOR {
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
        // SAFETY: the ABI grants live, disjoint destination and receipt ranges.
        unsafe { copy_selection(&bytes, &written, destination, receipt) };
        OK
    })
}

/// A synchronous source callback. Return the byte count or a negative failure.
pub type XarReadAt = unsafe extern "C" fn(*mut core::ffi::c_void, u64, *mut u8, u32) -> i32;

fn at_reader(read: XarReadAt, context: *mut core::ffi::c_void) -> impl FnMut(u64, &mut [u8]) -> Result<(), ()> {
    move |offset, bytes| {
        // SAFETY: the caller supplies a live callback and context. This span
        // is exclusive and must not be retained when the callback returns.
        let count = unsafe { read(context, offset, bytes.as_mut_ptr(), bytes.len() as u32) };
        (count == bytes.len() as i32).then_some(()).ok_or(())
    }
}

fn at_status(error: binding::AtError<()>) -> i32 {
    match error {
        binding::AtError::Status(status) => status,
        binding::AtError::Source(()) => binding::SOURCE,
    }
}

/// Return the XARI packet width for a positional archive. A short destination
/// is preserved and receives the required width as the return value.
///
/// # Safety
/// The callback and context must remain valid for the call. A nonempty output
/// must be writable and exclusive for the call, including callback invocations.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_index_at(
    source_len: u64,
    read: Option<XarReadAt>,
    context: *mut core::ffi::c_void,
    destination: *mut u8,
    capacity: usize,
) -> i32 {
    guard(|| {
        if capacity > binding::MAX_INDEX {
            return binding::LIMIT;
        }
        let Some(read) = read else { return RANGE };
        if capacity != 0 && destination.is_null() {
            return RANGE;
        }
        let packet = match binding::index_at(source_len, at_reader(read, context)) {
            Ok(packet) => packet,
            Err(error) => return at_status(error),
        };
        if packet.len() <= capacity {
            // SAFETY: the ABI grants writable, disjoint output of this capacity.
            unsafe { std::ptr::copy_nonoverlapping(packet.as_ptr(), destination, packet.len()) };
        }
        packet.len() as i32
    })
}

/// Read a member range using positional input, then publish bytes and receipt.
///
/// # Safety
/// The callback and context must stay live. The path must stay immutable.
/// Writable output spans must be disjoint from all inputs and each other.
/// These obligations apply during callback invocations. The callback must
/// write only within its supplied span and cannot retain that span.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_read_at(
    source_len: u64,
    read: Option<XarReadAt>,
    context: *mut core::ffi::c_void,
    path: *const u8,
    path_len: usize,
    offset: u64,
    destination: *mut u8,
    length: usize,
    flags: u32,
    receipt: *mut u8,
) -> i32 {
    guard(|| {
        if path_len > binding::MAX_SELECTOR || length > binding::MAX_OUTPUT {
            return binding::LIMIT;
        }
        let (Some(read), Some(path)) = (read, input(path, path_len)) else {
            return RANGE;
        };
        if (length != 0 && destination.is_null()) || receipt.is_null() {
            return RANGE;
        }
        let (bytes, written) = match binding::read_at(source_len, at_reader(read, context), path, offset, length, flags)
        {
            Ok(value) => value,
            Err(error) => return at_status(error),
        };
        // SAFETY: the ABI grants the two valid, writable, disjoint spans.
        unsafe { copy_selection(&bytes, &written, destination, receipt) };
        OK
    })
}

/// Copy already validated bytes and receipt into disjoint caller spans.
unsafe fn copy_selection(bytes: &[u8], written: &opfs_core::xar::Receipt, destination: *mut u8, receipt: *mut u8) {
    let record = binding::encode_receipt(written);
    // SAFETY: the caller grants the validated destination width, or null
    // for an empty range, and a separate writable receipt span.
    unsafe {
        if !bytes.is_empty() {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), destination, bytes.len());
        }
        std::ptr::copy_nonoverlapping(record.as_ptr(), receipt, record.len());
    }
}

/// Read the exact batch described by the little-endian request packet.
/// The caller's output is written only after all selections have succeeded.
///
/// # Safety
/// Nonempty archive and request spans must be readable and immutable for the
/// call. The output span must be writable and disjoint from both inputs.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_batch(
    archive: *const u8,
    archive_len: usize,
    request: *const u8,
    request_len: usize,
    workers: u32,
    flags: u32,
    output: *mut u8,
    capacity: usize,
) -> i32 {
    guard(|| {
        if archive_len > binding::MAX_INPUT
            || request_len > binding::MAX_BATCH_REQUEST
            || capacity > binding::MAX_BATCH_OUTPUT
        {
            return binding::LIMIT;
        }
        let (Some(archive), Some(request)) = (input(archive, archive_len), input(request, request_len)) else {
            return RANGE;
        };
        if output.is_null() {
            return RANGE;
        }
        let packet = match binding::batch(archive, request, workers, flags, Some(capacity)) {
            Ok(packet) => packet,
            Err(status) => return status,
        };
        // SAFETY: successful admission checked the exact width. The ABI
        // grants writable output exclusive for the duration of the call.
        unsafe { std::ptr::copy_nonoverlapping(packet.as_ptr(), output, packet.len()) };
        OK
    })
}

/// Read a positional batch using the buffered batch wire layout and caller-thread callbacks.
///
/// # Safety
/// Keep callback and context valid throughout the call. The request must remain readable and
/// immutable. The output must be writable and disjoint from the request and callback spans.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_batch_at(
    source_len: u64,
    read: Option<XarReadAt>,
    context: *mut core::ffi::c_void,
    request: *const u8,
    request_len: usize,
    flags: u32,
    output: *mut u8,
    capacity: usize,
) -> i32 {
    guard(|| {
        if request_len > binding::MAX_BATCH_REQUEST || capacity > binding::MAX_BATCH_OUTPUT {
            return binding::LIMIT;
        }
        let (Some(read), Some(request)) = (read, input(request, request_len)) else {
            return RANGE;
        };
        if output.is_null() {
            return RANGE;
        }
        let packet = match binding::batch_at(source_len, at_reader(read, context), request, flags, Some(capacity)) {
            Ok(packet) => packet,
            Err(error) => return at_status(error),
        };
        // SAFETY: exact capacity was admitted and the ABI requires disjoint writable output.
        unsafe { std::ptr::copy_nonoverlapping(packet.as_ptr(), output, packet.len()) };
        OK
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    #[test]
    fn xar_ffi_batch_keeps_output_after_member_checksum_failure() {
        use opfs_core::xar::{Index, IndexLimits};
        let mut archive = include_bytes!("../../core/tests/fixtures/xar/apple-gzip-sha256.xar").to_vec();
        let index = Index::open(&archive, &mut [0; 32768], IndexLimits::default()).unwrap();
        let entry = index
            .entries()
            .iter()
            .find(|entry| entry.path == "nested/data.bin")
            .unwrap();
        let member = index.heap_offset() + entry.data.as_ref().unwrap().range.start as usize;

        let mut request = 3u32.to_le_bytes().to_vec();
        for path in ["hello.txt", "nested/data.bin", "hello.txt"] {
            request.extend_from_slice(&0u64.to_le_bytes());
            request.extend_from_slice(&5u32.to_le_bytes());
            request.extend_from_slice(&(path.len() as u32).to_le_bytes());
            request.extend_from_slice(path.as_bytes());
        }
        let mut output = [17; 3 * (binding::RECEIPT_BYTES + 5)];
        let mut batch = |archive: &[u8]| {
            // SAFETY: both inputs stay immutable and the destination is disjoint.
            unsafe {
                opfs_xar_batch(
                    archive.as_ptr(),
                    archive.len(),
                    request.as_ptr(),
                    request.len(),
                    4,
                    0,
                    output.as_mut_ptr(),
                    output.len(),
                )
            }
        };
        archive[member] ^= 1;
        assert_eq!(batch(&archive), binding::CHECKSUM);
        assert_eq!(output, [17; 3 * (binding::RECEIPT_BYTES + 5)]);
    }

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
