//! The `@okikio/opfs` kernels behind a C ABI, for `Deno.dlopen`, `bun:ffi` and `node:ffi`.
//!
//! `src/native/ffi.ts` is the consumer. The protocol, version 1, matches the Wasm module's, except that the caller
//! owns every buffer: inputs are borrowed only for the call, and outputs go into a caller buffer of the stated size.
//! Stateful kernels return a handle from a generation-tagged table; `0` means no handle. A negative status means a
//! stale handle, a bad range ([`RANGE`]) or a Rust panic ([`PANIC`]). No panic crosses the C ABI.

// The exports are the C ABI: a foreign caller cannot call an `unsafe fn` differently, and the module docs state the
// pointer contract that each export relies on.
#![allow(clippy::not_unsafe_ptr_arg_deref)]

mod lzo;
mod xar;
pub use lzo::{opfs_lzo1x_read, opfs_lzo1x_write};
pub use xar::{opfs_xar_index, opfs_xar_read};

use std::panic::{AssertUnwindSafe, UnwindSafe, catch_unwind};
use std::sync::Mutex;

use opfs_core::bzip::{Bzip, NUMBERS};
use opfs_core::lz4::{XxHash32, decode_status, measure_status};
use opfs_core::lzma::{Lzma, NUMBERS as LZMA_NUMBERS};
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
    // The closure consumes the state. Only a successful insertion publishes its handle.
    catch_unwind(AssertUnwindSafe(|| {
        STATES
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .open(state)
    }))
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

/// Open a whole-member BZip2 reader. Close a nonzero handle with opfs_close.
/// # Safety
/// The limits pointer must address a live, immutable 64-byte limit record.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_bzip_stream_open(limits: *const u8) -> u32 {
    use opfs_core::bzip::binding::{LIMIT_BYTES, Streaming};
    let Some(bytes) = input(limits, LIMIT_BYTES) else {
        return 0;
    };
    match Streaming::new(bytes) {
        Ok(state) => open(State::BzipStream(Box::new(state))),
        Err(_) => 0,
    }
}

/// Decode a bounded BZip2 span. Negative statuses leave the output and receipt untouched.
/// # Safety
/// The source, destination and 72-byte receipt must be live disjoint ranges. Input is
/// immutable for the call. Source and destination may be null only with an empty span.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_bzip_stream_step(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    final_input: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::bzip::binding::{RECEIPT_BYTES, SPAN};
    if length as usize > SPAN
        || capacity as usize > SPAN
        || final_input > 1
        || (capacity != 0 && destination.is_null())
        || receipt.is_null()
    {
        return RANGE;
    }
    let Some(bytes) = input(source, length as usize) else {
        return RANGE;
    };
    let decode = |state: &mut State| {
        let State::BzipStream(stream) = state else {
            return STALE;
        };
        let (status, info, output) = match stream.step(bytes, capacity as usize, final_input != 0) {
            Ok(result) => result,
            Err(code) => return code,
        };
        // SAFETY: the caller guarantees both writable spans are disjoint and cover the published prefixes.
        unsafe {
            core::ptr::copy_nonoverlapping(info.as_ptr(), receipt, RECEIPT_BYTES);
            if !output.is_empty() {
                core::ptr::copy_nonoverlapping(output.as_ptr(), destination, output.len());
            }
        }
        status
    };
    guard(|| with_state(handle, decode))
}

/// Open a whole-member BZh1 writer. An unsupported limit record returns zero. Close a nonzero handle with opfs_close.
///
/// The record holds eight little-endian u64 words: maximum input bytes, maximum plaintext work bytes,
/// maximum encoded bytes, plaintext block size (65536), maximum blocks, workspace bytes including staging,
/// maximum steps, and maximum output bytes per call (at most 65536).
/// # Safety
/// The limits pointer must address a live, immutable 64-byte limit record.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_bzip_write_open(limits: *const u8) -> u32 {
    use opfs_core::bzip::binding::{LIMIT_BYTES, Writing};
    let Some(bytes) = input(limits, LIMIT_BYTES) else {
        return 0;
    };
    match Writing::new(bytes) {
        Ok(state) => open(State::BzipWriter(Box::new(state))),
        Err(_) => 0,
    }
}

/// Open a BZh1 cursor with one to four native lanes, using the normal writer-step and close functions.
/// # Safety
/// The limits pointer must address a live, immutable 64-byte limit record.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_bzip_write_threaded_open(limits: *const u8, workers: u32) -> u32 {
    use opfs_core::bzip::binding::{LIMIT_BYTES, Writing};
    let Some(bytes) = input(limits, LIMIT_BYTES) else {
        return 0;
    };
    match Writing::threaded(bytes, workers) {
        Ok(writer) => open(State::BzipThreadWriter(std::sync::Arc::new(Mutex::new(writer)))),
        Err(_) => 0,
    }
}

/// Encode a bounded BZh1 span. Negative statuses leave the output and receipt untouched.
///
/// A nonnegative status means input needed (0), output pending (1), complete (2), or yield (3).
/// Any successful status can carry output. Re-offer unconsumed input; once a span is marked
/// final, re-offer only its unconsumed suffix and keep the final flag set.
/// The receipt has nine little-endian u64 words: input consumed, output written, total input,
/// steps, workspace bytes, plaintext block size, completed blocks, total output, and peak threaded lanes.
/// The last word is zero for a writer opened with opfs_bzip_write_open.
/// # Safety
/// The source, destination and 72-byte receipt must be live disjoint ranges. Input is
/// immutable for the call. Source and destination may be null only with an empty span.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_bzip_write_step(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    final_input: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::bzip::binding::{RECEIPT_BYTES, SPAN};
    if length as usize > SPAN
        || capacity as usize > SPAN
        || final_input > 1
        || (capacity != 0 && destination.is_null())
        || receipt.is_null()
    {
        return RANGE;
    }
    let Some(bytes) = input(source, length as usize) else {
        return RANGE;
    };
    let publish = |result: Result<(i32, [u8; RECEIPT_BYTES], &[u8]), i32>| {
        let (status, info, output) = match result {
            Ok(result) => result,
            Err(code) => return code,
        };
        // SAFETY: the caller guarantees both writable spans are disjoint and cover the published prefixes.
        unsafe {
            core::ptr::copy_nonoverlapping(info.as_ptr(), receipt, RECEIPT_BYTES);
            if !output.is_empty() {
                core::ptr::copy_nonoverlapping(output.as_ptr(), destination, output.len());
            }
        }
        status
    };
    guard(|| {
        let mut table = STATES.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        match table.get(handle) {
            Some(State::BzipWriter(writer)) => publish(writer.step(bytes, capacity as usize, final_input != 0)),
            #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
            Some(State::BzipThreadWriter(writer)) => {
                let writer = std::sync::Arc::clone(writer);
                drop(table);
                let Ok(mut writer) = writer.lock() else {
                    return PANIC;
                };
                publish(writer.step(bytes, capacity as usize, final_input != 0))
            }
            _ => STALE,
        }
    })
}

/// Decode one complete BZip2 member with a bounded pool for native replay.
/// Returns 2 and publishes a receipt only after verified completion.
/// # Safety
/// Source, initialized destination, limits and receipt must be live disjoint ranges until the workers join.
/// The source and 64-byte limits record are immutable. The destination may be null only at zero capacity.
/// The receipt needs 72 writable bytes. Treat the destination as scratch on failure.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_bzip_read_parallel(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    limits: *const u8,
    workers: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::bzip::binding::{LIMIT_BYTES, RECEIPT_BYTES, parallel_limits, read_parallel};
    let Some(packed) = input(limits, LIMIT_BYTES) else {
        return RANGE;
    };
    let limits = match parallel_limits(packed, length as usize, capacity as usize, workers) {
        Ok(limits) => limits,
        Err(error) => return error,
    };
    // SAFETY: the ABI requires the caller's valid disjoint spans for the whole scoped operation.
    unsafe {
        with_parallel_spans::<RECEIPT_BYTES>(source, length, destination, capacity, receipt, |input, output| {
            read_parallel(input, output, limits, workers).map(|(info, _)| info)
        })
    }
}

/// Encode one complete BZh1 member with bounded native threads. A successful call returns 2.
/// The 64-byte limits use a fixed 65536-byte block size and a zero output span field.
/// The receipt contains input, output, plaintext work, steps, workspace, block size, blocks, zero, and peak lanes.
/// # Safety
/// Source, initialized destination, limits and the 72-byte receipt must remain live and disjoint until all threads join.
/// The source and limits are immutable. On failure treat the destination as scratch; the receipt is untouched.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_bzip_write_parallel(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    limits: *const u8,
    workers: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::bzip::binding::{LIMIT_BYTES, RECEIPT_BYTES, parallel_write_limits, write_parallel};
    let Some(packed) = input(limits, LIMIT_BYTES) else {
        return RANGE;
    };
    let limits = match parallel_write_limits(packed, length as usize, capacity as usize, workers) {
        Ok(limits) => limits,
        Err(error) => return error,
    };
    // SAFETY: the ABI requires the caller's valid disjoint spans for the whole scoped operation.
    unsafe {
        with_parallel_spans::<RECEIPT_BYTES>(source, length, destination, capacity, receipt, |input, output| {
            write_parallel(input, output, limits, workers).map(|(info, _)| info)
        })
    }
}

/// Opens a BZip2 block state for blocks of at most `block_bytes` (1..=900,000) transformed bytes. Returns its
/// handle, or `0` for a bad size or when too many states are open.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_bzip_open(block_bytes: u32) -> u32 {
    if block_bytes == 0 || block_bytes > 900_000 {
        return 0;
    }
    open(State::Bzip(Box::new(Bzip::new(block_bytes))))
}

/// Starts a block on the BZip2 state that `handle` names: the used byte values, the selectors, and `trees` tables
/// of `alphabet_len + 2` code lengths. Returns [`OK`], [`STALE`], or [`RANGE`] when the shapes disagree.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn opfs_bzip_start(
    handle: u32,
    alphabet: *const u8,
    alphabet_len: usize,
    selectors: *const u8,
    selectors_len: usize,
    lengths: *const u8,
    lengths_len: usize,
    trees: u32,
    origin: u32,
) -> i32 {
    let (Some(alphabet), Some(selectors), Some(lengths)) = (
        input(alphabet, alphabet_len),
        input(selectors, selectors_len),
        input(lengths, lengths_len),
    ) else {
        return RANGE;
    };
    guard(|| {
        with_state(handle, |state| match state {
            State::Bzip(bzip) => {
                if bzip.start(alphabet, selectors, lengths, trees as usize, origin) {
                    OK
                } else {
                    RANGE
                }
            }
            _ => STALE,
        })
    })
}

/// Runs BZip2 phase `op` (see `opfs_core::bzip::Bzip::call`) on the state that `handle` names. `window` holds the
/// packed bits from bit `bit` of its first byte, `out` the output range of an emit, and `numbers` nine floats in
/// host byte order. Returns the phase status, [`STALE`], or [`RANGE`].
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments, clippy::cast_possible_truncation)]
pub extern "C" fn opfs_bzip_run(
    handle: u32,
    op: u32,
    window: *const u8,
    window_len: usize,
    bit: u32,
    out: *mut u8,
    out_len: usize,
    numbers: *mut u8,
) -> i32 {
    let Some(window) = input(window, window_len) else {
        return RANGE;
    };
    if numbers.is_null() || (out.is_null() && out_len > 0) {
        return RANGE;
    }
    let target: &mut [u8] = if out_len == 0 {
        &mut []
    } else {
        // SAFETY: the protocol requires `out..out+out_len` to be writable caller memory that nothing else reads or
        // writes during this call, and distinct from `window`.
        unsafe { std::slice::from_raw_parts_mut(out, out_len) }
    };
    let mut raw = [0u8; NUMBERS * 8];
    // SAFETY: the protocol requires `numbers` to start NUMBERS * 8 caller bytes; they may be unaligned.
    unsafe { std::ptr::copy_nonoverlapping(numbers, raw.as_mut_ptr(), raw.len()) };
    let mut values = [0f64; NUMBERS];
    for (value, bytes) in values.iter_mut().zip(raw.chunks_exact(8)) {
        *value = f64::from_ne_bytes(bytes.try_into().unwrap_or([0; 8]));
    }
    let status = guard(std::panic::AssertUnwindSafe(|| {
        with_state(handle, |state| match state {
            State::Bzip(bzip) => bzip.call(op, window, bit.min(7) as u8, target, &mut values),
            _ => STALE,
        })
    }));
    for (value, bytes) in values.iter().zip(raw.chunks_exact_mut(8)) {
        bytes.copy_from_slice(&value.to_ne_bytes());
    }
    // SAFETY: as above; the range is writable.
    unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), numbers, raw.len()) };
    status
}

/// The largest LZMA dictionary a state accepts: the TypeScript decoder's 64 MiB ceiling.
const LZMA_DICTIONARY: u32 = 64 * 1024 * 1024;

/// Opens an LZMA state with a dictionary of `dictionary` bytes (1..=64 MiB). Returns its handle, or `0` for a bad
/// size, a failed allocation, or when too many states are open.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lzma_open(dictionary: u32) -> u32 {
    if dictionary == 0 || dictionary > LZMA_DICTIONARY {
        return 0;
    }
    match Lzma::new(dictionary as usize) {
        Some(state) => open(State::Lzma(Box::new(state))),
        None => 0,
    }
}

/// Runs LZMA operation `op` (see `opfs_core::lzma::Lzma::call`) on the state that `handle` names. `window` holds
/// the buffered packed bytes, `out` the unwritten rest of the output quantum, and `numbers` twenty floats in host
/// byte order. Returns the operation status, [`STALE`], or [`RANGE`].
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn opfs_lzma_call(
    handle: u32,
    op: u32,
    window: *const u8,
    window_len: usize,
    out: *mut u8,
    out_len: usize,
    numbers: *mut u8,
) -> i32 {
    let Some(window) = input(window, window_len) else {
        return RANGE;
    };
    if numbers.is_null() || (out.is_null() && out_len > 0) {
        return RANGE;
    }
    let target: &mut [u8] = if out_len == 0 {
        &mut []
    } else {
        // SAFETY: the protocol requires `out..out+out_len` to be writable caller memory that nothing else reads or
        // writes during this call, and distinct from `window`.
        unsafe { std::slice::from_raw_parts_mut(out, out_len) }
    };
    let mut raw = [0u8; LZMA_NUMBERS * 8];
    // SAFETY: the protocol requires `numbers` to start LZMA_NUMBERS * 8 caller bytes; they may be unaligned.
    unsafe { std::ptr::copy_nonoverlapping(numbers, raw.as_mut_ptr(), raw.len()) };
    let mut values = [0f64; LZMA_NUMBERS];
    for (value, bytes) in values.iter_mut().zip(raw.chunks_exact(8)) {
        *value = f64::from_ne_bytes(bytes.try_into().unwrap_or([0; 8]));
    }
    let status = guard(std::panic::AssertUnwindSafe(|| {
        with_state(handle, |state| match state {
            State::Lzma(lzma) => lzma.call(op, window, target, &mut values),
            _ => STALE,
        })
    }));
    for (value, bytes) in values.iter().zip(raw.chunks_exact_mut(8)) {
        bytes.copy_from_slice(&value.to_ne_bytes());
    }
    // SAFETY: as above; the range is writable.
    unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), numbers, raw.len()) };
    status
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
                _ => {
                    return STALE;
                }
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
                _ => {
                    return STALE;
                }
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
                _ => {
                    return STALE;
                }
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

/// Open a modern single-frame LZ4 reader. Close a nonzero handle with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_frame_open(input: u32, decoded: u32, block_bytes: u32, blocks: u32) -> u32 {
    match opfs_core::lz4::binding::StreamingFrame::new(input, decoded, block_bytes, blocks) {
        Ok(state) => open(State::Lz4Frame(Box::new(state))),
        Err(_) => 0,
    }
}

/// Open a legacy single-frame reader. Use the regular LZ4 frame step, offer, and close functions.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_legacy_frame_open(input: u32, decoded: u32, block_bytes: u32, blocks: u32) -> u32 {
    match opfs_core::lz4::binding::StreamingFrame::new_legacy(input, decoded, block_bytes, blocks) {
        Ok(state) => open(State::Lz4Frame(Box::new(state))),
        Err(_) => 0,
    }
}

/// Advance one bounded LZ4 frame span. Negative statuses leave both destination spans untouched.
/// # Safety
/// The immutable source, writable destination and writable 32-byte receipt must be valid disjoint ranges.
/// The source can be null at zero length, and the destination can be null at zero capacity.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_frame_step(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    final_input: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::lz4::binding::{QUANTUM, RECEIPT_BYTES};
    if length as usize > QUANTUM
        || capacity as usize > QUANTUM
        || final_input > 1
        || (capacity != 0 && destination.is_null())
        || receipt.is_null()
    {
        return RANGE;
    }
    let Some(bytes) = input(source, length as usize) else {
        return RANGE;
    };
    guard(|| {
        with_state(handle, |state| {
            let State::Lz4Frame(frame) = state else {
                return STALE;
            };
            let (status, info, output) = match frame.step(bytes, capacity, final_input != 0) {
                Ok(result) => result,
                Err(code) => return code,
            };
            // SAFETY: the ABI requires an exclusive receipt and a disjoint destination of the stated size.
            unsafe {
                core::ptr::copy_nonoverlapping(info.as_ptr(), receipt, RECEIPT_BYTES);
                if !output.is_empty() {
                    core::ptr::copy_nonoverlapping(output.as_ptr(), destination, output.len());
                }
            }
            status
        })
    })
}

/// Run a governed LZ4 frame step. Status 3 asks for exactly the decoded extent in the last
/// receipt word. Supply u32::MAX when no grant is offered. Negative statuses leave both spans untouched.
/// # Safety
/// The immutable source, writable destination and writable 36-byte receipt must be valid disjoint ranges.
/// The source can be null at zero length, and the destination can be null at zero capacity.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_frame_offer(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    final_input: u32,
    grant: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::lz4::binding::{OFFER_BYTES, QUANTUM};
    if length as usize > QUANTUM
        || capacity as usize > QUANTUM
        || final_input > 1
        || (capacity != 0 && destination.is_null())
        || receipt.is_null()
    {
        return RANGE;
    }
    let Some(bytes) = input(source, length as usize) else {
        return RANGE;
    };
    guard(|| {
        with_state(handle, |state| {
            let State::Lz4Frame(frame) = state else {
                return STALE;
            };
            let (status, info, output) =
                match frame.offer(bytes, capacity, final_input != 0, (grant != u32::MAX).then_some(grant)) {
                    Ok(result) => result,
                    Err(code) => return code,
                };
            // SAFETY: the ABI requires an exclusive receipt and a disjoint destination of the stated size.
            unsafe {
                core::ptr::copy_nonoverlapping(info.as_ptr(), receipt, OFFER_BYTES);
                if !output.is_empty() {
                    core::ptr::copy_nonoverlapping(output.as_ptr(), destination, output.len());
                }
            }
            status
        })
    })
}

/// Control external LZ4 history for a frame or sequence handle.
/// Operation 0 enables requests before the first offer. Operation 1 answers without a
/// preset. Operation 2 copies a preset, including an explicitly empty one. A status 4 or 5
/// offer must be answered before re-offering the unconsumed input. Status 5 places the
/// requested ID in the final receipt word. Status 4 requests an out-of-band dictionary.
/// # Safety
/// For operation 2, source must be readable and immutable for length bytes during the call.
/// Length is at most 64 KiB. Null is permitted at zero length. Operations 0 and 1 take no bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_dictionary(handle: u32, operation: u32, source: *const u8, length: u32) -> i32 {
    let selection = match operation {
        0 if length == 0 => None,
        1 if length == 0 => Some(None),
        2 if length <= 65_536 => {
            let Some(bytes) = input(source, length as usize) else {
                return RANGE;
            };
            Some(Some(bytes))
        }
        _ => return RANGE,
    };
    guard(|| with_state(handle, |state| state.lz4_dictionary(selection)))
}

/// Open a reader for modern and skippable LZ4 members. Close a nonzero handle with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_sequence_open(input: u32, decoded: u32, block_bytes: u32, blocks: u32, frames: u32) -> u32 {
    match opfs_core::lz4::binding::StreamingSequence::new(input, decoded, block_bytes, blocks, frames) {
        Ok(state) => open(State::Lz4Sequence(Box::new(state))),
        Err(_) => 0,
    }
}

/// Open a reader for modern, skippable and legacy LZ4 members. Close a nonzero handle with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_mixed_sequence_open(
    input: u32,
    decoded: u32,
    block_bytes: u32,
    blocks: u32,
    frames: u32,
) -> u32 {
    match opfs_core::lz4::binding::StreamingSequence::new_mixed(input, decoded, block_bytes, blocks, frames) {
        Ok(state) => open(State::Lz4Sequence(Box::new(state))),
        Err(_) => 0,
    }
}

/// Run a governed LZ4 sequence step. Status 3 asks for exactly the decoded extent in
/// receipt word 9 (zero-based). Supply u32::MAX when no grant is offered. Negative statuses leave both spans untouched.
/// # Safety
/// The immutable source, writable destination and writable 40-byte receipt must be valid disjoint ranges.
/// The source can be null at zero length, and the destination can be null at zero capacity.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_sequence_offer(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    final_input: u32,
    grant: u32,
    receipt: *mut u8,
) -> i32 {
    // SAFETY: the caller provides the spans and the receipt size required by this entry point.
    unsafe {
        lz4_sequence_offer(
            handle,
            (source, destination, receipt),
            length,
            capacity,
            final_input,
            grant,
            false,
        )
    }
}

/// Run a governed LZ4 sequence step. Status 3 asks for exactly the decoded extent in
/// receipt word 9 (zero-based). Supply u32::MAX when no grant is offered. Negative statuses leave both spans untouched.
/// # Safety
/// The immutable source, writable destination and writable 44-byte receipt must be valid disjoint ranges.
/// The source can be null at zero length, and the destination can be null at zero capacity.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_mixed_sequence_offer(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    final_input: u32,
    grant: u32,
    receipt: *mut u8,
) -> i32 {
    // SAFETY: the caller provides the spans and the receipt size required by this entry point.
    unsafe {
        lz4_sequence_offer(
            handle,
            (source, destination, receipt),
            length,
            capacity,
            final_input,
            grant,
            true,
        )
    }
}

/// Write only the receipt extent fixed by the caller's entry point after checking the handle's profile.
unsafe fn lz4_sequence_offer(
    handle: u32,
    spans: (*const u8, *mut u8, *mut u8),
    length: u32,
    capacity: u32,
    final_input: u32,
    grant: u32,
    mixed: bool,
) -> i32 {
    use opfs_core::lz4::binding::{MIXED_SEQUENCE_OFFER_BYTES, QUANTUM, SEQUENCE_OFFER_BYTES};
    let (source, destination, receipt) = spans;
    let receipt_bytes = if mixed {
        MIXED_SEQUENCE_OFFER_BYTES
    } else {
        SEQUENCE_OFFER_BYTES
    };
    if length as usize > QUANTUM
        || capacity as usize > QUANTUM
        || final_input > 1
        || (capacity != 0 && destination.is_null())
        || receipt.is_null()
    {
        return RANGE;
    }
    let Some(bytes) = input(source, length as usize) else {
        return RANGE;
    };
    guard(|| {
        with_state(handle, |state| {
            let State::Lz4Sequence(sequence) = state else {
                return STALE;
            };
            if sequence.is_mixed() != mixed {
                return RANGE;
            }
            let (status, info, output) = match sequence.offer_extended(
                bytes,
                capacity,
                final_input != 0,
                (grant != u32::MAX).then_some(grant),
            ) {
                Ok(result) => result,
                Err(code) => return code,
            };
            // SAFETY: the ABI requires an exclusive receipt and a disjoint destination of the stated size.
            unsafe {
                core::ptr::copy_nonoverlapping(info.as_ptr(), receipt, receipt_bytes);
                if !output.is_empty() {
                    core::ptr::copy_nonoverlapping(output.as_ptr(), destination, output.len());
                }
            }
            status
        })
    })
}

/// Open a legacy writer. Use the regular LZ4 writer step and close functions.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_legacy_write_open(input: u32, output: u32, blocks: u32) -> u32 {
    match opfs_core::lz4::binding::StreamingEncoder::new_legacy(input, output, blocks) {
        Ok(state) => open(State::Lz4Writer(Box::new(state))),
        Err(_) => 0,
    }
}

/// Open an independent modern LZ4 writer. Close a nonzero handle with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_write_open(
    input: u32,
    output: u32,
    block_bytes: u32,
    blocks: u32,
    flags: u32,
    size: u32,
) -> u32 {
    match opfs_core::lz4::binding::StreamingEncoder::new(input, output, block_bytes, blocks, flags, size) {
        Ok(state) => open(State::Lz4Writer(Box::new(state))),
        Err(_) => 0,
    }
}

/// Open a threaded modern LZ4 writer. Use the standard writer-step and close functions.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_write_threaded_open(
    input: u32,
    output: u32,
    block_bytes: u32,
    blocks: u32,
    flags: u32,
    size: u32,
    workers: u32,
) -> u32 {
    match opfs_core::lz4::binding::StreamingParallelEncoder::new(
        input,
        output,
        block_bytes,
        blocks,
        flags,
        size,
        workers,
    ) {
        Ok(writer) => open(State::Lz4ParallelWriter(std::sync::Arc::new(Mutex::new(writer)))),
        Err(_) => 0,
    }
}

/// Open an independent LZ4 writer with external history. Bit 4 flags a present Dict-ID, including zero.
/// Use zero workers for a serial writer, or one to four for a thread-enabled build.
/// Use the normal writer-step and close functions. Zero indicates an invalid request or failed allocation.
/// # Safety
/// The preset range must be valid immutable input for this call, at most 64 KiB. Null is valid at zero
/// length. The writer copies the preset and does not retain this pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_write_dictionary_open(
    source: u32,
    output: u32,
    block_bytes: u32,
    blocks: u32,
    flags: u32,
    size: u32,
    id: u32,
    preset: *const u8,
    length: u32,
    workers: u32,
) -> u32 {
    use opfs_core::lz4::binding::{QUANTUM, StreamingEncoder, writer_dictionary};
    if length as usize > QUANTUM {
        return 0;
    }
    let Some(bytes) = input(preset, length as usize) else {
        return 0;
    };
    let Ok((flags, dictionary)) = writer_dictionary(flags, id, bytes) else {
        return 0;
    };

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    if workers != 0 {
        return match opfs_core::lz4::binding::StreamingParallelEncoder::with_dictionary(
            source,
            output,
            block_bytes,
            blocks,
            flags,
            size,
            workers,
            dictionary,
        ) {
            Ok(writer) => open(State::Lz4ParallelWriter(std::sync::Arc::new(Mutex::new(writer)))),
            Err(_) => 0,
        };
    }

    if workers != 0 {
        return 0;
    }
    match StreamingEncoder::with_dictionary(source, output, block_bytes, blocks, flags, size, dictionary) {
        Ok(writer) => open(State::Lz4Writer(Box::new(writer))),
        Err(_) => 0,
    }
}

/// Run one writer step. Negative statuses leave both writable ranges untouched.
/// # Safety
/// The immutable source, writable destination and writable 24-byte receipt must be valid disjoint ranges.
/// The source can be null at zero length, and the destination can be null at zero capacity.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_write_step(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    final_input: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::lz4::binding::{QUANTUM, WRITE_RECEIPT_BYTES};
    if length as usize > QUANTUM
        || capacity as usize > QUANTUM
        || final_input > 1
        || (capacity != 0 && destination.is_null())
        || receipt.is_null()
    {
        return RANGE;
    }
    let Some(bytes) = input(source, length as usize) else {
        return RANGE;
    };
    let publish = |result: Result<(i32, [u8; WRITE_RECEIPT_BYTES], &[u8]), i32>| match result {
        Ok((status, info, output)) => {
            // SAFETY: the ABI requires an exclusive receipt and a disjoint destination of the stated size.
            unsafe {
                core::ptr::copy_nonoverlapping(info.as_ptr(), receipt, WRITE_RECEIPT_BYTES);
                if !output.is_empty() {
                    core::ptr::copy_nonoverlapping(output.as_ptr(), destination, output.len());
                }
            }
            status
        }
        Err(code) => code,
    };
    guard(|| {
        let mut table = STATES.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        match table.get(handle) {
            Some(State::Lz4Writer(writer)) => publish(writer.step(bytes, capacity, final_input != 0)),
            #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
            Some(State::Lz4ParallelWriter(writer)) => {
                // Hold this state alive and release the registry before running or joining its workers.
                let writer = std::sync::Arc::clone(writer);
                drop(table);
                let Ok(mut writer) = writer.lock() else { return PANIC };
                publish(writer.step(bytes, capacity, final_input != 0))
            }
            _ => STALE,
        }
    })
}

/// Decode one complete LZ4 frame with one to four workers. Returns 2 and writes the
/// receipt only on verified completion. Treat the destination as scratch on failure.
/// # Safety
/// Valid, disjoint source, destination and 32-byte receipt ranges must remain live until all
/// workers join. The source must remain immutable. A zero-length source or output may be null.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_frame_read_parallel(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    block_bytes: u32,
    blocks: u32,
    workers: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::lz4::binding::{RECEIPT_BYTES, read_parallel};
    // SAFETY: the caller provides the documented live and disjoint ranges.
    unsafe {
        with_parallel_spans::<RECEIPT_BYTES>(source, length, destination, capacity, receipt, |input, output| {
            read_parallel(input, output, block_bytes, blocks, workers).map(|(info, _)| info)
        })
    }
}

/// Decode one complete legacy LZ4 frame. Returns 2 and a 32-byte receipt only on success.
/// # Safety
/// Uses the same range and ownership contract as [opfs_lz4_frame_read_parallel].
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_legacy_frame_read_parallel(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    block_bytes: u32,
    blocks: u32,
    workers: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::lz4::binding::{RECEIPT_BYTES, read_legacy_parallel};
    // SAFETY: the caller provides the documented live and disjoint ranges.
    unsafe {
        with_parallel_spans::<RECEIPT_BYTES>(source, length, destination, capacity, receipt, |input, output| {
            read_legacy_parallel(input, output, block_bytes, blocks, workers).map(|(info, _)| info)
        })
    }
}

/// Encode one complete legacy LZ4 frame. Returns 2 and a 24-byte receipt only on success.
/// # Safety
/// Uses the same range and ownership contract as [opfs_lz4_frame_write_parallel].
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_legacy_frame_write_parallel(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    blocks: u32,
    workers: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::lz4::binding::{WRITE_RECEIPT_BYTES, write_legacy_parallel};
    // SAFETY: the caller provides the documented live and disjoint ranges.
    unsafe {
        with_parallel_spans::<WRITE_RECEIPT_BYTES>(source, length, destination, capacity, receipt, |input, output| {
            write_legacy_parallel(input, output, blocks, workers).map(|(info, _)| info)
        })
    }
}

/// Borrow the foreign spans until the operation and its scoped workers return.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
unsafe fn with_parallel_spans<const RECEIPT: usize>(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    receipt: *mut u8,
    operation: impl FnOnce(&[u8], &mut [u8]) -> Result<[u8; RECEIPT], i32> + UnwindSafe,
) -> i32 {
    if length as usize > isize::MAX as usize
        || capacity as usize > isize::MAX as usize
        || (capacity != 0 && destination.is_null())
        || receipt.is_null()
    {
        return RANGE;
    }
    guard(|| {
        let Some(bytes) = input(source, length as usize) else {
            return RANGE;
        };
        // SAFETY: nonempty destination is an exclusive caller range until the scoped workers join.
        let output = if capacity == 0 {
            &mut []
        } else {
            unsafe { std::slice::from_raw_parts_mut(destination, capacity as usize) }
        };
        match operation(bytes, output) {
            Ok(info) => {
                // SAFETY: the receipt is a distinct destination of the fixed ABI width.
                unsafe { core::ptr::copy_nonoverlapping(info.as_ptr(), receipt, RECEIPT) };
                2
            }
            Err(code) => code,
        }
    })
}

/// Write one complete LZ4 frame with one to four workers. Returns 2 and writes the
/// 24-byte writer receipt only on success. The destination is scratch on failure.
/// # Safety
/// Source and destination must point to initialized, live, disjoint ranges of the stated extent.
/// Nothing may mutate the source or access the destination while the workers use them. A span
/// of length zero may be null. The 24-byte writable receipt must be live and disjoint from both.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_frame_write_parallel(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    block_bytes: u32,
    blocks: u32,
    flags: u32,
    size: u32,
    workers: u32,
    receipt: *mut u8,
) -> i32 {
    if flags & 16 != 0 {
        return RANGE;
    }
    // SAFETY: forwarding the documented spans and an empty preset.
    unsafe {
        opfs_lz4_frame_write_dictionary_parallel(
            source,
            length,
            destination,
            capacity,
            block_bytes,
            blocks,
            flags,
            size,
            workers,
            0,
            core::ptr::null(),
            0,
            receipt,
        )
    }
}

/// Write one complete LZ4 frame with a borrowed preset of at most 64 KiB. Flag bit 4
/// includes the dictionary ID in the frame. Returns 2 and writes the receipt only on success.
///
/// # Safety
/// The source, destination and receipt follow [opfs_lz4_frame_write_parallel]. The preset
/// must stay readable until the call returns, and must be disjoint from both writable ranges.
/// A null preset pointer is allowed only for a zero-length preset.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_frame_write_dictionary_parallel(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    block_bytes: u32,
    blocks: u32,
    flags: u32,
    size: u32,
    workers: u32,
    id: u32,
    preset: *const u8,
    preset_length: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::lz4::binding::{WRITE_RECEIPT_BYTES, write_parallel_with_dictionary};
    if length as usize > isize::MAX as usize
        || capacity as usize > isize::MAX as usize
        || preset_length > 65536
        || (capacity != 0 && destination.is_null())
        || receipt.is_null()
    {
        return RANGE;
    }
    guard(|| {
        let (Some(bytes), Some(dictionary)) = (input(source, length as usize), input(preset, preset_length as usize))
        else {
            return RANGE;
        };
        let output = if capacity == 0 {
            &mut []
        } else {
            // SAFETY: the caller owns an exclusive initialized range and keeps it live until all workers join.
            unsafe { std::slice::from_raw_parts_mut(destination, capacity as usize) }
        };
        match write_parallel_with_dictionary(bytes, output, block_bytes, blocks, flags, size, workers, id, dictionary) {
            Ok((info, _)) => {
                // SAFETY: the caller owns an independent writable receipt of exactly the ABI extent.
                unsafe { core::ptr::copy_nonoverlapping(info.as_ptr(), receipt, WRITE_RECEIPT_BYTES) };
                2
            }
            Err(code) => code,
        }
    })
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

/// Returns 1 if this artifact uses SIMD to inspect XZ padding.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_xz_simd() -> u32 {
    u32::from(opfs_core::xz::padding_simd())
}

/// Reads a verified range from a buffered XZ stream into caller-owned memory.
///
/// The output is written only on success.
///
/// # Safety
///
/// The source must be readable and immutable for the call. The destination
/// must be writable and exclusively owned for the call. Both ranges must
/// be valid for their declared lengths.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xz_read(
    source: *const u8,
    source_len: usize,
    offset: u64,
    destination: *mut u8,
    length: usize,
) -> i32 {
    guard(|| {
        if source_len > opfs_core::xz::MAX_INPUT || length > opfs_core::xz::MAX_OUTPUT {
            return opfs_core::xz::Error::Budget as i32;
        }
        let Some(source) = input(source, source_len) else {
            return RANGE;
        };
        if length != 0 && destination.is_null() {
            return RANGE;
        }
        let bytes = match opfs_core::xz::read_range(source, offset, length) {
            Ok(bytes) => bytes,
            Err(error) => return error as i32,
        };
        if length != 0 {
            // SAFETY: the caller grants a valid writable range of length bytes.
            // The private Vec remains live and disjoint from caller memory.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), destination, length) };
        }
        OK
    })
}

/// Decode one Lzip member into the exact destination extent.
///
/// Returns zero on success. Any error preserves the destination. A zero-length
/// region may use a null pointer. The input is borrowed only for this call.
/// # Safety
/// The nonempty regions must be valid and disjoint. The caller keeps the
/// input immutable and grants exclusive access to the destination.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lzip_member(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    length: u32,
) -> i32 {
    guard(|| {
        use opfs_core::lzip::binding;
        if source_len > binding::MAX_BYTES || length as usize > binding::MAX_BYTES {
            return binding::LIMIT;
        }
        let (Some(source), false) = (input(source, source_len), length != 0 && destination.is_null()) else {
            return binding::RANGE;
        };
        let bytes = match binding::read(source, length) {
            Ok(bytes) => bytes,
            Err(error) => return error,
        };
        if !bytes.is_empty() {
            // SAFETY: verified output is private staging, and the caller owns the exact destination.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), destination, bytes.len()) };
        }
        OK
    })
}

/// Write one complete Lzip member and return its byte length.
///
/// The input may be at most 8 MiB and the destination capacity at most 64 MiB.
/// Empty input is valid. A zero-length region may use a null pointer.
/// Negative statuses leave the destination untouched, as does the unused suffix on success.
///
/// # Safety
/// The nonempty regions must be valid and disjoint. The caller keeps the
/// input immutable and grants exclusive access to the destination for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lzip_write_member(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: u32,
) -> i32 {
    guard(|| {
        use opfs_core::lzip::{MAX_MEMBER_INPUT, binding};
        if source_len > MAX_MEMBER_INPUT || capacity as usize > binding::MAX_BYTES {
            return binding::LIMIT;
        }
        let (Some(source), false) = (input(source, source_len), capacity != 0 && destination.is_null()) else {
            return binding::RANGE;
        };
        let bytes = match binding::write(source, capacity) {
            Ok(bytes) => bytes,
            Err(error) => return error,
        };
        // SAFETY: a complete member fits in the caller's exclusive destination.
        // The private staging allocation remains live and disjoint during the copy.
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), destination, bytes.len()) };
        bytes.len() as i32
    })
}

/// Encode a complete Lzip archive in member order using up to four native lanes.
///
/// Returns the exact output length on success, leaving the remaining suffix
/// untouched. A negative status preserves the entire destination. Empty input
/// produces a valid empty member.
///
/// # Safety
/// The nonempty regions must be valid and disjoint. The caller keeps input
/// immutable and grants exclusive access to the destination until the call returns.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lzip_write_parallel(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: u32,
    member_bytes: u32,
    workers: u32,
) -> i32 {
    guard(|| {
        use opfs_core::lzip::binding;
        if source_len > binding::MAX_BYTES || capacity as usize > binding::MAX_BYTES {
            return binding::LIMIT;
        }
        let (Some(source), false) = (input(source, source_len), capacity != 0 && destination.is_null()) else {
            return binding::RANGE;
        };
        let archive = match binding::write_parallel(source, capacity, member_bytes, workers) {
            Ok(archive) => archive,
            Err(status) => return status,
        };
        // SAFETY: staged output fits the caller's disjoint exclusive destination.
        unsafe { std::ptr::copy_nonoverlapping(archive.as_ptr(), destination, archive.len()) };
        archive.len() as i32
    })
}

/// Verify one stored or compressed Snappy chunk body before writing its exact decoded width.
///
/// A chunk body starts with the masked CRC32C and excludes the four-byte frame header.
/// Returns zero on success. Any error preserves the destination.
///
/// # Safety
/// All nonempty pointers describe live, disjoint regions of the stated width.
/// The source stays immutable and the caller grants exclusive access to the destination for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_snappy_chunk(
    kind: u32,
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    length: u32,
) -> i32 {
    guard(|| {
        use opfs_core::snappy::{CHUNK_BYTES, binding};
        if source_len > binding::MAX_INPUT || length as usize > CHUNK_BYTES {
            return binding::LIMIT;
        }
        let (Some(source), false) = (input(source, source_len), length != 0 && destination.is_null()) else {
            return RANGE;
        };
        let decoded = match binding::read(kind, source, length) {
            Ok(decoded) => decoded,
            Err(error) => return error,
        };
        if length != 0 {
            // SAFETY: the caller owns this destination, disjoint from the private verified buffer.
            unsafe { std::ptr::copy_nonoverlapping(decoded.as_ptr(), destination, decoded.len()) };
        }
        OK
    })
}

/// Write one Snappy packet, excluding the stream identifier. Returns the number of bytes written.
/// Failure preserves the destination.
///
/// # Safety
/// Nonempty pointers describe live, disjoint regions of the given widths. The input is immutable for the call,
/// and the caller owns exclusive access to the destination.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_snappy_write_chunk(
    strategy: u32,
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: u32,
) -> i32 {
    guard(|| {
        use opfs_core::snappy::{CHUNK_BYTES, binding};
        if source_len > CHUNK_BYTES || capacity as usize > binding::MAX_PACKET {
            return binding::LIMIT;
        }
        let (Some(source), false) = (input(source, source_len), capacity != 0 && destination.is_null()) else {
            return RANGE;
        };
        let packet = match binding::write(strategy, source, capacity) {
            Ok(packet) => packet,
            Err(error) => return error,
        };
        // SAFETY: the packet is private staging and the destination has room for every returned byte.
        unsafe { std::ptr::copy_nonoverlapping(packet.as_ptr(), destination, packet.len()) };
        packet.len() as i32
    })
}

/// Verify a complete buffered Snappy frame using up to four native lanes.
///
/// Returns the decoded byte count on success. Errors preserve the destination.
///
/// # Safety
/// All nonempty pointers describe live, disjoint regions of the stated width. The caller owns the input
/// and output throughout the call. The function joins all native lanes before returning.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_snappy_read_parallel(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: u32,
    chunks: u32,
    workers: u32,
) -> i32 {
    guard(|| {
        use opfs_core::snappy::binding;
        if source_len > binding::MAX_FRAME || capacity as usize > binding::MAX_FRAME {
            return binding::LIMIT;
        }
        let (Some(source), false) = (input(source, source_len), capacity != 0 && destination.is_null()) else {
            return RANGE;
        };
        let decoded = match binding::read_parallel(source, capacity, chunks, workers) {
            Ok(decoded) => decoded,
            Err(error) => return error,
        };
        if !decoded.is_empty() {
            // SAFETY: the caller owns the destination, which is disjoint from the verified staging buffer.
            unsafe { std::ptr::copy_nonoverlapping(decoded.as_ptr(), destination, decoded.len()) };
        }
        decoded.len() as i32
    })
}

/// Write one complete Snappy frame using scoped native lanes. Returns the written extent.
/// Failure preserves the destination.
///
/// # Safety
/// Nonempty pointers describe live, disjoint regions of the given widths. The source is immutable for the call
/// and the destination is exclusively owned until all scoped lanes are joined.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_snappy_write_parallel(
    strategy: u32,
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: u32,
    chunks: u32,
    workers: u32,
) -> i32 {
    guard(|| {
        use opfs_core::snappy::binding;
        if source_len > binding::MAX_FRAME || capacity as usize > binding::MAX_FRAME {
            return binding::LIMIT;
        }
        let (Some(source), false) = (input(source, source_len), capacity != 0 && destination.is_null()) else {
            return RANGE;
        };
        let frame = match binding::write_parallel(strategy, source, capacity, chunks, workers) {
            Ok(frame) => frame,
            Err(error) => return error,
        };
        // SAFETY: successful admission proves the separate destination holds the complete staged frame.
        unsafe { std::ptr::copy_nonoverlapping(frame.as_ptr(), destination, frame.len()) };
        frame.len() as i32
    })
}

/// Reads an exact verified BinHex fork range into caller-owned memory.
///
/// Nonnegative results follow `opfs_core::binhex::binding::status`. Errors leave
/// the destination untouched.
///
/// # Safety
/// Both nonempty regions must be valid for the given lengths. The input is
/// immutable for the call and the destination is exclusively owned.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_binhex_read(
    source: *const u8,
    source_len: usize,
    offset: u32,
    flags: u32,
    destination: *mut u8,
    length: u32,
) -> i32 {
    guard(|| {
        use opfs_core::binhex::binding;
        if source_len > binding::MAX_INPUT || u64::from(length) > binding::MAX_OUTPUT as u64 {
            return -2;
        }
        let Some(source) = input(source, source_len) else {
            return -1;
        };
        if length != 0 && destination.is_null() {
            return -1;
        }
        let (bytes, receipt) = match binding::read(source, offset, length, flags) {
            Ok(selection) => selection,
            Err(error) => return error,
        };
        if length != 0 {
            // SAFETY: the caller grants the destination region. The private selection is disjoint.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), destination, length as usize) };
        }
        binding::status(&receipt)
    })
}

/// Returns the decoder-only selector for concatenated gzip supported by this binary.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_deflate_gzip_members() -> u32 {
    opfs_core::deflate::binding::GZIP_MEMBERS
}

/// Opens a bounded DEFLATE stream. Close a nonzero handle with `opfs_close`. Format 3 reads a gzip member sequence.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_deflate_open(format: u32, input: u32, output: u32, blocks: u32) -> u32 {
    match opfs_core::deflate::binding::Streaming::new(format, input, output, blocks) {
        Ok(state) => open(State::Deflate(Box::new(state))),
        Err(_) => 0,
    }
}

/// Opens a zlib decoder using the full dictionary's Adler-32 and its last 32 KiB at most.
/// Close a nonzero handle with `opfs_close`.
///
/// # Safety
/// The suffix must be readable and immutable for the call. It must match the full dictionary behind `id`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_zlib_dictionary_open(
    id: u32,
    suffix: *const u8,
    length: u32,
    source: u32,
    output: u32,
    blocks: u32,
) -> u32 {
    if length > 32768 {
        return 0;
    }
    let Some(bytes) = input(suffix, length as usize) else {
        return 0;
    };
    match opfs_core::deflate::binding::Streaming::zlib_dictionary(id, bytes, source, output, blocks) {
        Ok(state) => open(State::Deflate(Box::new(state))),
        Err(_) => 0,
    }
}

/// Opens a fixed zlib encoder using the full dictionary's Adler-32 and its last 32 KiB at most.
/// Close a nonzero handle with `opfs_close`.
///
/// # Safety
/// The suffix must be readable and immutable for the call. It must match the full dictionary behind `id`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_zlib_dictionary_write_open(
    id: u32,
    suffix: *const u8,
    length: u32,
    source: u32,
    output: u32,
    blocks: u32,
) -> u32 {
    if length > 32768 {
        return 0;
    }
    let Some(bytes) = input(suffix, length as usize) else {
        return 0;
    };
    match opfs_core::deflate::binding::StreamingWriter::zlib_dictionary(id, bytes, source, output, blocks) {
        Ok(state) => open(State::DeflateWriter(Box::new(state))),
        Err(_) => 0,
    }
}

/// Opens a bounded stored encoder. Advance it with `opfs_deflate_step` and close it with `opfs_close`.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_deflate_write_open(format: u32, input: u32, output: u32, blocks: u32) -> u32 {
    match opfs_core::deflate::binding::StreamingWriter::new(format, input, output, blocks) {
        Ok(state) => open(State::DeflateWriter(Box::new(state))),
        Err(_) => 0,
    }
}

/// Opens a fixed-match encoder. Advance with opfs_deflate_step and release with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_deflate_fixed_open(format: u32, input: u32, output: u32, blocks: u32) -> u32 {
    match opfs_core::deflate::binding::StreamingWriter::fixed(format, input, output, blocks) {
        Ok(state) => open(State::DeflateWriter(Box::new(state))),
        Err(_) => 0,
    }
}

/// Advances a stream and writes two little-endian u32 counts, consumed input and written output.
/// A negative status leaves the output and receipt untouched. Status 2 confirms exact EOF.
///
/// # Safety
///
/// The three nonempty regions must be valid and disjoint. The receipt has room for eight bytes.
/// The input remains immutable and the caller owns both destinations exclusively during this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_deflate_step(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    final_input: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::deflate::binding::{QUANTUM, stream_status};
    if length as usize > QUANTUM
        || capacity as usize > QUANTUM
        || final_input > 1
        || receipt.is_null()
        || (destination.is_null() && capacity != 0)
    {
        return RANGE;
    }
    let Some(bytes) = input(source, length as usize) else {
        return RANGE;
    };
    guard(|| {
        with_state(handle, |state| {
            let result = match state {
                State::Deflate(decoder) => decoder.step(bytes, capacity, final_input != 0),
                State::DeflateWriter(writer) => writer.step(bytes, capacity, final_input != 0),
                _ => return STALE,
            };
            let (step, written) = match result {
                Ok(result) => result,
                Err(status) => return status,
            };
            let read = (step.read as u32).to_le_bytes();
            let size = (step.written as u32).to_le_bytes();
            // SAFETY: the caller grants distinct, writable ranges for the output and receipt.
            unsafe {
                core::ptr::copy_nonoverlapping(read.as_ptr(), receipt, 4);
                core::ptr::copy_nonoverlapping(size.as_ptr(), receipt.add(4), 4);
                if !written.is_empty() {
                    core::ptr::copy_nonoverlapping(written.as_ptr(), destination, written.len());
                }
            }
            stream_status(step.status)
        })
    })
}

/// Decode one raw, zlib or gzip stream into caller memory after exact verification.
///
/// # Safety
///
/// Both nonempty regions must be valid for the given lengths and disjoint. Input stays immutable
/// and the destination is exclusively owned until the function returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_deflate_read(
    source: *const u8,
    source_len: usize,
    format: u32,
    destination: *mut u8,
    length: u32,
) -> i32 {
    guard(|| {
        use opfs_core::deflate::binding;
        if source_len > binding::MAX_INPUT || length as usize > binding::MAX_OUTPUT {
            return binding::BUDGET;
        }
        let Some(source) = input(source, source_len) else {
            return RANGE;
        };
        if length != 0 && destination.is_null() {
            return RANGE;
        }
        let bytes = match binding::read(source, format, length) {
            Ok(bytes) => bytes,
            Err(status) => return status,
        };
        if length != 0 {
            // SAFETY: caller-owned destination is writable and disjoint from the private result.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), destination, bytes.len()) };
        }
        OK
    })
}

/// Write an exact-sized stored raw DEFLATE, zlib or gzip stream into caller memory.
/// The destination is untouched on a refused call. A zero-length source may use a null pointer.
///
/// # Safety
/// Source and destination must be disjoint and valid for their declared lengths. Source bytes
/// stay immutable and the destination exclusively writable until this call returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_deflate_write(
    source: *const u8,
    source_len: usize,
    format: u32,
    destination: *mut u8,
    length: u32,
) -> i32 {
    guard(|| {
        use opfs_core::deflate::binding;
        if source_len > binding::MAX_OUTPUT || length as usize > binding::MAX_INPUT {
            return binding::BUDGET;
        }
        if destination.is_null() {
            return RANGE;
        }
        let Some(source) = input(source, source_len) else {
            return RANGE;
        };
        let encoded = match binding::write(source, format, length) {
            Ok(bytes) => bytes,
            Err(status) => return status,
        };
        // SAFETY: caller memory is writable for exactly length bytes and disjoint from the private result.
        unsafe { core::ptr::copy_nonoverlapping(encoded.as_ptr(), destination, encoded.len()) };
        OK
    })
}

/// Write raw, zlib or gzip using fixed matches. Returns the written size or a negative status.
/// A refused call leaves the destination untouched. An empty source may use a null pointer.
///
/// # Safety
/// Source and destination must be valid and disjoint for their declared extents. The source stays
/// immutable and the destination stays exclusively writable until the call returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_deflate_fixed_write(
    source: *const u8,
    source_len: usize,
    format: u32,
    destination: *mut u8,
    capacity: u32,
) -> i32 {
    // SAFETY: the caller supplies the readable and writable ranges for the entire call.
    unsafe {
        write_fixed(source, source_len, destination, capacity, |source| {
            opfs_core::deflate::binding::write_fixed(source, format, capacity)
        })
    }
}

/// Write one fixed stream with a nonzero worker limit. At most four native workers run.
/// Returns the written size or a negative status. Refusals leave the destination untouched.
///
/// # Safety
/// Source and destination must be valid and disjoint for their declared extents. The source stays
/// immutable and the destination stays exclusively writable until the call and all workers finish.
/// An empty source may use a null pointer.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_deflate_fixed_write_parallel(
    source: *const u8,
    source_len: usize,
    format: u32,
    destination: *mut u8,
    capacity: u32,
    workers: u32,
) -> i32 {
    // SAFETY: the caller supplies the readable and writable ranges until the scoped workers join.
    unsafe {
        write_fixed(source, source_len, destination, capacity, |source| {
            opfs_core::deflate::binding::write_fixed_parallel(source, format, capacity, workers)
        })
    }
}

/// Write one dictionary-backed fixed zlib stream with native workers and publish only on success.
///
/// # Safety
/// The source and dictionary suffix must be readable and immutable through the final worker join.
/// The writable destination is exclusive and disjoint from both inputs.
#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_deflate_fixed_dictionary_write_parallel(
    source: *const u8,
    source_len: usize,
    id: u32,
    suffix: *const u8,
    suffix_len: u32,
    destination: *mut u8,
    capacity: u32,
    workers: u32,
) -> i32 {
    if suffix_len > 32768 {
        return RANGE;
    }
    let Some(suffix) = input(suffix, suffix_len as usize) else {
        return RANGE;
    };
    // SAFETY: the caller keeps both inputs stable and provides exclusive destination storage.
    unsafe {
        write_fixed(source, source_len, destination, capacity, |source| {
            opfs_core::deflate::binding::write_fixed_dictionary_parallel(source, id, suffix, capacity, workers)
        })
    }
}

/// Check the extent before borrowing input and copy the completed private result only on success.
///
/// # Safety
/// Caller ranges must meet the pointer contract of the exported fixed writers.
unsafe fn write_fixed(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: u32,
    encode: impl FnOnce(&[u8]) -> Result<Vec<u8>, i32> + UnwindSafe,
) -> i32 {
    guard(|| {
        use opfs_core::deflate::binding;
        if source_len > binding::MAX_OUTPUT || capacity as usize > binding::MAX_INPUT {
            return binding::BUDGET;
        }
        if destination.is_null() && capacity != 0 {
            return RANGE;
        }
        let Some(source) = input(source, source_len) else {
            return RANGE;
        };
        let encoded = match encode(source) {
            Ok(bytes) => bytes,
            Err(status) => return status,
        };
        // SAFETY: a successful fixed frame is nonempty and fits the writable, disjoint destination.
        unsafe { core::ptr::copy_nonoverlapping(encoded.as_ptr(), destination, encoded.len()) };
        encoded.len() as i32
    })
}

/// Plans an S3 multipart upload without borrowing body bytes.
///
/// # Safety
/// `frame` is readable for `length` bytes. `destination` is a distinct writable 12-byte span.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_s3_plan_upload(frame: *const u8, length: usize, destination: *mut u8) -> i32 {
    if length != opfs_s3::wire::UPLOAD_FRAME || destination.is_null() {
        return -28;
    }
    let Some(frame) = input(frame, length) else {
        return -28;
    };
    match opfs_s3::wire::plan_upload(frame) {
        Ok(result) => {
            // SAFETY: the destination is caller-owned, writable and disjoint from the local reply.
            unsafe { core::ptr::copy_nonoverlapping(result.as_ptr(), destination, result.len()) };
            0
        }
        Err(status) => status,
    }
}

/// Validates a version-1 S3 metadata frame without retaining caller memory.
///
/// # Safety
///
/// A nonempty frame must point to one readable allocation that remains
/// immutable for the duration of this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_s3_check(frame: *const u8, length: usize) -> i32 {
    if length > opfs_s3::wire::MAX_FRAME {
        return -23;
    }
    input(frame, length).map_or(-28, opfs_s3::wire::check)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bzip_stream_ffi_leaves_the_receipt_and_output_private_on_refusal() {
        use opfs_core::bzip::binding::{LIMIT_BYTES, RECEIPT_BYTES};
        let mut limits = [0; LIMIT_BYTES];
        for (word, value) in limits
            .chunks_exact_mut(8)
            .zip([14u64, 8, 8, 900000, 1, 8 << 20, 1000, 8])
        {
            word.copy_from_slice(&value.to_le_bytes());
        }
        let empty = [0x42, 0x5a, 0x68, 0x39, 0x17, 0x72, 0x45, 0x38, 0x50, 0x90, 0, 0, 0, 0];
        let mut bad = empty;
        bad[13] = 1;
        let mut output = [0xa5; 8];
        let mut receipt = [0x5a; RECEIPT_BYTES + 1];
        // SAFETY: each pointer belongs to a live disjoint buffer of its declared extent.
        unsafe {
            let invalid = opfs_bzip_stream_open(limits.as_ptr());
            assert_ne!(invalid, 0);
            assert_eq!(
                opfs_bzip_stream_step(
                    invalid,
                    bad.as_ptr(),
                    14,
                    output.as_mut_ptr(),
                    8,
                    1,
                    receipt.as_mut_ptr()
                ),
                -39
            );
            assert_eq!(receipt, [0x5a; RECEIPT_BYTES + 1]);
            assert_eq!(output, [0xa5; 8]);
            assert_eq!(opfs_close(invalid), 0);

            let valid = opfs_bzip_stream_open(limits.as_ptr());
            assert_ne!(valid, 0);
            assert_eq!(
                opfs_bzip_stream_step(
                    valid,
                    empty.as_ptr(),
                    14,
                    output.as_mut_ptr(),
                    8,
                    1,
                    receipt.as_mut_ptr()
                ),
                2
            );
            assert_eq!(receipt[..16], [14, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            assert_eq!(receipt[RECEIPT_BYTES], 0x5a);
            assert_eq!(output, [0xa5; 8]);
            assert_eq!(opfs_close(valid), 0);
        }
    }

    #[test]
    fn bzip_write_ffi_publishes_only_successful_spans() {
        use opfs_core::bzip::binding::{LIMIT_BYTES, RECEIPT_BYTES};

        let limits = |max_output: u64| {
            let mut record = [0; LIMIT_BYTES];
            for (word, value) in record
                .chunks_exact_mut(8)
                .zip([0, 0, max_output, 65536, 0, 1 << 20, 1000, 8])
            {
                word.copy_from_slice(&value.to_le_bytes());
            }
            record
        };
        let mut output = [0xa5; 9];
        let mut receipt = [0x5a; RECEIPT_BYTES + 1];

        // SAFETY: input is empty; the two writable arrays are live, disjoint and larger than the published ranges.
        unsafe {
            let rejected = opfs_bzip_write_open(limits(7).as_ptr());
            assert_ne!(rejected, 0);
            assert_eq!(
                opfs_bzip_write_step(
                    rejected,
                    core::ptr::null(),
                    0,
                    output.as_mut_ptr(),
                    8,
                    1,
                    receipt.as_mut_ptr()
                ),
                -10
            );
            assert_eq!(output, [0xa5; 9]);
            assert_eq!(receipt, [0x5a; RECEIPT_BYTES + 1]);
            assert_eq!(opfs_close(rejected), 0);

            let handle = opfs_bzip_write_open(limits(14).as_ptr());
            assert_ne!(handle, 0);
            assert_eq!(
                opfs_bzip_write_step(
                    handle,
                    core::ptr::null(),
                    0,
                    output.as_mut_ptr(),
                    8,
                    2,
                    receipt.as_mut_ptr()
                ),
                RANGE
            );
            assert_eq!(output, [0xa5; 9]);
            assert_eq!(receipt, [0x5a; RECEIPT_BYTES + 1]);
            assert_eq!(
                opfs_bzip_write_step(
                    handle,
                    core::ptr::null(),
                    0,
                    output.as_mut_ptr(),
                    8,
                    1,
                    receipt.as_mut_ptr()
                ),
                1
            );
            assert_eq!(output, [0x42, 0x5a, 0x68, 0x31, 0x17, 0x72, 0x45, 0x38, 0xa5]);
            assert_eq!(receipt[8], 8);
            assert_eq!(receipt[56], 8);
            assert_eq!(receipt[RECEIPT_BYTES], 0x5a);
            output.fill(0xa5);
            assert_eq!(
                opfs_bzip_write_step(
                    handle,
                    core::ptr::null(),
                    0,
                    output.as_mut_ptr(),
                    8,
                    1,
                    receipt.as_mut_ptr()
                ),
                2
            );
            assert_eq!(output, [0x50, 0x90, 0, 0, 0, 0, 0xa5, 0xa5, 0xa5]);
            assert_eq!(receipt[8], 6);
            assert_eq!(receipt[56], 14);
            assert_eq!(opfs_close(handle), 0);
            assert_eq!(
                opfs_bzip_write_step(
                    handle,
                    core::ptr::null(),
                    0,
                    output.as_mut_ptr(),
                    8,
                    1,
                    receipt.as_mut_ptr()
                ),
                STALE
            );
        }
    }

    #[test]
    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    fn bzip_parallel_write_ffi_publishes_receipt_only_on_success() {
        use opfs_core::bzip::binding::{LIMIT_BYTES, RECEIPT_BYTES};

        let plain = [1u8, 2, 1, 2, 3];
        let mut limits = [0; LIMIT_BYTES];
        for (slot, value) in limits
            .chunks_exact_mut(8)
            .zip([5u64, 5, 256, 65536, 1, 8 << 20, 1000, 0])
        {
            slot.copy_from_slice(&value.to_le_bytes());
        }
        let mut output = [0xa5; 257];
        let mut receipt = [0x5a; RECEIPT_BYTES + 1];
        // SAFETY: both calls borrow disjoint initialized spans with exactly the supplied capacities.
        unsafe {
            assert_eq!(
                opfs_bzip_write_parallel(
                    plain.as_ptr(),
                    5,
                    output.as_mut_ptr(),
                    14,
                    limits.as_ptr(),
                    2,
                    receipt.as_mut_ptr(),
                ),
                -10
            );
            assert_eq!(receipt, [0x5a; RECEIPT_BYTES + 1]);
            assert_eq!(
                opfs_bzip_write_parallel(
                    plain.as_ptr(),
                    5,
                    output.as_mut_ptr(),
                    256,
                    limits.as_ptr(),
                    2,
                    receipt.as_mut_ptr(),
                ),
                2
            );
        }
        let written = u64::from_le_bytes(receipt[8..16].try_into().unwrap()) as usize;
        assert!(written > 14);
        assert_eq!(&output[..4], b"BZh1");
        assert!(output[written..].iter().all(|&byte| byte == 0xa5));
        assert_eq!(receipt[RECEIPT_BYTES], 0x5a);
    }

    #[test]
    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    fn bzip_threaded_write_ffi_reports_lanes_and_preserves_failed_spans() {
        use opfs_core::bzip::binding::{LIMIT_BYTES, RECEIPT_BYTES, SPAN};
        let plain = vec![65; SPAN];
        let mut packed = [0; LIMIT_BYTES];
        for (word, value) in packed
            .chunks_exact_mut(8)
            .zip([262144u64, 262144, 1024, 65536, 4, 16 << 20, 1 << 28, 8])
        {
            word.copy_from_slice(&value.to_le_bytes());
        }
        let mut receipt = [0x5a; RECEIPT_BYTES];
        let mut output = [0xa5; 8];
        // SAFETY: the limit, input, output and receipt spans are live and disjoint for each call.
        unsafe {
            assert_eq!(opfs_bzip_write_threaded_open(packed.as_ptr(), 5), 0);
            let handle = opfs_bzip_write_threaded_open(packed.as_ptr(), 4);
            assert_ne!(handle, 0);
            for offered in 0..4 {
                let final_input = u32::from(offered == 3);
                let status = opfs_bzip_write_step(
                    handle,
                    plain.as_ptr(),
                    SPAN as u32,
                    output.as_mut_ptr(),
                    8,
                    final_input,
                    receipt.as_mut_ptr(),
                );
                assert_eq!(status, final_input as i32);
                assert_eq!(receipt[64], if final_input == 0 { 0 } else { 4 });
            }
            assert_eq!(&output[..4], b"BZh1");
            let previous = receipt;
            output.fill(0xa5);
            assert_eq!(
                opfs_bzip_write_step(
                    handle,
                    core::ptr::null(),
                    0,
                    output.as_mut_ptr(),
                    8,
                    0,
                    receipt.as_mut_ptr()
                ),
                RANGE
            );
            assert_eq!(receipt, previous);
            assert_eq!(output, [0xa5; 8]);
            assert_eq!(opfs_close(handle), 0);
        }
    }

    #[test]
    fn lz4_sequence_ffi_checks_receipt_profile_before_writing() {
        use opfs_core::lz4::binding::{MIXED_SEQUENCE_OFFER_BYTES, SEQUENCE_OFFER_BYTES};

        let modern = opfs_lz4_sequence_open(0, 0, 65536, 0, 0);
        let mixed = opfs_lz4_mixed_sequence_open(0, 0, 65536, 0, 0);
        assert_ne!(modern, 0);
        assert_ne!(mixed, 0);
        let mut receipt = [0xa5; MIXED_SEQUENCE_OFFER_BYTES + 1];
        let mut offer =
            |handle, run: unsafe extern "C" fn(u32, *const u8, u32, *mut u8, u32, u32, u32, *mut u8) -> i32| {
                receipt.fill(0xa5);
                // SAFETY: the empty input and output may use null. The receipt covers both layouts.
                let status = unsafe {
                    run(
                        handle,
                        core::ptr::null(),
                        0,
                        core::ptr::null_mut(),
                        0,
                        1,
                        u32::MAX,
                        receipt.as_mut_ptr(),
                    )
                };
                (status, receipt)
            };
        assert_eq!(
            offer(mixed, opfs_lz4_sequence_offer),
            (RANGE, [0xa5; MIXED_SEQUENCE_OFFER_BYTES + 1])
        );
        assert_eq!(
            offer(modern, opfs_lz4_mixed_sequence_offer),
            (RANGE, [0xa5; MIXED_SEQUENCE_OFFER_BYTES + 1])
        );
        let (status, modern_receipt) = offer(modern, opfs_lz4_sequence_offer);
        assert_eq!(status, 2);
        assert_eq!(modern_receipt[..SEQUENCE_OFFER_BYTES], [0; SEQUENCE_OFFER_BYTES]);
        assert_eq!(modern_receipt[SEQUENCE_OFFER_BYTES..], [0xa5; 5]);
        let (status, mixed_receipt) = offer(mixed, opfs_lz4_mixed_sequence_offer);
        assert_eq!(status, 2);
        assert_eq!(
            mixed_receipt[..MIXED_SEQUENCE_OFFER_BYTES],
            [0; MIXED_SEQUENCE_OFFER_BYTES]
        );
        assert_eq!(mixed_receipt[MIXED_SEQUENCE_OFFER_BYTES], 0xa5);
        assert_eq!(opfs_close(modern), OK);
        assert_eq!(opfs_close(mixed), OK);
    }

    #[test]
    fn lz4_writer_ffi_keeps_a_refused_step_private() {
        use opfs_core::lz4::binding::WRITE_RECEIPT_BYTES;
        let input = *b"plaintext";
        let mut output = [0xa5; 64];
        let mut receipt = [0x5a; WRITE_RECEIPT_BYTES];
        let handle = opfs_lz4_write_open(input.len() as u32, 8, 65536, 1, 0, 0);
        assert_ne!(handle, 0);
        // The successful header fits, but the same step must refuse the complete stored packet.
        // SAFETY: both outputs are allocated, writable and disjoint from the input and each other.
        let status = unsafe {
            opfs_lz4_write_step(
                handle,
                input.as_ptr(),
                input.len() as u32,
                output.as_mut_ptr(),
                output.len() as u32,
                1,
                receipt.as_mut_ptr(),
            )
        };
        assert_eq!(status, -10);
        assert_eq!(output, [0xa5; 64]);
        assert_eq!(receipt, [0x5a; WRITE_RECEIPT_BYTES]);
        assert_eq!(opfs_close(handle), OK);
        // SAFETY: zero input and output extents may be null. The receipt remains writable.
        assert_eq!(
            unsafe {
                opfs_lz4_write_step(
                    handle,
                    core::ptr::null(),
                    0,
                    core::ptr::null_mut(),
                    0,
                    1,
                    receipt.as_mut_ptr(),
                )
            },
            STALE,
        );
        assert_eq!(receipt, [0x5a; WRITE_RECEIPT_BYTES]);
    }

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    #[test]
    fn lz4_writer_threaded_ffi_validates_spans_and_releases_registry_lock() {
        use std::{
            thread,
            time::{Duration, Instant},
        };
        assert_eq!(opfs_lz4_write_threaded_open(131072, 500, 65536, 2, 15, 131072, 0), 0);
        let handle = opfs_lz4_write_threaded_open(131072, 500, 65536, 2, 15, 131072, 2);
        assert_ne!(handle, 0);
        let mut receipt = [0xa5u8; 24];
        let mut output = [0xa5u8; 17];
        // SAFETY: the byte ranges are live and disjoint. A null source is allowed for zero input.
        assert_eq!(
            unsafe {
                opfs_lz4_write_step(
                    handle,
                    std::ptr::null(),
                    0,
                    output.as_mut_ptr(),
                    17,
                    1,
                    receipt.as_mut_ptr(),
                )
            },
            -11
        );
        assert_eq!(output, [0xa5; 17]);
        assert_eq!(receipt, [0xa5; 24]);
        assert_eq!(opfs_close(handle), OK);

        let handle = opfs_lz4_write_threaded_open(0, 64, 65536, 2, 7, 0, 2);
        let writer = {
            let mut table = STATES.lock().unwrap();
            let Some(State::Lz4ParallelWriter(writer)) = table.get(handle) else {
                panic!("threaded writer")
            };
            std::sync::Arc::clone(writer)
        };
        let held = writer.lock().unwrap();
        let step = thread::spawn(move || {
            let mut output = [0u8; 64];
            let mut receipt = [0u8; 24];
            // SAFETY: the dedicated output and receipt are initialized and do not alias.
            unsafe {
                opfs_lz4_write_step(
                    handle,
                    std::ptr::null(),
                    0,
                    output.as_mut_ptr(),
                    64,
                    1,
                    receipt.as_mut_ptr(),
                )
            }
        });
        // The step has cloned the registered Arc and is waiting on this writer, not on the registry.
        let deadline = Instant::now() + Duration::from_secs(3);
        while std::sync::Arc::strong_count(&writer) < 3 && Instant::now() < deadline {
            thread::yield_now();
        }
        let lookup_seen = std::sync::Arc::strong_count(&writer) >= 3;
        let mut closed = false;
        if lookup_seen {
            // The step can briefly own the registry between cloning and leaving the match arm.
            while Instant::now() < deadline {
                if let Ok(mut table) = STATES.try_lock() {
                    closed = table.close(handle);
                    break;
                }
                thread::yield_now();
            }
        }
        drop(held);
        let status = step.join().unwrap();
        assert!(lookup_seen && closed);
        assert_eq!(
            status, 2,
            "an admitted step owns its state even after the registry closes it"
        );
        assert_eq!(opfs_close(handle), STALE);
    }

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    #[test]
    fn lz4_writer_parallel_ffi_publishes_receipt_only_on_success() {
        let plain = vec![17_u8; 3 * 65536 + 31];
        let mut wire = vec![0xc7; plain.len() + 100];
        let mut receipt = [0x5a_u8; 24];
        let call = |wire: &mut [u8], receipt: &mut [u8; 24], workers| {
            // SAFETY: all slices stay live and disjoint for the synchronous call.
            unsafe {
                opfs_lz4_frame_write_parallel(
                    plain.as_ptr(),
                    plain.len() as u32,
                    wire.as_mut_ptr(),
                    wire.len() as u32,
                    65536,
                    4,
                    15,
                    plain.len() as u32,
                    workers,
                    receipt.as_mut_ptr(),
                )
            }
        };
        assert_eq!(call(&mut wire, &mut receipt, 4), 2);
        let words: Vec<_> = receipt
            .chunks_exact(4)
            .map(|x| u32::from_le_bytes(x.try_into().unwrap()))
            .collect();
        assert_eq!(words[0], plain.len() as u32);
        assert_eq!(words[0], words[2]);
        assert_eq!(words[1], words[3]);
        assert_eq!(&words[4..], &[4, 0]);
        assert!(wire[words[1] as usize..].iter().all(|byte| *byte == 0xc7));
        receipt.fill(0x5a);
        assert_eq!(call(&mut wire[..words[1] as usize - 1], &mut receipt, 4), -10);
        assert_eq!(receipt, [0x5a; 24]);
        assert_eq!(call(&mut wire, &mut receipt, 5), RANGE);
        assert_eq!(receipt, [0x5a; 24]);
    }

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    #[test]
    fn lz4_frame_parallel_ffi_publishes_receipt_only_after_footer_verification() {
        // liblz4's empty independent frame with a content checksum.
        let mut source = [
            0x04, 0x22, 0x4d, 0x18, 0x64, 0x40, 0xa7, 0, 0, 0, 0, 0x05, 0x5d, 0xcc, 0x02,
        ];
        let mut receipt = [0xa5; 32];
        let size = source.len() as u32;
        // SAFETY: source and receipt are disjoint caller-owned spans. Zero output capacity permits a null destination.
        unsafe {
            assert_eq!(
                opfs_lz4_frame_read_parallel(
                    source.as_ptr(),
                    size,
                    core::ptr::null_mut(),
                    0,
                    65536,
                    4,
                    2,
                    receipt.as_mut_ptr()
                ),
                2
            );
            assert_eq!(u32::from_le_bytes(receipt[..4].try_into().unwrap()), size);
            assert_eq!(u32::from_le_bytes(receipt[4..8].try_into().unwrap()), 0);
            receipt.fill(0xa5);
            source[14] ^= 1;
            assert_eq!(
                opfs_lz4_frame_read_parallel(
                    source.as_ptr(),
                    size,
                    core::ptr::null_mut(),
                    0,
                    65536,
                    4,
                    2,
                    receipt.as_mut_ptr()
                ),
                -12
            );
        }
        assert_eq!(receipt, [0xa5; 32]);
    }

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    #[test]
    fn lz4_legacy_parallel_ffi_preserves_receipts_on_failure() {
        let plain = [97u8];
        let mut wire = [0xc7u8; 14];
        let mut plain_out = [0xc7u8; 2];
        let mut write_receipt = [0xa5u8; 24];
        let mut read_receipt = [0xa5u8; 32];
        // SAFETY: each call uses disjoint, initialized caller spans of the stated extent.
        unsafe {
            assert_eq!(
                opfs_lz4_legacy_frame_write_parallel(
                    plain.as_ptr(),
                    1,
                    wire.as_mut_ptr(),
                    9,
                    1,
                    2,
                    write_receipt.as_mut_ptr(),
                ),
                -10
            );
            assert_eq!(write_receipt, [0xa5; 24]);
            wire.fill(0xc7);
            assert_eq!(
                opfs_lz4_legacy_frame_write_parallel(
                    plain.as_ptr(),
                    1,
                    wire.as_mut_ptr(),
                    wire.len() as u32,
                    1,
                    2,
                    write_receipt.as_mut_ptr(),
                ),
                2
            );
            assert_eq!(&wire[..10], &[2, 33, 76, 24, 2, 0, 0, 0, 16, 97]);
            assert_eq!(&wire[10..], &[0xc7; 4]);
            assert_eq!(
                opfs_lz4_legacy_frame_read_parallel(
                    wire.as_ptr(),
                    9,
                    plain_out.as_mut_ptr(),
                    2,
                    65536,
                    1,
                    2,
                    read_receipt.as_mut_ptr(),
                ),
                -10
            );
            assert_eq!(read_receipt, [0xa5; 32]);
            assert_eq!(
                opfs_lz4_legacy_frame_read_parallel(
                    wire.as_ptr(),
                    10,
                    plain_out.as_mut_ptr(),
                    2,
                    65536,
                    1,
                    2,
                    read_receipt.as_mut_ptr(),
                ),
                2
            );
        }
        assert_eq!(plain_out, [97, 0xc7]);
        assert_eq!(u32::from_le_bytes(read_receipt[4..8].try_into().unwrap()), 1);
    }

    #[test]
    fn deflate_stream_checks_eof_and_rejects_stale_handles() {
        let input = [0x73u8, 4, 0];
        let mut bytes = [99u8; 2];
        let mut receipt = [99u8; 10];
        let handle = opfs_deflate_open(0, 3, 1, 1);
        assert_ne!(handle, 0);
        // SAFETY: the three caller spans are live and disjoint. Receipt starts at an unaligned byte.
        unsafe {
            assert_eq!(
                opfs_deflate_step(
                    handle,
                    input.as_ptr(),
                    3,
                    bytes.as_mut_ptr(),
                    1,
                    0,
                    receipt.as_mut_ptr().add(1)
                ),
                0
            );
            assert_eq!(bytes, [65, 99]);
            assert_eq!(&receipt[1..9], &[3, 0, 0, 0, 1, 0, 0, 0]);
            assert_eq!(
                opfs_deflate_step(
                    handle,
                    core::ptr::null(),
                    0,
                    core::ptr::null_mut(),
                    0,
                    1,
                    receipt.as_mut_ptr().add(1)
                ),
                2
            );
            assert_eq!(&receipt[1..9], &[0; 8]);
            assert_eq!(opfs_close(handle), OK);
            assert_eq!(
                opfs_deflate_step(
                    handle,
                    core::ptr::null(),
                    0,
                    core::ptr::null_mut(),
                    0,
                    1,
                    receipt.as_mut_ptr().add(1)
                ),
                STALE
            );
            let truncated = opfs_deflate_open(0, 2, 1, 1);
            bytes.fill(99);
            receipt.fill(99);
            assert_eq!(
                opfs_deflate_step(
                    truncated,
                    input.as_ptr(),
                    2,
                    bytes.as_mut_ptr(),
                    1,
                    1,
                    receipt.as_mut_ptr().add(1)
                ),
                opfs_core::deflate::binding::INVALID
            );
            assert_eq!(bytes, [99; 2]);
            assert_eq!(receipt, [99; 10]);
            assert_eq!(opfs_close(truncated), OK);
        }
    }

    #[test]
    fn deflate_writer_preserves_output_on_failed_final_span() {
        let handle = opfs_deflate_write_open(2, 3, 26, 1);
        assert_ne!(handle, 0);
        let mut output = [0xa5; 8];
        let mut receipt = [0xa5; 8];

        // SAFETY: these three regions are valid and disjoint. Output and receipt are owned by the test.
        unsafe {
            assert_eq!(
                opfs_deflate_step(
                    handle,
                    b"abc".as_ptr(),
                    3,
                    output.as_mut_ptr(),
                    1,
                    1,
                    receipt.as_mut_ptr()
                ),
                1
            );
            assert_eq!(output, [0x1f, 0xa5, 0xa5, 0xa5, 0xa5, 0xa5, 0xa5, 0xa5]);
            assert_eq!(receipt, [0, 0, 0, 0, 1, 0, 0, 0]);
            output.fill(0xa5);
            receipt.fill(0xa5);
            assert_eq!(
                opfs_deflate_step(
                    handle,
                    b"abc".as_ptr(),
                    3,
                    output.as_mut_ptr(),
                    8,
                    0,
                    receipt.as_mut_ptr()
                ),
                opfs_core::deflate::binding::INVALID
            );
            assert_eq!(output, [0xa5; 8]);
            assert_eq!(receipt, [0xa5; 8]);
            assert_eq!(opfs_close(handle), OK);
            assert_eq!(
                opfs_deflate_step(
                    handle,
                    b"abc".as_ptr(),
                    3,
                    output.as_mut_ptr(),
                    8,
                    1,
                    receipt.as_mut_ptr()
                ),
                STALE
            );
        }
    }

    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    #[test]
    fn deflate_parallel_write_keeps_destination_untouched_on_failure() {
        const LENGTH: usize = 512 * 1024 + 5;
        const CAPACITY: u32 = 32 * 1024;
        let source = vec![b'P'; LENGTH];
        let mut output = vec![0xa5; CAPACITY as usize];
        // SAFETY: the ranges are separate and valid for the encoded and declared extents.
        unsafe {
            let size = opfs_deflate_fixed_write_parallel(source.as_ptr(), LENGTH, 2, output.as_mut_ptr(), CAPACITY, 4);
            assert!(size > 0 && (size as u32) < CAPACITY);
            assert!(output[size as usize..].iter().all(|&byte| byte == 0xa5));
            output.fill(0xa5);
            for (limit, workers, status) in [
                (size as u32 - 1, 4, opfs_core::deflate::binding::BUDGET),
                (CAPACITY, 0, RANGE),
            ] {
                assert_eq!(
                    opfs_deflate_fixed_write_parallel(source.as_ptr(), LENGTH, 2, output.as_mut_ptr(), limit, workers),
                    status
                );
                assert!(output.iter().all(|&byte| byte == 0xa5));
            }
            assert_eq!(
                opfs_deflate_fixed_write_parallel(core::ptr::null(), 0, 0, output.as_mut_ptr(), 2, 4),
                2
            );
            assert_eq!(&output[..2], &[3, 0]);
        }
    }

    #[test]
    fn deflate_fixed_write_publishes_only_the_actual_extent() {
        let source = [b'A'; 512];
        let mut out = [0xa5; 64];
        // SAFETY: the pointers name separate valid regions for the given lengths.
        unsafe {
            let packed = opfs_deflate_fixed_write(source.as_ptr(), source.len(), 2, out.as_mut_ptr(), 64);
            assert!(packed > 0 && packed < 64);
            assert!(out[packed as usize..].iter().all(|&byte| byte == 0xa5));
            let mut recovered = [0xa5; 512];
            assert_eq!(
                opfs_deflate_read(out.as_ptr(), packed as usize, 2, recovered.as_mut_ptr(), 512),
                OK
            );
            assert_eq!(recovered, source);
            out.fill(0xa5);
            assert_eq!(
                opfs_deflate_fixed_write(source.as_ptr(), source.len(), 2, out.as_mut_ptr(), packed as u32 - 1),
                opfs_core::deflate::binding::BUDGET
            );
            assert_eq!(out, [0xa5; 64]);
        }
    }

    #[test]
    fn deflate_write_checks_exact_capacity_and_accepts_empty_source() {
        let mut output = [0xa5; 10];
        // SAFETY: the destination is writable and the empty source needs no allocation.
        unsafe {
            assert_eq!(
                opfs_deflate_write(core::ptr::null(), 0, 0, output.as_mut_ptr(), 4),
                opfs_core::deflate::binding::INVALID
            );
            assert_eq!(output, [0xa5; 10]);
            assert_eq!(opfs_deflate_write(core::ptr::null(), 0, 0, output.as_mut_ptr(), 5), OK);
        }
        assert_eq!(output, [1, 0, 0, 255, 255, 0xa5, 0xa5, 0xa5, 0xa5, 0xa5]);
    }

    #[test]
    fn deflate_does_not_publish_failed_output() {
        let packed = [0x73, 4, 0];
        let mut output = [99];
        // SAFETY: the local buffers are live, disjoint and match their lengths.
        unsafe {
            assert_eq!(
                opfs_deflate_read(packed.as_ptr(), 2, 0, output.as_mut_ptr(), 1),
                opfs_core::deflate::binding::INVALID
            );
            assert_eq!(output, [99]);
            assert_eq!(opfs_deflate_read(packed.as_ptr(), 3, 0, output.as_mut_ptr(), 1), OK);
            assert_eq!(output, [65]);
        }
    }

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
    #[test]
    fn the_bzip_exports_run_every_phase_with_unaligned_counters() {
        // Alphabet {97}; RUNA has code 0, RUNB 10 and the end of block 11, so the bits 0 11 give one 'a'.
        let handle = opfs_bzip_open(16);
        assert_ne!(handle, 0);
        assert_eq!(opfs_bzip_open(0), 0);
        let (alphabet, selectors, lengths) = ([97u8], [0u8], [1u8, 2, 2]);
        let start = |trees| {
            opfs_bzip_start(
                handle,
                alphabet.as_ptr(),
                1,
                selectors.as_ptr(),
                1,
                lengths.as_ptr(),
                3,
                trees,
                0,
            )
        };
        assert_eq!(start(2), RANGE);
        assert_eq!(start(1), OK);
        // The counters start one byte into the buffer, so the adapter must read and write them unaligned.
        let mut raw = [0u8; NUMBERS * 8 + 1];
        let large = 1e12f64;
        for (index, value) in [0.0, large, large, large].iter().enumerate() {
            raw[1 + index * 8..9 + index * 8].copy_from_slice(&value.to_ne_bytes());
        }
        let window = [0b0110_0000u8, 0, 0, 0, 0, 0];
        let numbers = raw[1..].as_mut_ptr();
        let empty: *mut u8 = std::ptr::null_mut();
        let run =
            |op, out: *mut u8, len| opfs_bzip_run(handle, op, window.as_ptr(), window.len(), 0, out, len, numbers);
        assert_eq!(run(0, empty, 0), OK);
        let read = |raw: &[u8], index: usize| f64::from_ne_bytes(raw[1 + index * 8..9 + index * 8].try_into().unwrap());
        assert_eq!(read(&raw, 6), 3.0);
        assert_eq!(read(&raw, 7), 1.0);
        assert_eq!(run(1, empty, 0), OK);
        assert_eq!(run(2, empty, 0), OK);
        assert_eq!(read(&raw, 8), 1.0);
        let mut out = [0u8; 1];
        assert_eq!(run(3, out.as_mut_ptr(), 1), OK);
        assert_eq!(out, [97]);
        assert_eq!(run(9, empty, 0), opfs_core::bzip::ERROR_BASE + 1);
        assert_eq!(opfs_update(handle, window.as_ptr(), 1), STALE);
        assert_eq!(opfs_close(handle), OK);
        assert_eq!(run(0, empty, 0), STALE);
    }
    #[test]
    fn the_lzma_exports_copy_a_raw_chunk_with_unaligned_counters() {
        let handle = opfs_lzma_open(4096);
        assert_ne!(handle, 0);
        assert_eq!(opfs_lzma_open(0), 0);
        assert_eq!(opfs_lzma_open(u32::MAX), 0);
        // The counters start one byte into the buffer, so the adapter must read and write them unaligned.
        let mut raw = [0u8; LZMA_NUMBERS * 8 + 1];
        let set = |raw: &mut [u8], index: usize, value: f64| {
            raw[1 + index * 8..9 + index * 8].copy_from_slice(&value.to_ne_bytes());
        };
        let read = |raw: &[u8], index: usize| f64::from_ne_bytes(raw[1 + index * 8..9 + index * 8].try_into().unwrap());
        for index in 2..6 {
            set(&mut raw, index, 1e12);
        }
        set(&mut raw, 11, 1.0);
        set(&mut raw, 15, -1.0);
        set(&mut raw, 16, 3.0);
        set(&mut raw, 17, 1.0);
        let window = *b"abc";
        let mut out = [0u8; 8];
        let numbers = raw[1..].as_mut_ptr();
        let empty: *mut u8 = std::ptr::null_mut();
        let call = |op, out: *mut u8, len| opfs_lzma_call(handle, op, window.as_ptr(), window.len(), out, len, numbers);
        assert_eq!(call(5, empty, 0), OK);
        assert_eq!(call(0, out.as_mut_ptr(), out.len()), 1);
        assert_eq!(read(&raw, 18), 3.0);
        assert_eq!(call(0, out.as_mut_ptr(), out.len()), 2);
        assert_eq!(&out[..3], b"abc");
        assert_eq!((read(&raw, 8), read(&raw, 9), read(&raw, 13)), (3.0, 3.0, 3.0));
        assert_eq!(call(9, empty, 0), opfs_core::lzma::ERROR_BASE + 1);
        assert_eq!(opfs_update(handle, window.as_ptr(), 1), STALE);
        assert_eq!(opfs_close(handle), OK);
        assert_eq!(call(0, empty, 0), STALE);
    }
}
