//! The `@okikio/opfs` kernels as a `wasm32-unknown-unknown` core module with a pointer and length ABI.
//!
//! `src/native/wasm.ts` is the only consumer. The protocol, version 1:
//!
//! - `opfs_alloc(len) -> ptr` returns `len` writable bytes that the module owns; `ptr` is `0` when allocation
//!   fails. The host writes input there and returns it with `opfs_free(ptr, len)`. The host never frees module
//!   memory with its own allocator, and never keeps a typed-array view across a call that can grow memory.
//! - Inputs are borrowed only for the call. Outputs go into a caller range of exactly the stated size.
//! - Stateful kernels return a handle; `0` means no handle. A negative status means a stale handle or a bad range.
//! - The module imports nothing, and it does no work until the host calls an export.
#![cfg_attr(not(test), no_main)]
// The exports are a raw core-module ABI: the host cannot call an `unsafe fn` differently, and the module docs state the
// pointer contract that each export relies on.
#![allow(clippy::not_unsafe_ptr_arg_deref)]

use std::alloc::{Layout, alloc, dealloc};
use std::cell::RefCell;

use opfs_core::table::{State, Table};
use opfs_core::{Crc64, Sha256, crc32};

/// The protocol version that `src/native/wasm.ts` checks before it uses the module.
pub const ABI_VERSION: u32 = 1;
/// A call succeeded.
pub const OK: i32 = 0;
/// The handle names no open state of the right kind.
pub const STALE: i32 = -1;
/// A pointer and length do not describe memory the caller owns.
pub const RANGE: i32 = -2;

thread_local! {
    static STATES: RefCell<Table> = const { RefCell::new(Table::new()) };
}

/// Borrows `len` bytes at `ptr`, or returns `None` for a null pointer with a nonzero length.
fn input<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if len == 0 {
        return Some(&[]);
    }
    if ptr.is_null() {
        return None;
    }
    // SAFETY: the protocol requires `ptr..ptr+len` to be one live `opfs_alloc` range that the host does not
    // change during this call. The slice does not outlive the call.
    Some(unsafe { std::slice::from_raw_parts(ptr, len) })
}

/// Writes `bytes` to the caller range at `ptr`, which must hold exactly `bytes.len()` bytes.
fn output(ptr: *mut u8, bytes: &[u8]) -> i32 {
    if ptr.is_null() {
        return RANGE;
    }
    // SAFETY: the protocol requires `ptr` to start a live `opfs_alloc` range of at least `bytes.len()` bytes that
    // nothing else reads or writes during this call.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    OK
}

/// Runs `action` on the open state that `handle` names.
fn with_state(handle: u32, action: impl FnOnce(&mut State) -> i32) -> i32 {
    STATES.with_borrow_mut(|table| table.get(handle).map_or(STALE, action))
}

/// The protocol version.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_abi_version() -> u32 {
    ABI_VERSION
}

/// Allocates `len` bytes for the host to write. Returns `0` when `len` is `0` or the allocation fails.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_alloc(len: usize) -> *mut u8 {
    match Layout::array::<u8>(len) {
        // SAFETY: the layout has a nonzero size.
        Ok(layout) if len > 0 => unsafe { alloc(layout) },
        _ => std::ptr::null_mut(),
    }
}

/// Frees a range from [`opfs_alloc`]. `len` must be the length that was allocated.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::array::<u8>(len) {
        // SAFETY: the protocol requires `ptr` and `len` to come from one `opfs_alloc` call that was not freed.
        unsafe { dealloc(ptr, layout) };
    }
}

/// Advances a CRC-32 register over the bytes at `ptr`. A bad range returns the register unchanged.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_crc32(ptr: *const u8, len: usize, state: u32) -> u32 {
    input(ptr, len).map_or(state, |bytes| crc32(bytes, state))
}

/// Opens a CRC-64/XZ check. Returns its handle, or `0` when too many states are open.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_crc64_open() -> u32 {
    STATES.with_borrow_mut(|table| table.open(State::Crc64(Crc64::new())))
}

/// Opens a SHA-256 digest. Returns its handle, or `0` when too many states are open.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sha256_open() -> u32 {
    STATES.with_borrow_mut(|table| table.open(State::Sha256(Sha256::new())))
}

/// Adds the bytes at `ptr` to the state that `handle` names.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_update(handle: u32, ptr: *const u8, len: usize) -> i32 {
    let Some(bytes) = input(ptr, len) else { return RANGE };
    with_state(handle, |state| {
        match state {
            State::Crc64(check) => check.update(bytes),
            State::Sha256(digest) => digest.update(bytes),
        }
        OK
    })
}

/// Starts a new message on the state that `handle` names.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_reset(handle: u32) -> i32 {
    with_state(handle, |state| {
        match state {
            State::Crc64(check) => check.reset(),
            State::Sha256(digest) => digest.reset(),
        }
        OK
    })
}

/// Writes the state's result to `out`: 8 little-endian bytes for CRC-64, 32 bytes for SHA-256.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_finish(handle: u32, out: *mut u8) -> i32 {
    with_state(handle, |state| match state {
        State::Crc64(check) => output(out, &check.value().to_le_bytes()),
        State::Sha256(digest) => output(out, &digest.digest()),
    })
}

/// Closes the state that `handle` names. Closing twice returns [`STALE`].
#[unsafe(no_mangle)]
pub extern "C" fn opfs_close(handle: u32) -> i32 {
    if STATES.with_borrow_mut(|table| table.close(handle)) {
        OK
    } else {
        STALE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_exports_follow_the_protocol() {
        let data = b"123456789";
        assert_eq!(opfs_crc32(data.as_ptr(), data.len(), u32::MAX) ^ u32::MAX, 0xcbf4_3926);
        assert_eq!(opfs_crc32(std::ptr::null(), 4, 7), 7);
        let handle = opfs_crc64_open();
        assert_eq!(opfs_update(handle, data.as_ptr(), data.len()), OK);
        let mut out = [0u8; 8];
        assert_eq!(opfs_finish(handle, out.as_mut_ptr()), OK);
        assert_eq!(u64::from_le_bytes(out), 0x995d_c9bb_df19_39fa);
        assert_eq!(opfs_close(handle), OK);
        assert_eq!(opfs_close(handle), STALE);
        assert_eq!(opfs_update(handle, data.as_ptr(), data.len()), STALE);
        let ptr = opfs_alloc(16);
        assert!(!ptr.is_null());
        opfs_free(ptr, 16);
        assert!(opfs_alloc(0).is_null());
    }
}
