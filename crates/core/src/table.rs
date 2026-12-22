//! A table of kernel states that a host names by number.
//!
//! The Wasm and C ABI adapters cannot give a Rust value to their host, so they keep each state here and return a
//! handle. A handle holds the slot index in its low 16 bits and the slot generation in its high 16 bits. Closing a
//! state bumps the generation, so a stale or repeated handle finds nothing instead of another caller's state.
//! Handle `0` is never issued.

use alloc::boxed::Box;
use alloc::vec::Vec;

use crate::bzip::Bzip;
use crate::deflate::binding::{Streaming, StreamingWriter};
use crate::lz4::{
    XxHash32,
    binding::{StreamingEncoder, StreamingFrame, StreamingSequence},
};
use crate::lzma::Lzma;
use crate::{Crc64, Sha256};

/// One kernel state that a handle can name.
#[derive(Clone, Debug)]
pub enum State {
    /// A CRC-64/XZ check.
    Crc64(Crc64),
    /// A SHA-256 digest.
    Sha256(Sha256),
    /// An XXH32 hash, for LZ4 frames.
    Xxh32(XxHash32),
    /// A native frame decoder with bounded LZ4 staging.
    Lz4Frame(Box<StreamingFrame>),
    /// A native sequence decoder with bounded LZ4 staging.
    Lz4Sequence(Box<StreamingSequence>),
    /// An independent modern LZ4 writer.
    Lz4Writer(Box<StreamingEncoder>),
    /// A scoped native writer keeps its own lock once the FFI registry lends out a reference.
    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    Lz4ParallelWriter(std::sync::Arc<std::sync::Mutex<crate::lz4::binding::StreamingParallelEncoder>>),
    /// Match positions reused by independent block jobs.
    Lz4BlockWriter {
        /// Scratch positions are reset for each independent block.
        positions: Box<[u32; crate::lz4::MATCH_SLOTS]>,
        /// Preset bytes that the host supplied when opening the writer.
        history: Vec<u8>,
    },
    /// A BZip2 block decoder.
    Bzip(Box<Bzip>),
    /// A bounded whole-member BZip2 reader.
    BzipStream(Box<crate::bzip::binding::Streaming>),
    /// A bounded whole-member BZh1 writer.
    BzipWriter(Box<crate::bzip::binding::Writing>),
    /// A BZh1 writer that can lend its state without holding the FFI registry lock.
    #[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
    BzipThreadWriter(
        std::sync::Arc<std::sync::Mutex<crate::bzip::binding::Writing<crate::bzip::write::ParallelWriter>>>,
    ),
    /// A BZh1 block preparation slot for a Worker.
    BzipPreparation(Box<crate::bzip::write::Preparation>),
    /// An LZMA or LZMA2 decoder.
    Lzma(Box<Lzma>),
    /// An import-free XAR batch waiting for host reads.
    #[cfg(feature = "xar")]
    XarBatch(Box<crate::xar::binding::BatchSession>),
    /// A raw, zlib or gzip streaming decoder.
    Deflate(Box<Streaming>),
    /// A raw, zlib or gzip streaming stored encoder.
    DeflateWriter(Box<StreamingWriter>),
}

impl State {
    /// Opt in to dictionary requests or answer a request on an LZ4 frame or sequence handle.
    pub fn lz4_dictionary(&mut self, selection: Option<Option<&[u8]>>) -> i32 {
        let result = match (self, selection) {
            (Self::Lz4Frame(reader), None) => reader.enable_dictionaries(),
            (Self::Lz4Sequence(reader), None) => reader.enable_dictionaries(),
            (Self::Lz4Frame(reader), Some(bytes)) => reader.provide_dictionary(bytes),
            (Self::Lz4Sequence(reader), Some(bytes)) => reader.provide_dictionary(bytes),
            _ => return -1,
        };
        result.err().unwrap_or(0)
    }
}

#[derive(Debug)]
struct Slot {
    generation: u16,
    state: Option<State>,
}

/// The most states that can be open at the same time.
pub const MAX_STATES: usize = 0xffff;

/// Open states, indexed by handle.
///
/// `free` lists the indices of closed slots, so opening a state takes constant time even when a host keeps many
/// states open until its garbage collector closes them.
#[derive(Debug, Default)]
pub struct Table {
    slots: Vec<Slot>,
    free: Vec<u16>,
}

impl Table {
    /// An empty table.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            slots: Vec::new(),
            free: Vec::new(),
        }
    }

    /// Stores `state` and returns its handle, or `0` when [`MAX_STATES`] states are open.
    pub fn open(&mut self, state: State) -> u32 {
        let index = match self.free.pop() {
            Some(index) => usize::from(index),
            None if self.slots.len() < MAX_STATES => {
                self.slots.push(Slot {
                    generation: 1,
                    state: None,
                });
                self.slots.len() - 1
            }
            None => return 0,
        };
        let slot = &mut self.slots[index];
        slot.state = Some(state);
        (u32::from(slot.generation) << 16) | (index as u32 + 1)
    }

    /// The open state that `handle` names, or `None` for a stale, closed or unknown handle.
    pub fn get(&mut self, handle: u32) -> Option<&mut State> {
        let index = (handle & 0xffff).checked_sub(1)? as usize;
        let slot = self.slots.get_mut(index)?;
        if u32::from(slot.generation) != handle >> 16 {
            return None;
        }
        slot.state.as_mut()
    }

    /// Closes the state that `handle` names. Returns `false` when there was none.
    pub fn close(&mut self, handle: u32) -> bool {
        if self.get(handle).is_none() {
            return false;
        }
        let index = (handle & 0xffff) as usize - 1;
        let slot = &mut self.slots[index];
        slot.state = None;
        // MAX_STATES keeps every index below 0xffff, so the index fits in u16.
        self.free.push(index as u16);
        // Generation 0 would make some handles equal 0 or reuse an old pair, so skip it.
        slot.generation = slot.generation.checked_add(1).unwrap_or(1);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_closed_handle_names_nothing_even_after_its_slot_is_reused() {
        let mut table = Table::new();
        let first = table.open(State::Crc64(Crc64::new()));
        assert_ne!(first, 0);
        assert!(table.close(first));
        assert!(!table.close(first));
        let second = table.open(State::Sha256(Sha256::new()));
        assert_eq!(second & 0xffff, first & 0xffff);
        assert_ne!(second, first);
        assert!(table.get(first).is_none());
        assert!(matches!(table.get(second), Some(State::Sha256(_))));
        assert!(table.get(0).is_none());
    }

    #[test]
    fn closed_slots_are_reused_before_the_table_grows() {
        let mut table = Table::new();
        let handles: Vec<u32> = (0..4).map(|_| table.open(State::Crc64(Crc64::new()))).collect();
        assert!(table.close(handles[1]));
        assert!(table.close(handles[3]));
        let reused = table.open(State::Crc64(Crc64::new()));
        assert_eq!(reused & 0xffff, handles[3] & 0xffff);
        assert_eq!(table.slots.len(), 4);
    }
}
