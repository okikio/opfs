//! The `@okikio/opfs` kernels behind a C ABI, for `Deno.dlopen`, `bun:ffi` and `node:ffi`.
//!
//! `src/native/ffi.ts` is the consumer. The protocol, version 1, matches the Wasm module's, except that the caller
//! owns every buffer: inputs are borrowed only for the call, and outputs go into a caller buffer of the stated size.
//! Stateful kernels return a handle from a generation-tagged table; `0` means no handle. A negative status means a
//! stale handle, a bad range ([`RANGE`]) or a Rust panic ([`PANIC`]). No panic crosses the C ABI.

// The exports are the C ABI: a foreign caller cannot call an `unsafe fn` differently, and the module docs state the
// pointer contract that each export relies on.
#![allow(clippy::not_unsafe_ptr_arg_deref)]

use std::panic::{UnwindSafe, catch_unwind};
use std::sync::Mutex;

use opfs_core::lz4::{XxHash32, decode_status, measure_status};
use opfs_core::table::{State, Table};
use opfs_core::{Crc64, Sha256, crc32};

/// The protocol version that `src/native/ffi.ts` checks before it uses the library.
pub const ABI_VERSION: u32 = 1;
/// A call succeeded.
pub const OK: i32 = 0;
/// The handle names no open state.
pub const STALE: i32 = -1;
/// A pointer and length do not describe caller memory.
pub const RANGE: i32 = -2;
/// The call panicked. The state it used is closed.
pub const PANIC: i32 = -3;

static STATES: Mutex<Table> = Mutex::new(Table::new());

/// Runs `action`, and turns a panic into [`PANIC`] so that no unwind crosses the C ABI.
fn guard(action: impl FnOnce() -> i32 + UnwindSafe) -> i32 {
    catch_unwind(action).unwrap_or(PANIC)
}

/// Borrows `len` bytes at `ptr`, or `None` for a null pointer with a nonzero length.
fn input<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if len == 0 {
        return Some(&[]);
    }
    if ptr.is_null() {
        return None;
    }
    // SAFETY: the protocol requires `ptr..ptr+len` to be readable caller memory that does not change during this
    // call. The slice does not outlive the call.
    Some(unsafe { std::slice::from_raw_parts(ptr, len) })
}

/// Runs `action` on the open state that `handle` names.
fn with_state(handle: u32, action: impl FnOnce(&mut State) -> i32) -> i32 {
    let mut table = STATES.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    table.get(handle).map_or(STALE, action)
}

/// The protocol version.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_abi_version() -> u32 {
    ABI_VERSION
}

/// Advances a CRC-32 register over the bytes at `ptr`. A bad range returns the register unchanged.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_crc32(ptr: *const u8, len: usize, state: u32) -> u32 {
    catch_unwind(|| input(ptr, len).map_or(state, |bytes| crc32(bytes, state))).unwrap_or(state)
}

/// Opens a state and returns its handle, or `0`.
fn open(state: State) -> u32 {
    catch_unwind(|| {
        STATES
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .open(state)
    })
    .unwrap_or(0)
}

/// Opens a CRC-64/XZ check. Returns its handle, or `0` when too many states are open.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_crc64_open() -> u32 {
    open(State::Crc64(Crc64::new()))
}

/// Opens a SHA-256 digest. Returns its handle, or `0` when too many states are open.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sha256_open() -> u32 {
    open(State::Sha256(Sha256::new()))
}

/// Adds the bytes at `ptr` to the state that `handle` names.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_update(handle: u32, ptr: *const u8, len: usize) -> i32 {
    let Some(bytes) = input(ptr, len) else { return RANGE };
    guard(|| {
        with_state(handle, |state| {
            match state {
                State::Crc64(check) => check.update(bytes),
                State::Sha256(digest) => digest.update(bytes),
                State::Xxh32(hash) => hash.update(bytes),
            }
            OK
        })
    })
}

/// Starts a new message on the state that `handle` names.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_reset(handle: u32) -> i32 {
    guard(|| {
        with_state(handle, |state| {
            match state {
                State::Crc64(check) => check.reset(),
                State::Sha256(digest) => digest.reset(),
                State::Xxh32(hash) => hash.reset(),
            }
            OK
        })
    })
}

/// Writes the result to `out`, which holds `capacity` bytes: 8 little-endian bytes for CRC-64, 32 for SHA-256.
/// Returns the number of bytes written, or [`RANGE`] when `capacity` is too small.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_finish(handle: u32, out: *mut u8, capacity: usize) -> i32 {
    guard(|| {
        with_state(handle, |state| {
            let bytes: &[u8] = match state {
                State::Crc64(check) => &check.value().to_le_bytes(),
                State::Sha256(digest) => &digest.digest(),
                State::Xxh32(hash) => &hash.digest().to_le_bytes(),
            };
            if out.is_null() || capacity < bytes.len() {
                return RANGE;
            }
            // SAFETY: the protocol requires `out..out+capacity` to be writable caller memory that nothing else
            // uses during this call, and `bytes.len() <= capacity`.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) };
            bytes.len() as i32
        })
    })
}

/// Opens an XXH32 hash with seed zero. Returns its handle, or `0` when too many states are open.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_xxh32_open() -> u32 {
    open(State::Xxh32(XxHash32::new()))
}

/// Measures one LZ4 block at `ptr` that follows `history` bytes of earlier output, without writing it. Returns the
/// decoded size, `opfs_core::lz4::ERROR_BASE - e` for block error `e`, [`RANGE`] or [`PANIC`].
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_measure(ptr: *const u8, len: usize, history: usize, maximum: usize) -> i32 {
    guard(|| input(ptr, len).map_or(RANGE, |block| measure_status(block, history, maximum)))
}

/// Decodes one LZ4 block at `ptr` into `out`, which holds exactly `out_len` bytes (the measured size). Matches may
/// read the `history_len` bytes at `history`. Returns [`OK`], [`RANGE`], [`PANIC`] or
/// `opfs_core::lz4::ERROR_BASE - e`.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_decode(
    ptr: *const u8,
    len: usize,
    history: *const u8,
    history_len: usize,
    out: *mut u8,
    out_len: usize,
) -> i32 {
    guard(|| {
        let (Some(block), Some(previous)) = (input(ptr, len), input(history, history_len)) else {
            return RANGE;
        };
        if out.is_null() && out_len > 0 {
            return RANGE;
        }
        let target: &mut [u8] = if out_len == 0 {
            &mut []
        } else {
            // SAFETY: the protocol requires `out..out+out_len` to be writable caller memory that nothing else uses
            // during this call, and distinct from the input ranges.
            unsafe { std::slice::from_raw_parts_mut(out, out_len) }
        };
        decode_status(block, previous, target)
    })
}

/// Closes the state that `handle` names. Closing twice returns [`STALE`].
#[unsafe(no_mangle)]
pub extern "C" fn opfs_close(handle: u32) -> i32 {
    guard(|| {
        if STATES
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .close(handle)
        {
            OK
        } else {
            STALE
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_exports_follow_the_protocol() {
        let data = b"abc";
        let handle = opfs_sha256_open();
        assert_eq!(opfs_update(handle, data.as_ptr(), data.len()), OK);
        let mut out = [0u8; 32];
        assert_eq!(opfs_finish(handle, out.as_mut_ptr(), 31), RANGE);
        assert_eq!(opfs_finish(handle, out.as_mut_ptr(), 32), 32);
        assert_eq!(out[..4], [0xba, 0x78, 0x16, 0xbf]);
        assert_eq!(opfs_close(handle), OK);
        assert_eq!(opfs_close(handle), STALE);
        assert_eq!(opfs_crc32(data.as_ptr(), 0, 9), 9);
        assert_eq!(opfs_update(handle, std::ptr::null(), 3), RANGE);
    }

    #[test]
    fn the_lz4_exports_decode_a_block_after_history_and_report_block_errors() {
        // One literal, then a match of 19 that starts 1 byte back, then five literals.
        let block = [0x1f, b'a', 1, 0, 0, 0x50, b'b', b'c', b'd', b'e', b'f'];
        let history = [b'x'; 3];
        assert_eq!(opfs_lz4_measure(block.as_ptr(), block.len(), history.len(), 64), 25);
        let mut out = [0u8; 25];
        let status = opfs_lz4_decode(block.as_ptr(), block.len(), history.as_ptr(), 3, out.as_mut_ptr(), 25);
        assert_eq!(status, OK);
        assert_eq!(&out[..20], &[b'a'; 20]);
        assert_eq!(&out[20..], b"bcdef");
        // Code 5: the offset reaches past the history.
        let far = [0x10, b'a', 9, 0, 0x10, b'b'];
        assert_eq!(
            opfs_lz4_measure(far.as_ptr(), far.len(), 0, 64),
            opfs_core::lz4::ERROR_BASE - 5
        );
        assert_eq!(
            opfs_lz4_decode(far.as_ptr(), far.len(), std::ptr::null(), 0, out.as_mut_ptr(), 25),
            opfs_core::lz4::ERROR_BASE - 5
        );
        assert_eq!(opfs_lz4_measure(std::ptr::null(), 4, 0, 64), RANGE);
        let handle = opfs_xxh32_open();
        assert_eq!(opfs_update(handle, b"abc".as_ptr(), 3), OK);
        assert_eq!(opfs_close(handle), OK);
    }
}
