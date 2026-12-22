//! Import-free XAR range protocol. Hosts fetch the next range between calls.

use opfs_core::{
    table::State,
    xar::{
        HEADER_BYTES,
        binding::{BatchSession, LIMIT, MAX_BATCH_OUTPUT, MAX_BATCH_REQUEST, MAX_INPUT, batch_toc_width},
    },
};

use super::{OK, RANGE, STALE, STATES, disjoint, input, output, with_state};

/// Return the admitted TOC width from one exact 28-byte header range.
///
/// # Safety
/// The host owns a live immutable header span for this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_batch_header(prefix: *const u8, source_len: u64) -> i32 {
    let Some(prefix) = input(prefix, HEADER_BYTES) else {
        return RANGE;
    };
    batch_toc_width(prefix, source_len).map_or_else(|error| error, |width| width as i32)
}

/// Open a positional batch and write a little-endian u32 handle on success.
///
/// # Safety
/// All inputs must be live and immutable. The four-byte handle output must be
/// writable, disjoint from the inputs, and private to this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_batch_open(
    source_len: u64,
    prefix: *const u8,
    packed: *const u8,
    packed_len: u32,
    request: *const u8,
    request_len: u32,
    flags: u32,
    handle: *mut u8,
) -> i32 {
    if request_len as usize > MAX_BATCH_REQUEST || packed_len as usize > MAX_INPUT {
        return LIMIT;
    }
    if handle.is_null()
        || !disjoint(handle.addr(), 4, prefix.addr(), HEADER_BYTES as u32)
        || !disjoint(handle.addr(), 4, packed.addr(), packed_len)
        || !disjoint(handle.addr(), 4, request.addr(), request_len)
    {
        return RANGE;
    }
    let (Some(prefix), Some(packed), Some(request)) = (
        input(prefix, HEADER_BYTES),
        input(packed, packed_len as usize),
        input(request, request_len as usize),
    ) else {
        return RANGE;
    };
    let session = match BatchSession::open(source_len, prefix, packed, request, flags) {
        Ok(session) => session,
        Err(error) => return error,
    };
    let id = STATES.with_borrow_mut(|states| states.open(State::XarBatch(Box::new(session))));
    if id == 0 {
        return LIMIT;
    }
    output(handle, &id.to_le_bytes())
}

/// Write a 12-byte next-range record (u64 offset and u32 length), or return zero when done.
///
/// # Safety
/// Destination must start a live, exclusive 12-byte allocation.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_batch_next(handle: u32, destination: *mut u8) -> i32 {
    if destination.is_null() {
        return RANGE;
    }
    with_state(handle, |state| {
        let State::XarBatch(batch) = state else {
            return STALE;
        };
        let Some((offset, width)) = batch.next_range() else {
            return OK;
        };
        let mut record = [0; 12];
        record[..8].copy_from_slice(&offset.to_le_bytes());
        record[8..].copy_from_slice(&(width as u32).to_le_bytes());
        output(destination, &record);
        1
    })
}

/// Offer the complete requested range, with null input permitted for an empty extent.
///
/// # Safety
/// Nonempty input must be live and immutable until the call returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_batch_offer(handle: u32, bytes: *const u8, length: u32) -> i32 {
    if length as usize > MAX_INPUT {
        return LIMIT;
    }
    let Some(bytes) = input(bytes, length as usize) else {
        return RANGE;
    };
    with_state(handle, |state| match state {
        State::XarBatch(batch) => batch.offer(bytes).err().unwrap_or(OK),
        _ => STALE,
    })
}

/// Copy the complete packet into an exactly sized caller allocation. Close the handle separately.
///
/// # Safety
/// Destination must start a live, exclusive allocation of exactly capacity bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_batch_result(handle: u32, destination: *mut u8, capacity: u32) -> i32 {
    if destination.is_null() || capacity as usize > MAX_BATCH_OUTPUT {
        return RANGE;
    }
    with_state(handle, |state| match state {
        State::XarBatch(batch) => match batch.result(capacity as usize) {
            Ok(packet) => output(destination, packet),
            Err(error) => error,
        },
        _ => STALE,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::opfs_close;

    #[test]
    fn xar_wasm_result_preserves_destination_until_batch_finishes() {
        let prefix = include_bytes!("../../core/tests/fixtures/xar/sparse-prefix.xar");
        let (header, toc) = prefix.split_at(HEADER_BYTES);
        let member = prefix.len() as u64 + (1u64 << 32) + 123;
        let mut request = vec![0; 20];
        request[0] = 1;
        request[12] = 4;
        request[16] = 6;
        request.extend_from_slice(b"sparse");
        let mut handle = [0; 4];
        let mut range = [0; 12];
        let mut result = [17; 20];
        // SAFETY: the test supplies live, disjoint Rust allocations in place
        // of module allocations, with matching lengths and unique output.
        unsafe {
            assert_eq!(opfs_xar_batch_header(header.as_ptr(), member + 65553), toc.len() as i32);
            assert_eq!(
                opfs_xar_batch_open(
                    member + 65553,
                    header.as_ptr(),
                    toc.as_ptr(),
                    toc.len() as u32,
                    request.as_ptr(),
                    request.len() as u32,
                    0,
                    handle.as_mut_ptr(),
                ),
                OK
            );
            let handle = u32::from_le_bytes(handle);
            assert_eq!(opfs_xar_batch_result(handle, result.as_mut_ptr(), 20), RANGE);
            assert_eq!(result, [17; 20]);
            assert_eq!(opfs_xar_batch_next(handle, range.as_mut_ptr()), 1);
            assert_eq!(u64::from_le_bytes(range[..8].try_into().unwrap()), member);
            assert_eq!(&range[8..], &4u32.to_le_bytes());
            assert_eq!(opfs_xar_batch_offer(handle, b"AAA".as_ptr(), 3), RANGE);
            assert_eq!(opfs_xar_batch_result(handle, result.as_mut_ptr(), 20), RANGE);
            assert_eq!(result, [17; 20]);
            assert_eq!(opfs_xar_batch_offer(handle, b"AAAA".as_ptr(), 4), OK);
            assert_eq!(opfs_xar_batch_next(handle, range.as_mut_ptr()), OK);
            assert_eq!(opfs_xar_batch_result(handle, result.as_mut_ptr(), 20), OK);
            assert_eq!(&result[16..], b"AAAA");
            assert_eq!(opfs_close(handle), OK);
            assert_eq!(opfs_xar_batch_result(handle, result.as_mut_ptr(), 20), STALE);
        }
    }
}
