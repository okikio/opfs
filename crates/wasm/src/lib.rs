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

mod lzo;
mod xar;

pub use lzo::{opfs_lzo1x_read, opfs_lzo1x_write};

use std::alloc::{Layout, alloc, dealloc};
use std::cell::RefCell;

use opfs_core::bzip::{Bzip, NUMBERS};
use opfs_core::lz4::{XxHash32, decode_status, measure_status};
use opfs_core::lzma::{Lzma, NUMBERS as LZMA_NUMBERS};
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

/// Opens an XXH32 hash with seed zero. Returns its handle, or `0` when too many states are open.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_xxh32_open() -> u32 {
    STATES.with_borrow_mut(|table| table.open(State::Xxh32(XxHash32::new())))
}

/// Open a modern single-frame LZ4 reader. Close a nonzero handle with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_frame_open(input: u32, decoded: u32, block_bytes: u32, blocks: u32) -> u32 {
    match opfs_core::lz4::binding::StreamingFrame::new(input, decoded, block_bytes, blocks) {
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::Lz4Frame(Box::new(state)))),
        Err(_) => 0,
    }
}

/// Open a legacy single-frame reader. Use the regular LZ4 frame step, offer, and close functions.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_legacy_frame_open(input: u32, decoded: u32, block_bytes: u32, blocks: u32) -> u32 {
    match opfs_core::lz4::binding::StreamingFrame::new_legacy(input, decoded, block_bytes, blocks) {
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::Lz4Frame(Box::new(state)))),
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
    with_state(handle, |state| state.lz4_dictionary(selection))
}

/// Open a reader for modern and skippable LZ4 members. Close a nonzero handle with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_sequence_open(input: u32, decoded: u32, block_bytes: u32, blocks: u32, frames: u32) -> u32 {
    match opfs_core::lz4::binding::StreamingSequence::new(input, decoded, block_bytes, blocks, frames) {
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::Lz4Sequence(Box::new(state)))),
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
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::Lz4Sequence(Box::new(state)))),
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
    with_state(handle, |state| {
        let State::Lz4Sequence(sequence) = state else {
            return STALE;
        };
        if sequence.is_mixed() != mixed {
            return RANGE;
        }
        let (status, info, output) =
            match sequence.offer_extended(bytes, capacity, final_input != 0, (grant != u32::MAX).then_some(grant)) {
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
}

/// Open a legacy writer. Use the regular LZ4 writer step and close functions.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_legacy_write_open(input: u32, output: u32, blocks: u32) -> u32 {
    match opfs_core::lz4::binding::StreamingEncoder::new_legacy(input, output, blocks) {
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::Lz4Writer(Box::new(state)))),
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
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::Lz4Writer(Box::new(state)))),
        Err(_) => 0,
    }
}

/// Open an independent LZ4 writer with external history. Bit 4 flags a present Dict-ID, including zero.
/// Use zero workers for the serial core module.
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

    if workers != 0 {
        return 0;
    }
    match StreamingEncoder::with_dictionary(source, output, block_bytes, blocks, flags, size, dictionary) {
        Ok(writer) => STATES.with_borrow_mut(|table| table.open(State::Lz4Writer(Box::new(writer)))),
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
    with_state(handle, |state| {
        let State::Lz4Writer(writer) = state else {
            return STALE;
        };
        let (status, info, output) = match writer.step(bytes, capacity, final_input != 0) {
            Ok(result) => result,
            Err(code) => return code,
        };
        // SAFETY: the ABI requires an exclusive receipt and a disjoint destination of the stated size.
        unsafe {
            core::ptr::copy_nonoverlapping(info.as_ptr(), receipt, WRITE_RECEIPT_BYTES);
            if !output.is_empty() {
                core::ptr::copy_nonoverlapping(output.as_ptr(), destination, output.len());
            }
        }
        status
    })
}

/// Open scratch for successive independent block encodes. Close the handle with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_encode_open() -> u32 {
    open_lz4_block_writer(&[])
}

/// Open reusable LZ4 scratch and copy the independent block preset.
/// # Safety
/// Preset must point to immutable, initialized module memory for the call. Null is valid at zero length.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_encode_dictionary_open(preset: *const u8, length: u32) -> u32 {
    if length as usize > opfs_core::lz4::binding::QUANTUM {
        return 0;
    }
    input(preset, length as usize).map_or(0, open_lz4_block_writer)
}

fn open_lz4_block_writer(preset: &[u8]) -> u32 {
    let mut history = Vec::new();
    if history.try_reserve_exact(preset.len()).is_err() {
        return 0;
    }
    history.extend_from_slice(preset);
    let mut positions = Vec::new();
    if positions.try_reserve_exact(opfs_core::lz4::MATCH_SLOTS).is_err() {
        return 0;
    }
    positions.resize(opfs_core::lz4::MATCH_SLOTS, 0);
    let Ok(positions) = positions.into_boxed_slice().try_into() else {
        return 0;
    };
    STATES.with_borrow_mut(|table| table.open(State::Lz4BlockWriter { positions, history }))
}

/// Encode one LZ4 block. A positive result is the compressed length. Zero asks the caller to store the input.
/// Negative values reject invalid lengths, ranges or handles. The destination is scratch on a zero result.
///
/// # Safety
/// The input and output must be initialized, live, disjoint ranges of the specified lengths in this instance's
/// memory. No other agent may modify the input or access the output during the call. Neither range may alias
/// module state, which owns the match table. A zero-length destination may be null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_encode(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
) -> i32 {
    if !valid_lz4_encode_spans(source, length, destination, capacity) {
        return RANGE;
    }
    with_state(handle, |state| {
        let State::Lz4BlockWriter { positions, history } = state else {
            return STALE;
        };
        // SAFETY: the caller owns the initialized byte ranges; the state owns disjoint match positions.
        unsafe { encode_lz4_spans(source, length, destination, capacity, positions, Some(history)) }
    })
}

/// Try to compress one legacy block of up to 8 MiB using a match-table handle.
/// A zero result leaves the output scratch and asks the frame writer to encode literals.
/// # Safety
/// Uses the same disjoint, initialized range contract as [opfs_lz4_encode].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_legacy_encode(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
) -> i32 {
    if !valid_lz4_encode_ranges(
        source,
        length,
        destination,
        capacity,
        opfs_core::lz4::LEGACY_BLOCK_BYTES,
    ) {
        return RANGE;
    }
    with_state(handle, |state| {
        let State::Lz4BlockWriter { positions, history } = state else {
            return STALE;
        };
        if !history.is_empty() {
            return RANGE;
        }
        // SAFETY: the caller provides initialized disjoint spans; the state owns the match positions.
        unsafe { encode_lz4_spans(source, length, destination, capacity, positions, None) }
    })
}

/// Encode a block using this handle's match table but a fresh window of linked history.
/// # Safety
/// Source and history must be immutable initialized ranges. The destination must be an initialized
/// exclusive range disjoint from both. Ranges cannot alias the handle's module-owned scratch.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_encode_history(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    previous: *const u8,
    previous_len: u32,
) -> i32 {
    if !valid_lz4_encode_spans(source, length, destination, capacity)
        || previous_len as usize > opfs_core::lz4::binding::QUANTUM
        || !disjoint(previous.addr(), previous_len, destination.addr(), capacity)
    {
        return RANGE;
    }
    let Some(history) = input(previous, previous_len as usize) else {
        return RANGE;
    };
    with_state(handle, |state| {
        let State::Lz4BlockWriter { positions, .. } = state else {
            return STALE;
        };
        // SAFETY: the caller supplies immutable inputs and a disjoint writable output.
        unsafe { encode_lz4_spans(source, length, destination, capacity, positions, Some(history)) }
    })
}

/// Encode one independent LZ4 block with caller-owned scratch. Returns a positive compressed
/// length, zero to request a stored block, or RANGE for an invalid span. Zero leaves scratch
/// data in the destination. No instance state or allocator is used.
///
/// # Safety
/// The source, destination and scratch must be live, initialized, pairwise disjoint ranges.
/// Scratch must be u32-aligned and contain exactly MATCH_SLOTS positions. Only this call
/// may access the writable ranges while it runs. A zero-length destination may be null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_encode_span(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    scratch: *mut u32,
    scratch_bytes: u32,
) -> i32 {
    // SAFETY: the empty preset borrows no bytes and the other ranges retain their contracts.
    unsafe {
        opfs_lz4_encode_dictionary_span(
            source,
            length,
            destination,
            capacity,
            scratch,
            scratch_bytes,
            std::ptr::null(),
            0,
        )
    }
}

/// Encode an independent block using caller scratch and an immutable preset in shared Wasm memory.
/// # Safety
/// The source and preset are immutable initialized ranges. The destination and aligned scratch are
/// initialized exclusive ranges, disjoint from each other and both immutable ranges for the call.
/// An empty preset or destination may be null. Preset length is at most 64 KiB.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_encode_dictionary_span(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    scratch: *mut u32,
    scratch_bytes: u32,
    preset: *const u8,
    preset_len: u32,
) -> i32 {
    if !valid_lz4_encode_spans(source, length, destination, capacity)
        || !valid_lz4_encode_scratch(source, length, destination, capacity, scratch, scratch_bytes)
        || preset_len as usize > opfs_core::lz4::binding::QUANTUM
        || !disjoint(preset.addr(), preset_len, destination.addr(), capacity)
        || !disjoint(preset.addr(), preset_len, scratch.addr(), scratch_bytes)
    {
        return RANGE;
    }
    let Some(history) = input(preset, preset_len as usize) else {
        return RANGE;
    };
    // SAFETY: the caller supplies an initialized aligned table, exclusive for this call.
    // Numeric bounds above reject overlap with each of the borrowed byte ranges.
    unsafe {
        let positions = &mut *scratch.cast::<[u32; opfs_core::lz4::MATCH_SLOTS]>();
        encode_lz4_spans(source, length, destination, capacity, positions, Some(history))
    }
}

/// Encode one legacy block with caller-owned scratch. A zero result requests a literal sequence.
/// # Safety
/// Uses the initialized, aligned, disjoint range contract of [opfs_lz4_encode_span].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lz4_legacy_encode_span(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    scratch: *mut u32,
    scratch_bytes: u32,
) -> i32 {
    if !valid_lz4_encode_ranges(
        source,
        length,
        destination,
        capacity,
        opfs_core::lz4::LEGACY_BLOCK_BYTES,
    ) || !valid_lz4_encode_scratch(source, length, destination, capacity, scratch, scratch_bytes)
    {
        return RANGE;
    }
    // SAFETY: the caller supplies initialized spans. The checks exclude overlap and invalid scratch alignment.
    unsafe {
        let positions = &mut *scratch.cast::<[u32; opfs_core::lz4::MATCH_SLOTS]>();
        encode_lz4_spans(source, length, destination, capacity, positions, None)
    }
}

fn valid_lz4_encode_scratch(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    scratch: *mut u32,
    scratch_bytes: u32,
) -> bool {
    !scratch.is_null()
        && scratch.is_aligned()
        && scratch_bytes as usize == size_of::<[u32; opfs_core::lz4::MATCH_SLOTS]>()
        && disjoint(source.addr(), length, scratch.addr(), scratch_bytes)
        && disjoint(destination.addr(), capacity, scratch.addr(), scratch_bytes)
}

/// Validate sizes and guard against numerical address overlap before forming any references.
fn valid_lz4_encode_spans(source: *const u8, length: u32, destination: *mut u8, capacity: u32) -> bool {
    valid_lz4_encode_ranges(source, length, destination, capacity, opfs_core::lz4::MAX_BLOCK_BYTES)
}

fn valid_lz4_encode_ranges(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    maximum: usize,
) -> bool {
    (13..=maximum).contains(&(length as usize))
        && capacity as usize <= maximum
        && !source.is_null()
        && (capacity == 0 || !destination.is_null())
        && disjoint(source.addr(), length, destination.addr(), capacity)
}

fn disjoint(left: usize, size: u32, right: usize, length: u32) -> bool {
    let (Some(left_end), Some(right_end)) = (left.checked_add(size as usize), right.checked_add(length as usize))
    else {
        return false;
    };
    size == 0 || length == 0 || left_end <= right || right_end <= left
}

/// The callers validate sizes and separation before borrowing initialized buffers.
unsafe fn encode_lz4_spans(
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    positions: &mut [u32; opfs_core::lz4::MATCH_SLOTS],
    history: Option<&[u8]>,
) -> i32 {
    // SAFETY: the caller provides initialized, disjoint byte ranges that cannot alias positions.
    let bytes = unsafe { std::slice::from_raw_parts(source, length as usize) };
    let output = if capacity == 0 {
        &mut []
    } else {
        // SAFETY: the destination is non-null and only this call can access its initialized range.
        unsafe { std::slice::from_raw_parts_mut(destination, capacity as usize) }
    };
    let written = if let Some(history) = history {
        opfs_core::lz4::encode_block_with_dictionary(bytes, output, positions, history)
    } else {
        opfs_core::lz4::encode_legacy_block(bytes, output, positions)
    };
    written.map_or(0, |written| written as i32)
}

/// Measures one LZ4 block at `ptr` that follows `history` bytes of earlier output, without writing it.
///
/// Returns the decoded size, which is at most `maximum`, `opfs_core::lz4::ERROR_BASE - e` for block error `e`, or
/// [`RANGE`].
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_measure(ptr: *const u8, len: usize, history: usize, maximum: usize) -> i32 {
    let Some(block) = input(ptr, len) else {
        return RANGE;
    };
    measure_status(block, history, maximum)
}

/// Decodes one LZ4 block at `ptr` into `out`, which holds exactly `out_len` bytes (the measured size). Matches may
/// read the `history_len` bytes at `history`. Returns [`OK`], [`RANGE`], or `opfs_core::lz4::ERROR_BASE - e`.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_lz4_decode(
    ptr: *const u8,
    len: usize,
    history: *const u8,
    history_len: usize,
    out: *mut u8,
    out_len: usize,
) -> i32 {
    let (Some(block), Some(previous)) = (input(ptr, len), input(history, history_len)) else {
        return RANGE;
    };
    if out.is_null() && out_len > 0 {
        return RANGE;
    }
    let target: &mut [u8] = if out_len == 0 {
        &mut []
    } else {
        // SAFETY: the protocol requires `out..out+out_len` to be one live `opfs_alloc` range that nothing else reads or
        // writes during this call, and distinct from the input ranges.
        unsafe { std::slice::from_raw_parts_mut(out, out_len) }
    };
    decode_status(block, previous, target)
}

/// Invert and verify the occupied prefix of a BZip2 transformed table, in place.
/// The receipt has three little-endian u32 words: CRC, expanded bytes, and work steps.
/// # Safety
/// The aligned table has `position` writable u32 entries. The aligned frequencies pointer
/// has 256 readable u32 entries. The writable 12-byte receipt and both inputs must be
/// live disjoint spans. No other agent may access the table or write to the frequencies
/// during this call. An error can leave the table partially linked and leaves the receipt untouched.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_bzip_verify_block(
    table: *mut u32,
    position: u32,
    origin: u32,
    frequencies: *const [u32; 256],
    max_steps: u32,
    max_decoded: u32,
    receipt: *mut u8,
) -> i32 {
    if !(1..=900_000).contains(&position)
        || origin >= position
        || table.is_null()
        || !table.is_aligned()
        || frequencies.is_null()
        || !frequencies.is_aligned()
        || receipt.is_null()
    {
        return RANGE;
    }
    // SAFETY: The aligned, live, disjoint ranges are supplied by the caller and are borrowed only here.
    let (table, frequencies) = unsafe { (std::slice::from_raw_parts_mut(table, position as usize), &*frequencies) };
    match opfs_core::bzip::verify_transformed(table, origin as usize, frequencies, max_steps, max_decoded) {
        Ok(result) => {
            let mut bytes = [0; 12];
            bytes[..4].copy_from_slice(&result.checksum.to_le_bytes());
            bytes[4..8].copy_from_slice(&result.expanded.to_le_bytes());
            bytes[8..].copy_from_slice(&result.steps.to_le_bytes());
            output(receipt, &bytes)
        }
        Err(error) => opfs_core::bzip::ERROR_BASE - error,
    }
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
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::BzipStream(Box::new(state)))),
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
    with_state(handle, decode)
}

/// Open a reusable block preparer. Close a nonzero handle with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_bzip_prepare_open(maximum: u32) -> u32 {
    use opfs_core::bzip::write::Preparation;
    match Preparation::new(maximum as usize) {
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::BzipPreparation(Box::new(state)))),
        Err(_) => 0,
    }
}

/// Prepare the alphabet and symbols for one BZh1 block and return the record length.
/// # Safety
/// The source and writable destination must cover the declared live, disjoint ranges.
/// The source is immutable for the call. The result is an initialized prefix only on success.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_bzip_prepare_block(
    handle: u32,
    source: *const u8,
    length: u32,
    destination: *mut u8,
    capacity: u32,
    max_steps: u64,
) -> i32 {
    use opfs_core::bzip::write::{BLOCK_RECORD_BYTES, INPUT_BLOCK_BYTES};
    if length == 0
        || length as usize > INPUT_BLOCK_BYTES
        || capacity as usize > BLOCK_RECORD_BYTES
        || capacity == 0
        || destination.is_null()
    {
        return RANGE;
    }
    let Some(bytes) = input(source, length as usize) else {
        return RANGE;
    };
    with_state(handle, |state| {
        let State::BzipPreparation(slot) = state else {
            return STALE;
        };
        // SAFETY: the caller supplies a disjoint writable span that may be uninitialized.
        let output = unsafe {
            std::slice::from_raw_parts_mut(destination.cast::<std::mem::MaybeUninit<u8>>(), capacity as usize)
        };
        slot.prepare(bytes, output, max_steps)
            .map_or(-10, |written| written as i32)
    })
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
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::BzipWriter(Box::new(state)))),
        Err(_) => 0,
    }
}

/// Encode a bounded BZh1 span. Negative statuses leave the output and receipt untouched.
///
/// A nonnegative status means input needed (0), output pending (1), complete (2), or yield (3).
/// Any successful status can carry output. Re-offer unconsumed input; once a span is marked
/// final, re-offer only its unconsumed suffix and keep the final flag set.
/// The receipt has nine little-endian u64 words: input consumed, output written, total input,
/// steps, workspace bytes, plaintext block size, completed blocks, total output, and zero.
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
    let encode = |state: &mut State| {
        let State::BzipWriter(writer) = state else {
            return STALE;
        };
        let (status, info, output) = match writer.step(bytes, capacity as usize, final_input != 0) {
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
    with_state(handle, encode)
}

/// Opens a BZip2 block state for blocks of at most `block_bytes` (1..=900,000) transformed bytes. Returns its
/// handle, or `0` for a bad size or when too many states are open.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_bzip_open(block_bytes: u32) -> u32 {
    if block_bytes == 0 || block_bytes > 900_000 {
        return 0;
    }
    STATES.with_borrow_mut(|table| table.open(State::Bzip(Box::new(Bzip::new(block_bytes)))))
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
    let status = with_state(handle, |state| match state {
        State::Bzip(bzip) => bzip.call(op, window, bit.min(7) as u8, target, &mut values),
        _ => STALE,
    });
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
        Some(state) => STATES.with_borrow_mut(|table| table.open(State::Lzma(Box::new(state)))),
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
    let status = with_state(handle, |state| match state {
        State::Lzma(lzma) => lzma.call(op, window, target, &mut values),
        _ => STALE,
    });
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
}

/// Starts a new message on the state that `handle` names.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_reset(handle: u32) -> i32 {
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
}

/// Writes the state's result to `out`: 8 little-endian bytes for CRC-64, 32 bytes for SHA-256, 4 for XXH32.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_finish(handle: u32, out: *mut u8) -> i32 {
    with_state(handle, |state| match state {
        State::Crc64(check) => output(out, &check.value().to_le_bytes()),
        State::Sha256(digest) => output(out, &digest.digest()),
        State::Xxh32(hash) => output(out, &hash.digest().to_le_bytes()),
        _ => STALE,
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
}

/// Decode one buffered Lzip member into its exact destination extent.
///
/// Returns zero after the end marker and checksum verify. A negative status
/// leaves the destination untouched.
/// # Safety
/// Nonempty regions must be valid and disjoint. No agent may mutate the input
/// or access the destination until the call returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lzip_member(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    length: u32,
) -> i32 {
    use opfs_core::lzip::binding;
    if source_len > binding::MAX_BYTES || length as usize > binding::MAX_BYTES {
        return binding::LIMIT;
    }
    let (Some(source), false) = (input(source, source_len), length != 0 && destination.is_null()) else {
        return RANGE;
    };
    match binding::read(source, length) {
        Ok(decoded) if decoded.is_empty() => OK,
        Ok(decoded) => output(destination, &decoded),
        Err(status) => status,
    }
}

/// Write one Lzip member into an exclusive linear-memory allocation.
///
/// Returns its exact byte length. Negative statuses preserve the destination,
/// and success writes only the member prefix. Empty input may use a null pointer.
/// Input is capped at 8 MiB and destination capacity at 64 MiB.
///
/// # Safety
/// Nonempty regions must be valid, disjoint allocations of the stated extents.
/// No agent may mutate the input or access the destination until the call returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_lzip_write_member(
    source: *const u8,
    source_len: usize,
    destination: *mut u8,
    capacity: u32,
) -> i32 {
    use opfs_core::lzip::{MAX_MEMBER_INPUT, binding};
    if source_len > MAX_MEMBER_INPUT || capacity as usize > binding::MAX_BYTES {
        return binding::LIMIT;
    }
    let (Some(source), false) = (input(source, source_len), capacity != 0 && destination.is_null()) else {
        return RANGE;
    };
    let member = match binding::write(source, capacity) {
        Ok(member) => member,
        Err(status) => return status,
    };
    let status = output(destination, &member);
    if status == OK { member.len() as i32 } else { status }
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
    let status = output(destination, &packet);
    if status == OK { packet.len() as i32 } else { status }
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
}

/// Return the required index packet size and copy it if capacity suffices.
///
/// # Safety
/// The caller owns live, disjoint archive and destination ranges. No agent
/// writes the archive or accesses the destination until the call returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_index(
    archive: *const u8,
    archive_len: u32,
    destination: *mut u8,
    capacity: u32,
) -> i32 {
    use opfs_core::xar::binding;
    if archive_len as usize > binding::MAX_INPUT || capacity as usize > binding::MAX_INDEX {
        return binding::LIMIT;
    }
    if (capacity != 0 && destination.is_null()) || !disjoint(archive.addr(), archive_len, destination.addr(), capacity)
    {
        return RANGE;
    }
    let Some(source) = input(archive, archive_len as usize) else {
        return RANGE;
    };
    let packet = match binding::index(source) {
        Ok(packet) => packet,
        Err(status) => return status,
    };
    if packet.len() <= capacity as usize {
        output(destination, &packet);
    }
    packet.len() as i32
}

/// Reads an exact XAR member range and writes its fixed-width receipt.
///
/// # Safety
/// The host owns four live module ranges for the archive, path, output and
/// receipt. No other agent may mutate either input or access either output
/// until the call returns. The output may be null only when its length is zero.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_xar_read(
    archive: *const u8,
    archive_len: u32,
    path: *const u8,
    path_len: u32,
    offset: u64,
    destination: *mut u8,
    length: u32,
    flags: u32,
    receipt: *mut u8,
) -> i32 {
    use opfs_core::xar::binding;
    if archive_len as usize > binding::MAX_INPUT
        || path_len as usize > binding::MAX_SELECTOR
        || length as usize > binding::MAX_OUTPUT
    {
        return binding::LIMIT;
    }
    let receipt_len = binding::RECEIPT_BYTES as u32;
    if receipt.is_null()
        || (length != 0 && destination.is_null())
        || !disjoint(archive.addr(), archive_len, destination.addr(), length)
        || !disjoint(path.addr(), path_len, destination.addr(), length)
        || !disjoint(archive.addr(), archive_len, receipt.addr(), receipt_len)
        || !disjoint(path.addr(), path_len, receipt.addr(), receipt_len)
        || !disjoint(destination.addr(), length, receipt.addr(), receipt_len)
    {
        return RANGE;
    }
    let (Some(archive), Some(path)) = (input(archive, archive_len as usize), input(path, path_len as usize)) else {
        return RANGE;
    };
    let (bytes, result) = match binding::read(archive, path, offset, length as usize, flags) {
        Ok(selection) => selection,
        Err(status) => return status,
    };
    if length != 0 {
        output(destination, &bytes);
    }
    output(receipt, &binding::encode_receipt(&result))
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
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::Deflate(Box::new(state)))),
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
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::Deflate(Box::new(state)))),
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
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::DeflateWriter(Box::new(state)))),
        Err(_) => 0,
    }
}

/// Opens a bounded stored encoder. Advance it with `opfs_deflate_step` and close it with `opfs_close`.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_deflate_write_open(format: u32, input: u32, output: u32, blocks: u32) -> u32 {
    match opfs_core::deflate::binding::StreamingWriter::new(format, input, output, blocks) {
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::DeflateWriter(Box::new(state)))),
        Err(_) => 0,
    }
}

/// Opens a fixed-match encoder. Advance with opfs_deflate_step and release with opfs_close.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_deflate_fixed_open(format: u32, input: u32, output: u32, blocks: u32) -> u32 {
    match opfs_core::deflate::binding::StreamingWriter::fixed(format, input, output, blocks) {
        Ok(state) => STATES.with_borrow_mut(|table| table.open(State::DeflateWriter(Box::new(state)))),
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
        unsafe { core::ptr::copy_nonoverlapping(bytes.as_ptr(), destination, bytes.len()) };
    }
    OK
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
    let encoded = match binding::write_fixed(source, format, capacity) {
        Ok(bytes) => bytes,
        Err(status) => return status,
    };
    // SAFETY: a successful fixed frame is nonempty and fits the writable, disjoint destination.
    unsafe { core::ptr::copy_nonoverlapping(encoded.as_ptr(), destination, encoded.len()) };
    encoded.len() as i32
}

/// Prepare fixed DEFLATE block candidates in one bounded batch. Returns the record extent
/// or a negative status. The flags, layout and admission rules are defined by
/// [`opfs_core::deflate::binding::prepare_fixed_batch`].
///
/// # Safety
/// The input and output must be valid disjoint ranges in this instance. The input stays
/// immutable and the output exclusively writable for the call. A null source is allowed at
/// length zero. The output pointer must name a writable range for its declared capacity.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_deflate_fixed_prepare(
    source: *const u8,
    source_len: u32,
    flags: u32,
    destination: *mut u8,
    capacity: u32,
) -> i32 {
    use opfs_core::deflate::binding;
    let length = source_len as usize;
    let capacity = capacity as usize;
    if length > binding::FIXED_BATCH_BYTES || capacity > binding::FIXED_BATCH_CAPACITY || destination.is_null() {
        return RANGE;
    }
    let Some(source) = input(source, length) else {
        return RANGE;
    };
    // SAFETY: the ABI requires an exclusive output range disjoint from the immutable input.
    let output = unsafe { std::slice::from_raw_parts_mut(destination, capacity) };
    match binding::prepare_fixed_batch(source, flags, output) {
        Ok(length) => length as i32,
        Err(status) => status,
    }
}

/// Prepare the first fixed batch using the tail of the caller's preset zlib dictionary.
/// The packet layout is identical to the ordinary batch ABI. The caller owns the zlib frame.
///
/// # Safety
/// The source and suffix must be readable and immutable for the call. The writable destination must
/// be disjoint from both. Null read pointers are allowed only for their zero-length ranges.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn opfs_deflate_fixed_dictionary_prepare(
    source: *const u8,
    source_len: u32,
    flags: u32,
    suffix: *const u8,
    suffix_len: u32,
    destination: *mut u8,
    capacity: u32,
) -> i32 {
    use opfs_core::deflate::binding;
    let length = source_len as usize;
    let capacity = capacity as usize;
    if length > binding::FIXED_BATCH_BYTES
        || suffix_len > 32768
        || capacity > binding::FIXED_BATCH_CAPACITY
        || destination.is_null()
    {
        return RANGE;
    }
    let (Some(source), Some(suffix)) = (input(source, length), input(suffix, suffix_len as usize)) else {
        return RANGE;
    };
    // SAFETY: the ABI supplies exclusive writable memory disjoint from the two input ranges.
    let output = unsafe { std::slice::from_raw_parts_mut(destination, capacity) };
    match binding::prepare_fixed_dictionary_batch(source, flags, suffix, output) {
        Ok(length) => length as i32,
        Err(status) => status,
    }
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
        Ok(result) => output(destination, &result),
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
    fn deflate_fixed_prepare_keeps_partial_bits_and_refuses_short_destinations() {
        use opfs_core::deflate::binding::{BUDGET, FIXED_BATCH_CAPACITY, RANGE};

        let mut output = vec![0xa5; FIXED_BATCH_CAPACITY];
        // SAFETY: the zero-length source borrows no memory, and output is an exclusive allocation.
        unsafe {
            let written = opfs_deflate_fixed_prepare(core::ptr::null(), 0, 3, output.as_mut_ptr(), output.len() as u32);
            assert_eq!(written, 5);
            assert_eq!(&output[..5], &[1, 0, 2, 0, 3]);
            assert!(output[5..].iter().all(|&byte| byte == 0xa5));
            output.fill(0xa5);
            assert_eq!(
                opfs_deflate_fixed_prepare(core::ptr::null(), 0, 3, output.as_mut_ptr(), 4),
                BUDGET,
            );
            assert_eq!(
                opfs_deflate_fixed_prepare(core::ptr::null(), 0, 2, output.as_mut_ptr(), output.len() as u32),
                RANGE,
            );
            assert_eq!(
                opfs_deflate_fixed_prepare(core::ptr::null(), 0, 4, output.as_mut_ptr(), output.len() as u32),
                RANGE,
            );
            assert!(output.iter().all(|&byte| byte == 0xa5));
        }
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

    #[test]
    fn lz4_block_writer_checks_ranges_and_reuses_scratch() {
        let input = [42_u8; 4096];
        let mut output = [0_u8; 4096];
        let mut decoded = [0_u8; 4096];
        let handle = opfs_lz4_encode_open();
        assert_ne!(handle, 0);
        // SAFETY: the input and destination are valid disjoint stack arrays.
        let encode = |handle, source: &[u8], destination: &mut [u8]| unsafe {
            opfs_lz4_encode(
                handle,
                source.as_ptr(),
                source.len() as u32,
                destination.as_mut_ptr(),
                destination.len() as u32,
            )
        };
        let size = encode(handle, &input, &mut output);
        assert!(size > 0);
        assert_eq!(
            opfs_lz4_decode(
                output.as_ptr(),
                size as usize,
                std::ptr::null(),
                0,
                decoded.as_mut_ptr(),
                decoded.len(),
            ),
            OK
        );
        assert_eq!(input, decoded);
        assert_eq!(encode(handle, &input, &mut output[..1]), 0);
        assert_eq!(encode(handle, &input[..12], &mut output), RANGE);
        // SAFETY: provide a single live range; the ABI checks for overlap before forming either slice.
        let pointer = output.as_mut_ptr();
        assert_eq!(
            unsafe { opfs_lz4_encode(handle, pointer, 20, pointer.add(1), 30) },
            RANGE
        );
        assert_eq!(encode(handle, &input, &mut output), size);
        assert_eq!(opfs_close(handle), OK);
        assert_eq!(encode(handle, &input, &mut output), STALE);
    }

    #[test]
    fn legacy_lz4_span_accepts_full_blocks_and_refuses_overlapping_scratch() {
        use opfs_core::lz4::{LEGACY_BLOCK_BYTES, MATCH_SLOTS};
        let input = vec![77; LEGACY_BLOCK_BYTES];
        let mut output = vec![0; LEGACY_BLOCK_BYTES];
        let mut positions = vec![0u32; MATCH_SLOTS];
        let scratch = positions.as_mut_ptr();
        let scratch_bytes = size_of::<[u32; MATCH_SLOTS]>() as u32;
        // SAFETY: normal calls use disjoint vectors; the final call must refuse overlap before forming slices.
        unsafe {
            let length = input.len() as u32;
            assert_eq!(
                opfs_lz4_encode_span(
                    input.as_ptr(),
                    length,
                    output.as_mut_ptr(),
                    length,
                    scratch,
                    scratch_bytes
                ),
                RANGE
            );
            let written = opfs_lz4_legacy_encode_span(
                input.as_ptr(),
                length,
                output.as_mut_ptr(),
                length,
                scratch,
                scratch_bytes,
            );
            assert!(written > 0);
            assert_eq!(
                opfs_lz4_measure(output.as_ptr(), written as usize, 0, LEGACY_BLOCK_BYTES),
                length as i32
            );
            assert_eq!(
                opfs_lz4_legacy_encode_span(
                    input.as_ptr(),
                    length,
                    scratch.cast(),
                    scratch_bytes,
                    scratch,
                    scratch_bytes
                ),
                RANGE
            );
        }
    }

    #[test]
    fn lz4_block_writer_span_checks_caller_owned_scratch() {
        let plain = [32_u8; 256];
        let mut output = [0_u8; 256];
        let mut positions = vec![0_u32; opfs_core::lz4::MATCH_SLOTS];
        let scratch = positions.as_mut_ptr();
        let bytes = size_of_val(&*positions) as u32;
        // SAFETY: the initialized input, output and position buffers are owned here and disjoint.
        let encode = |destination: *mut u8, scratch: *mut u32, bytes| unsafe {
            opfs_lz4_encode_span(plain.as_ptr(), 256, destination, 256, scratch, bytes)
        };
        assert_eq!(encode(output.as_mut_ptr(), scratch, bytes - 4), RANGE);
        // The rejected scratch overlaps the destination. The call performs no dereference.
        assert_eq!(encode(scratch.cast(), scratch, bytes), RANGE);
        let written = encode(output.as_mut_ptr(), scratch, bytes);
        assert!(written > 0 && written < 256);
        let mut decoded = [0_u8; 256];
        assert_eq!(
            opfs_lz4_decode(
                output.as_ptr(),
                written as usize,
                std::ptr::null(),
                0,
                decoded.as_mut_ptr(),
                256
            ),
            OK
        );
        assert_eq!(decoded, plain);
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
