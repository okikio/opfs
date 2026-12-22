//! A native BZh1 cursor that joins every batch before returning a transport step.

use super::{
    Bits, Blocks, Counters, EMPTY_BYTES, EncodeError, EncodeLimits, EncodeProgress, INPUT_BLOCK_BYTES, MAX_LANES,
    PACKET_BYTES, ParallelEncodeError, STACK_BYTES, batch_width, footer, frame, framing_grant, preparation_grant,
    transform_capacity, visit_prepared,
};
use crate::bzip::write::{EncodeNeed, EncodeStep, OUTPUT_SPAN};
use core::mem::size_of;
use std::vec::Vec;

/// An incremental BZh1 writer retaining one bounded batch and its encoded bytes.
///
/// Each step borrows only its input and output offers. Native threads borrow the owned plaintext batch,
/// and join before framing starts. The writer can drain an encoded batch over several calls.
#[derive(Debug)]
pub struct ParallelWriter {
    limits: EncodeLimits,
    progress: EncodeProgress,
    work: Counters,
    requested: usize,
    peak: usize,
    plain: Vec<u8>,
    slots: Vec<Blocks>,
    bits: Option<Bits>,
    combined: u32,
    final_remaining: Option<usize>,
    footer: bool,
    failed: bool,
}

impl ParallelWriter {
    /// Open without allocating a batch or starting any threads.
    /// # Errors
    /// Refuses a worker count outside one to four or a workspace too short for the fixed state.
    pub fn new(limits: EncodeLimits, workers: usize) -> Result<Self, ParallelEncodeError> {
        if !(1..=MAX_LANES).contains(&workers) {
            return Err(ParallelEncodeError::WorkerCount);
        }
        if limits.memory_bytes < size_of::<Self>() {
            return Err(EncodeError::Budget.into());
        }
        Ok(Self {
            limits,
            progress: EncodeProgress::default(),
            work: Counters {
                max_steps: limits.steps,
                ..Counters::default()
            },
            requested: workers,
            peak: 0,
            plain: Vec::new(),
            slots: Vec::new(),
            bits: None,
            combined: 0,
            final_remaining: None,
            footer: false,
            failed: false,
        })
    }

    /// Cumulative receipt after the last successful step.
    #[must_use]
    pub const fn progress(&self) -> EncodeProgress {
        self.progress
    }

    /// Peak number of simultaneous block preparations. Empty members use zero lanes.
    #[must_use]
    pub const fn lanes(&self) -> usize {
        self.peak
    }

    /// Logical owned workspace, including the stack reservation for admitted native lanes.
    #[must_use]
    pub fn workspace_bytes(&self) -> usize {
        self.bits.as_ref().map_or(size_of::<Self>(), |bits| {
            if self.slots.is_empty() {
                size_of::<Self>() + bits.bytes.len()
            } else {
                workspace(self.slots.len())
            }
        })
    }

    /// Consume an offered source span and fill the available destination prefix.
    /// Only mark a span ending at physical EOF as final. Re-offer its unconsumed suffix with the same flag.
    /// # Errors
    /// Refusal retires the cursor, joins any scoped threads, and leaves the returned destination as scratch.
    /// Earlier successful steps may hold the prefix of an incomplete member.
    pub fn step(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
    ) -> Result<EncodeStep, ParallelEncodeError> {
        if self.failed {
            return Err(EncodeError::Failed.into());
        }
        let (prior, prior_peak) = (self.progress, self.peak);
        let result = if self
            .final_remaining
            .is_some_and(|size| !final_input || size != input.len())
        {
            Err(EncodeError::FinalInput.into())
        } else if input.len() as u64
            > self.limits.input_bytes.min(self.limits.decoded_bytes) - self.progress.input_bytes
        {
            Err(EncodeError::Budget.into())
        } else {
            self.drive(input, output, final_input)
        };
        match result {
            Ok(step) => {
                self.progress.input_bytes += step.read as u64;
                self.progress.output_bytes += step.written as u64;
                self.progress.steps = self.work.steps;
                if final_input {
                    self.final_remaining = Some(input.len() - step.read);
                }
                Ok(step)
            }
            Err(error) => {
                self.failed = true;
                self.progress = prior;
                self.peak = prior_peak;
                self.plain = Vec::new();
                self.slots = Vec::new();
                self.bits = None;
                Err(error)
            }
        }
    }

    fn drive(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<EncodeStep, ParallelEncodeError> {
        let mut read = 0;
        if !self.footer && self.bits.as_ref().is_none_or(|bits| bits.available() == 0) {
            if !input.is_empty() && self.bits.is_none() {
                self.open_batch()?;
            }
            if !self.slots.is_empty() {
                let width = self.width();
                let target = width * INPUT_BLOCK_BYTES;
                read = input.len().min(target - self.plain.len());
                self.plain.extend_from_slice(&input[..read]);
                let final_span_consumed = final_input && read == input.len();
                if !self.plain.is_empty() && (self.plain.len() == target || final_span_consumed) {
                    self.prepare()?;
                } else if read < input.len() {
                    return Err(EncodeError::Budget.into());
                } else if !final_span_consumed {
                    return Ok(EncodeStep {
                        read,
                        written: 0,
                        need: EncodeNeed::Input,
                    });
                } else {
                    self.finish()?;
                }
            } else if final_input {
                self.finish()?;
            } else {
                return Ok(EncodeStep {
                    read,
                    written: 0,
                    need: EncodeNeed::Input,
                });
            }
        }
        let bits = self.bits.as_mut().expect("a prepared batch or member footer");
        let written = bits.available().min(output.len()).min(OUTPUT_SPAN);
        if written as u64 > self.limits.output_bytes - self.progress.output_bytes {
            return Err(EncodeError::Budget.into());
        }
        bits.drain(&mut output[..written]);
        let need = if bits.available() != 0 {
            EncodeNeed::Output
        } else if self.footer {
            EncodeNeed::Done
        } else if !final_input && read == input.len() {
            EncodeNeed::Input
        } else {
            EncodeNeed::Yield
        };
        Ok(EncodeStep { read, written, need })
    }

    fn open_batch(&mut self) -> Result<(), EncodeError> {
        let (_, framed) = grants();
        let count = self
            .requested
            .min(self.limits.blocks as usize)
            .min(batch_width(self.work.max_steps.saturating_sub(32), framed));
        let width = (1..=count)
            .rev()
            .find(|&width| workspace(width) <= self.limits.memory_bytes)
            .ok_or(EncodeError::Budget)?;
        self.plain
            .try_reserve_exact(width * INPUT_BLOCK_BYTES)
            .map_err(|_| EncodeError::Allocation)?;
        self.slots
            .try_reserve_exact(width)
            .map_err(|_| EncodeError::Allocation)?;
        for _ in 0..width {
            self.slots.push(Blocks::new(transform_capacity(INPUT_BLOCK_BYTES))?);
        }
        self.bits = Some(Bits::new(width * PACKET_BYTES)?);
        Ok(())
    }

    fn width(&self) -> usize {
        let (_, framed) = grants();
        // Width stays fixed while accumulating input because no frame work runs between fills.
        let header = if self.progress.blocks == 0 { 32 } else { 0 };
        let remaining = (self.work.max_steps - self.work.steps).saturating_sub(header);
        batch_width(remaining, framed)
            .min(self.slots.len())
            .min((self.limits.blocks - self.progress.blocks) as usize)
    }

    fn prepare(&mut self) -> Result<(), ParallelEncodeError> {
        let bits = self.bits.as_mut().expect("admitted batch packet");
        if self.progress.blocks == 0 {
            bits.write(32, 0x425a_6831, &mut self.work)?;
        }
        let count = self.plain.len().div_ceil(INPUT_BLOCK_BYTES);
        let (grant, _) = grants();
        let combined = &mut self.combined;
        visit_prepared(
            &self.plain,
            &mut self.slots[..count],
            grant,
            &mut self.work,
            |block, work| {
                frame(bits, &block, work)?;
                *combined = combined.rotate_left(1) ^ block.checksum;
                Ok(())
            },
        )?;
        self.peak = self.peak.max(count);
        self.progress.blocks += count as u32;
        self.plain.clear();
        Ok(())
    }

    fn finish(&mut self) -> Result<(), EncodeError> {
        if self.bits.is_none() {
            if size_of::<Self>() + EMPTY_BYTES > self.limits.memory_bytes {
                return Err(EncodeError::Budget);
            }
            let mut bits = Bits::new(EMPTY_BYTES)?;
            bits.write(32, 0x425a_6831, &mut self.work)?;
            self.bits = Some(bits);
        }
        footer(
            self.bits.as_mut().expect("member header"),
            self.combined,
            &mut self.work,
        )?;
        self.footer = true;
        Ok(())
    }
}

fn grants() -> (u64, u64) {
    let capacity = transform_capacity(INPUT_BLOCK_BYTES);
    let grant = preparation_grant(capacity);
    (grant, framing_grant(grant, capacity))
}

fn workspace(width: usize) -> usize {
    let capacity = transform_capacity(INPUT_BLOCK_BYTES);
    size_of::<ParallelWriter>()
        + width * (INPUT_BLOCK_BYTES + PACKET_BYTES + size_of::<Blocks>() + Blocks::heap_bytes(capacity))
        + if width > 1 { width * STACK_BYTES } else { 0 }
}
