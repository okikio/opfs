//! Prepare deterministic BZh1 blocks from complete plaintext spans.

use super::{EncodeError, charge, zeroed};
use crate::bzip::{Counters, crc_repeat};
use alloc::vec::Vec;

/// Four plaintext bytes can occupy five transformed bytes after the first run-length pass.
pub(super) const fn transform_capacity(length: usize) -> usize {
    length + length / 4
}

/// Packet inputs borrowed from one owned preparation workspace.
pub(super) struct Block<'a> {
    pub origin: usize,
    pub checksum: u32,
    pub alphabet: &'a [u8],
    pub symbols: &'a [u16],
}

#[derive(Clone, Debug)]
pub(super) struct Blocks {
    run: Vec<u8>,
    order: Vec<u32>,
    next: Vec<u32>,
    ranks: Vec<u32>,
    renumber: Vec<u32>,
    counts: Vec<u32>,
    symbols: Vec<u16>,
    present: [bool; 256],
    alphabet: [u8; 256],
    mtf: [u8; 256],
}

impl Blocks {
    pub(super) fn new(capacity: usize) -> Result<Self, EncodeError> {
        Ok(Self {
            run: zeroed(capacity)?,
            order: zeroed(capacity)?,
            next: zeroed(capacity)?,
            ranks: zeroed(capacity)?,
            renumber: zeroed(capacity)?,
            counts: zeroed(capacity.max(256))?,
            symbols: zeroed(capacity + 1)?,
            present: [false; 256],
            alphabet: [0; 256],
            mtf: [0; 256],
        })
    }

    /// Heap ranges only. The writer accounts for the arrays embedded in its own state.
    pub(super) const fn heap_bytes(capacity: usize) -> usize {
        let counts = if capacity > 256 { capacity } else { 256 };
        capacity * (1 + 4 * size_of::<u32>()) + counts * size_of::<u32>() + 2 * (capacity + 1)
    }

    pub(super) fn prepare(&mut self, plain: &[u8], work: &mut Counters) -> Result<Block<'_>, EncodeError> {
        charge(work, plain.len() * 2)?;
        let mut checksum = u32::MAX;
        let (mut at, mut length) = (0, 0);
        self.present.fill(false);
        while at < plain.len() {
            let byte = plain[at];
            let limit = (at + 259).min(plain.len());
            let mut end = at + 1;
            while end < limit && plain[end] == byte {
                end += 1;
            }
            let run = end - at;
            checksum = crc_repeat(checksum, byte, run as u32);
            self.present[usize::from(byte)] = true;
            if run >= 4 {
                let count = run - 4;
                self.run[length..length + 4].fill(byte);
                self.run[length + 4] = count as u8;
                self.present[count] = true;
                length += 5;
            } else {
                self.run[length..length + run].fill(byte);
                length += run;
            }
            at = end;
        }
        self.sort(length, work)?;
        self.symbols(length, checksum ^ u32::MAX, work)
    }

    /// Stable cyclic order from successively doubled prefixes. Both index arrays are reused.
    fn sort(&mut self, length: usize, work: &mut Counters) -> Result<(), EncodeError> {
        let run = &self.run[..length];
        let counts = &mut self.counts;
        charge(work, 3 * length + 256)?;
        counts[..256].fill(0);
        for &byte in run {
            counts[usize::from(byte)] += 1;
        }
        starts(&mut counts[..256]);
        for (i, &byte) in run.iter().enumerate() {
            let bucket = &mut counts[usize::from(byte)];
            self.order[*bucket as usize] = i as u32;
            *bucket += 1;
        }
        let (mut classes, mut last) = (0, None);
        for &index in &self.order[..length] {
            let byte = run[index as usize];
            if Some(byte) != last {
                classes += 1;
                last = Some(byte);
            }
            self.ranks[index as usize] = (classes - 1) as u32;
        }
        let mut width = 1;
        while width < length && classes < length {
            charge(work, 3 * length + classes)?;
            counts[..classes].fill(0);
            for &rank in &self.ranks[..length] {
                counts[rank as usize] += 1;
            }
            starts(&mut counts[..classes]);
            // Subtracting width preserves the second-half order. A stable pass on
            // the first-half rank then sorts both halves together.
            for &index in &self.order[..length] {
                let index = index as usize;
                let shifted = if index >= width {
                    index - width
                } else {
                    index + length - width
                };
                let bucket = &mut counts[self.ranks[shifted] as usize];
                self.next[*bucket as usize] = shifted as u32;
                *bucket += 1;
            }
            let mut groups = 1;
            let mut previous = self.next[0] as usize;
            self.renumber[previous] = 0;
            for &index in &self.next[1..length] {
                let index = index as usize;
                if self.ranks[index] != self.ranks[previous]
                    || self.ranks[(index + width) % length] != self.ranks[(previous + width) % length]
                {
                    groups += 1;
                }
                self.renumber[index] = (groups - 1) as u32;
                previous = index;
            }
            core::mem::swap(&mut self.order, &mut self.next);
            core::mem::swap(&mut self.ranks, &mut self.renumber);
            width *= 2;
            classes = groups;
        }
        Ok(())
    }

    fn symbols(&mut self, length: usize, checksum: u32, work: &mut Counters) -> Result<Block<'_>, EncodeError> {
        let mut alphabet_size = 0;
        for (byte, &used) in self.present.iter().enumerate() {
            if used {
                self.alphabet[alphabet_size] = byte as u8;
                alphabet_size += 1;
            }
        }
        let alphabet = &self.alphabet[..alphabet_size];
        let order = &mut self.mtf[..alphabet_size];
        order.copy_from_slice(alphabet);

        let (mut zeros, mut written, mut origin) = (0, 0, 0);
        for (row, &index) in self.order[..length].iter().enumerate() {
            let index = index as usize;
            if index == 0 {
                origin = row;
            }
            let byte = self.run[if index == 0 { length - 1 } else { index - 1 }];
            let rank = order
                .iter()
                .position(|&value| value == byte)
                .expect("transform alphabet");
            charge(work, rank + 1)?;
            if rank == 0 {
                zeros += 1;
                continue;
            }
            flush(&mut self.symbols, &mut written, &mut zeros);
            order[..=rank].rotate_right(1);
            self.symbols[written] = rank as u16 + 1;
            written += 1;
        }
        flush(&mut self.symbols, &mut written, &mut zeros);
        self.symbols[written] = alphabet_size as u16 + 1;
        Ok(Block {
            origin,
            checksum,
            alphabet,
            symbols: &self.symbols[..=written],
        })
    }
}

fn starts(counts: &mut [u32]) {
    let mut total = 0;
    for count in counts {
        let length = *count;
        *count = total;
        total += length;
    }
}

/// Digits one and two, least significant first, become RUNA and RUNB.
fn flush(symbols: &mut [u16], written: &mut usize, zeros: &mut usize) {
    while *zeros != 0 {
        *zeros -= 1;
        symbols[*written] = (*zeros & 1) as u16;
        *zeros >>= 1;
        *written += 1;
    }
}
