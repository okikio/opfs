//! What SQLite needs from the host in a Wasm module: a clock and random bytes.
//!
//! The module imports nothing. The caller gives both before a call. So every host can load the file, also with a plain
//! `import`, and SQLite sees one time for a whole statement, as it promises.

use std::alloc::{GlobalAlloc, Layout, System, alloc, dealloc};
use std::arch::wasm32::memory_size;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Mutex, PoisonError};

/// Milliseconds since 1970, as the caller gave them.
static NOW: AtomicI64 = AtomicI64::new(0);
/// Random bytes that nothing has used yet. SQLite takes 44 of them one time, and makes the rest itself.
static SEED: Mutex<Vec<u8>> = Mutex::new(Vec::new());
/// The caller refills the seed when it holds fewer bytes than this.
const SEED_BYTES: usize = 64;

/// Sets the clock. Call it before each call that runs SQL. Returns `1` when the module also needs new random bytes.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_now(milliseconds: f64) -> u32 {
    NOW.store(milliseconds as i64, Ordering::Relaxed);
    u32::from(SEED.lock().unwrap_or_else(PoisonError::into_inner).len() < SEED_BYTES)
}

/// Adds `length` random bytes from `pointer`.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_seed(pointer: *const u8, length: usize) {
    if let Some(bytes) = crate::input(pointer, length) {
        SEED.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .extend_from_slice(bytes);
    }
}

/// The bytes of one Wasm memory page.
const PAGE: usize = 65_536;
/// The largest extra step, in bytes.
const MAXIMUM_STEP: usize = 64 * 1024 * 1024;

/// The standard allocator, which grows the memory in larger steps.
///
/// It normally asks for the pages that it needs now. The JavaScript form has no memory that can grow, so it copies all
/// bytes to a new buffer each time. Storing 20 MB took 300 copies of an ever larger memory. Each growth here adds half
/// of the memory again, so the number of copies stays small.
struct Steps;

#[global_allocator]
static ALLOCATOR: Steps = Steps;

// SAFETY: every call goes to the system allocator with the same layout. The extra block is freed before the return.
unsafe impl GlobalAlloc for Steps {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let before = memory_size(0);
        // SAFETY: the caller's contract is the system allocator's.
        let pointer = unsafe { System.alloc(layout) };
        let after = memory_size(0);
        if after > before {
            let step = (after * PAGE / 2).min(MAXIMUM_STEP);
            if let Ok(extra) = Layout::from_size_align(step, 8) {
                // SAFETY: the block has a size above zero. A null result is fine: the memory is only a reserve. The
                // allocator keeps a freed block, because a Wasm memory never shrinks.
                unsafe {
                    let reserve = System.alloc(extra);
                    if !reserve.is_null() {
                        System.dealloc(reserve, extra);
                    }
                }
            }
        }
        pointer
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        // SAFETY: the caller's contract is the system allocator's.
        unsafe { System.dealloc(pointer, layout) };
    }
}

/// Lends `length` bytes of this memory to the caller, or returns null.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_alloc(length: usize) -> *mut u8 {
    match Layout::array::<u8>(length) {
        // SAFETY: the layout has a size above zero.
        Ok(layout) if length > 0 => unsafe { alloc(layout) },
        _ => std::ptr::null_mut(),
    }
}

/// Takes back bytes from [`opfs_sqlite_alloc`], with the same length.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_free(pointer: *mut u8, length: usize) {
    if let (false, Ok(layout)) = (pointer.is_null() || length == 0, Layout::array::<u8>(length)) {
        // SAFETY: the protocol requires a pointer and length from one `opfs_sqlite_alloc` call.
        unsafe { dealloc(pointer, layout) };
    }
}

/// SQLite waits here for a lock. A Wasm database has one connection, so there is nothing to wait for.
#[unsafe(no_mangle)]
extern "C" fn sqlite_wasm_sleep(_microseconds: u32) {}

#[unsafe(no_mangle)]
extern "C" fn sqlite_wasm_now_ms(output: *mut i64) -> i32 {
    // SAFETY: SQLite's port passes a writable integer.
    unsafe { *output = NOW.load(Ordering::Relaxed) };
    0
}

#[unsafe(no_mangle)]
extern "C" fn sqlite_wasm_random(pointer: *mut u8, length: usize) -> i32 {
    let mut seed = SEED.lock().unwrap_or_else(PoisonError::into_inner);
    if seed.len() < length {
        return -1;
    }
    let rest = seed.len() - length;
    // SAFETY: SQLite's port passes `length` writable bytes. The seed drops what it gave, so no byte is used twice.
    unsafe { pointer.copy_from_nonoverlapping(seed[rest..].as_ptr(), length) };
    seed.truncate(rest);
    0
}

/// Local time is UTC. A module that is the same on every host cannot know the host's time zone.
#[unsafe(no_mangle)]
extern "C" fn sqlite_wasm_tz_offset(_seconds: i64, output: *mut i32) -> i32 {
    // SAFETY: SQLite's port passes a writable integer.
    unsafe { *output = 0 };
    0
}
