//! SQLite behind a small C ABI. One source builds the Wasm module, the pure JavaScript form that is made from it, and
//! the native library for `Deno.dlopen`, `bun:ffi` and `node:ffi`. `crates/sqlite-node` wraps it for Node-API.
//!
//! The protocol, version 1: open a connection and get a handle. Each call returns `0` or a SQLite result code, and
//! leaves its answer in the connection's reply buffer: rows, or the text of the error. The caller reads the length and
//! then the bytes. The buffer changes at the next call on the same handle. Handle `0` is never open; it holds the error
//! of a failed open.

// The exports are the C ABI: a foreign caller cannot call an `unsafe fn` differently, and `input` states the pointer
// contract that each export relies on.
#![allow(clippy::not_unsafe_ptr_arg_deref)]

pub mod database;
pub mod frame;
#[cfg(target_family = "wasm")]
mod host;

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use database::{Database, Error};

/// The protocol version that the TypeScript side checks before it uses the engine.
pub const ABI_VERSION: u32 = 1;
/// SQLite's code for a wrong call, used for an unknown handle and a bad range.
const MISUSE: i32 = 21;

/// One handle: its connection and its last reply. A failed open has a reply and no connection.
struct Slot {
    database: Option<Database>,
    reply: Vec<u8>,
}

/// Every open handle. Numbers are not used twice, so an old handle never reaches a newer connection.
struct Slots {
    open: BTreeMap<u32, Slot>,
    next: u32,
}

static SLOTS: Mutex<Slots> = Mutex::new(Slots {
    open: BTreeMap::new(),
    next: 1,
});

/// Locks the table. A panic in another call leaves the table itself complete.
fn slots() -> MutexGuard<'static, Slots> {
    SLOTS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Borrows `length` bytes at `pointer`, or `None` for a null pointer with a length.
fn input<'a>(pointer: *const u8, length: usize) -> Option<&'a [u8]> {
    if length == 0 {
        return Some(&[]);
    }
    if pointer.is_null() {
        return None;
    }
    // SAFETY: the protocol requires readable caller memory that does not change during the call. No slice outlives it.
    Some(unsafe { std::slice::from_raw_parts(pointer, length) })
}

/// Runs `action` on an open connection and keeps its reply or its error text.
fn with(handle: u32, action: impl FnOnce(&mut Database, &mut Vec<u8>) -> Result<(), Error>) -> i32 {
    let mut slots = slots();
    let Some(Slot {
        database: Some(database),
        reply,
    }) = slots.open.get_mut(&handle)
    else {
        return MISUSE;
    };
    reply.clear();
    match action(database, reply) {
        Ok(()) => 0,
        Err(Error { code, message }) => {
            *reply = message.into_bytes();
            code
        }
    }
}

/// The protocol version.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_abi_version() -> u32 {
    ABI_VERSION
}

/// Opens the UTF-8 path, and returns its handle. Returns `0` on failure; the error text is in the reply of handle `0`.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_open(path: *const u8, length: usize, read_only: u32) -> u32 {
    let opened = input(path, length)
        .and_then(|bytes| std::str::from_utf8(bytes).ok())
        .ok_or_else(|| Error {
            code: MISUSE,
            message: "The path is not UTF-8 text.".into(),
        })
        .and_then(|path| Database::open(path, read_only != 0));
    let mut slots = slots();
    match opened {
        Ok(database) => {
            let handle = slots.next;
            slots.next += 1;
            slots.open.insert(
                handle,
                Slot {
                    database: Some(database),
                    reply: Vec::new(),
                },
            );
            handle
        }
        Err(Error { message, .. }) => {
            slots.open.insert(
                0,
                Slot {
                    database: None,
                    reply: message.into_bytes(),
                },
            );
            0
        }
    }
}

/// Runs one statement with its parameters. See [`frame`] for both forms.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_run(
    handle: u32,
    sql: *const u8,
    sql_length: usize,
    parameters: *const u8,
    parameters_length: usize,
) -> i32 {
    let (Some(sql), Some(parameters)) = (input(sql, sql_length), input(parameters, parameters_length)) else {
        return MISUSE;
    };
    with(handle, |database, reply| database.run(sql, parameters, reply))
}

/// Leaves the bytes of the database file in the reply.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_save(handle: u32) -> i32 {
    with(handle, Database::save)
}

/// Replaces an in-memory database with the bytes of a database file.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_restore(handle: u32, bytes: *const u8, length: usize) -> i32 {
    let Some(bytes) = input(bytes, length) else {
        return MISUSE;
    };
    with(handle, |database, _| database.restore(bytes))
}

/// The number of bytes in the reply.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_length(handle: u32) -> usize {
    slots().open.get(&handle).map_or(0, |slot| slot.reply.len())
}

/// Where the reply starts, for a caller that shares this memory. It is valid until the next call on the handle.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_reply(handle: u32) -> *const u8 {
    slots()
        .open
        .get(&handle)
        .map_or(std::ptr::null(), |slot| slot.reply.as_ptr())
}

/// Copies the reply to `output` and returns `0`, or refuses when `length` is not the reply's length.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_read(handle: u32, output: *mut u8, length: usize) -> i32 {
    let slots = slots();
    match slots.open.get(&handle) {
        Some(slot) if slot.reply.len() == length && (length == 0 || !output.is_null()) => {
            if length > 0 {
                // SAFETY: the protocol requires `length` writable bytes that belong to the caller.
                unsafe { output.copy_from_nonoverlapping(slot.reply.as_ptr(), length) };
            }
            0
        }
        _ => MISUSE,
    }
}

/// Closes the connection. An unknown handle is refused.
#[unsafe(no_mangle)]
pub extern "C" fn opfs_sqlite_close(handle: u32) -> i32 {
    if handle != 0 && slots().open.remove(&handle).is_some() {
        0
    } else {
        MISUSE
    }
}
