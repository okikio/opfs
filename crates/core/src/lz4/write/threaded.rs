//! Incremental encoding with one reusable batch of independent blocks.

use super::{
    EncodeDictionary, EncodeError, EncodeLimits, EncodeOptions, EncodeProgress, EncodeStep, EncodeStrategy,
    FrameEncoder, FrameStatus, Packet, ParallelEncodeError, XxHash32, admit_packet, check_offer, dictionary_suffix,
    footer, header,
    parallel::{MAX_WORKERS, Scratch},
    snapshot_history,
};
use std::{thread, vec::Vec};

/// One modern independent LZ4 frame written through bounded transport spans.
///
/// At most one batch of one to four plaintext blocks and their compression scratch is retained.
/// Workers borrow the owned batch only inside a step. No worker survives a return to the caller.
#[derive(Debug)]
pub struct ParallelFrameEncoder {
    mode: Mode,
}

#[derive(Debug)]
enum Mode {
    Sequential(FrameEncoder<'static>),
    Parallel(Writer),
}

impl ParallelFrameEncoder {
    /// Open a writer without allocating block buffers or starting workers.
    /// Stored mode and one-worker requests use the sequential state.
    /// # Errors
    /// Refuses unsupported worker counts or invalid descriptor and header limits.
    pub fn new(options: EncodeOptions, limits: EncodeLimits, workers: usize) -> Result<Self, ParallelEncodeError> {
        Self::with_dictionary(options, limits, workers, EncodeDictionary { id: None, bytes: &[] })
    }

    /// Snapshot one preset suffix for the entire stream. All scoped lanes borrow it for a batch.
    /// # Errors
    /// Refuses invalid worker counts, framing limits or a history allocation failure.
    pub fn with_dictionary(
        options: EncodeOptions,
        limits: EncodeLimits,
        workers: usize,
        dictionary: EncodeDictionary<'_>,
    ) -> Result<Self, ParallelEncodeError> {
        Self::open_mode(options, limits, workers, dictionary, false)
    }

    /// Open a linked writer. Each batch borrows its previous plaintext before compressing in parallel.
    /// # Errors
    /// Refuses invalid worker counts, framing limits, or a history allocation failure.
    pub fn linked(
        options: EncodeOptions,
        limits: EncodeLimits,
        workers: usize,
        dictionary: EncodeDictionary<'_>,
    ) -> Result<Self, ParallelEncodeError> {
        Self::open_mode(options, limits, workers, dictionary, true)
    }

    fn open_mode(
        options: EncodeOptions,
        limits: EncodeLimits,
        workers: usize,
        dictionary: EncodeDictionary<'_>,
        linked: bool,
    ) -> Result<Self, ParallelEncodeError> {
        if !(1..=MAX_WORKERS).contains(&workers) {
            return Err(ParallelEncodeError::WorkerCount);
        }
        let mode = if workers == 1 || options.strategy == EncodeStrategy::Stored {
            Mode::Sequential(if linked {
                FrameEncoder::owned_linked(options, limits, dictionary)?
            } else {
                FrameEncoder::owned_with_dictionary(options, limits, dictionary)?
            })
        } else {
            Mode::Parallel(Writer::open(options, limits, workers, dictionary, linked)?)
        };
        Ok(Self { mode })
    }

    /// Return the cumulative admitted plaintext, packet sizes and block counts.
    #[must_use]
    pub const fn progress(&self) -> EncodeProgress {
        match &self.mode {
            Mode::Sequential(writer) => writer.progress(),
            Mode::Parallel(writer) => writer.progress,
        }
    }

    /// Offer a transport span. The caller may supply new input after an Input result, or
    /// resubmit the unconsumed suffix after Output. Preserve finality when resubmitting a
    /// final suffix. A partial batch may wait for more input before producing a packet.
    /// # Errors
    /// An error is terminal and invalidates output written in that call. Earlier successful
    /// calls can still hold a prefix of an incomplete frame.
    pub fn step(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        final_input: bool,
    ) -> Result<EncodeStep, ParallelEncodeError> {
        match &mut self.mode {
            Mode::Sequential(writer) => Ok(writer.step(input, output, final_input)?),
            Mode::Parallel(writer) => writer.step(input, output, final_input),
        }
    }
}

#[derive(Debug, Default)]
struct Block {
    plain: Vec<u8>,
    scratch: Option<Scratch>,
    compressed: Option<usize>,
}

impl Block {
    fn fill(&mut self, bytes: &[u8], block_bytes: usize) -> Result<usize, EncodeError> {
        let count = bytes.len().min(block_bytes - self.plain.len());
        let end = self.plain.len() + count;
        if end > self.plain.capacity() {
            let size = end.next_power_of_two().min(block_bytes);
            self.plain
                .try_reserve_exact(size - self.plain.len())
                .map_err(|_| EncodeError::Scratch)?;
        }
        self.plain.extend_from_slice(&bytes[..count]);
        Ok(count)
    }

    fn prepare(&mut self, history: &[u8]) {
        self.compressed = self
            .scratch
            .as_mut()
            .and_then(|scratch| scratch.encode(&self.plain, history));
    }

    fn candidate(&self) -> &[u8] {
        self.scratch.as_ref().map_or(&[], |scratch| &scratch.candidate)
    }
}

#[derive(Debug)]
struct Writer {
    options: EncodeOptions,
    limits: EncodeLimits,
    progress: EncodeProgress,
    workers: usize,
    batch: Vec<Block>,
    history: Vec<u8>,
    linked: bool,
    staged: usize,
    cursor: usize,
    prepared: bool,
    pending: Option<Packet>,
    hash: XxHash32,
    final_remaining: Option<usize>,
    footer: bool,
    failed: bool,
}

impl Writer {
    fn open(
        options: EncodeOptions,
        limits: EncodeLimits,
        workers: usize,
        dictionary: EncodeDictionary<'_>,
        linked: bool,
    ) -> Result<Self, EncodeError> {
        let packet = header(options, limits.input_bytes, dictionary.id, linked)?;
        let mut progress = EncodeProgress::default();
        admit_packet(&mut progress, limits.output_bytes, &packet)?;
        let mut batch = Vec::new();
        batch.try_reserve_exact(workers).map_err(|_| EncodeError::Scratch)?;
        batch.resize_with(workers, Block::default);
        Ok(Self {
            options,
            limits,
            progress,
            workers,
            batch,
            history: snapshot_history(dictionary.bytes)?,
            linked,
            staged: 0,
            cursor: 0,
            prepared: false,
            pending: Some(packet),
            hash: XxHash32::new(),
            final_remaining: None,
            footer: false,
            failed: false,
        })
    }

    fn step(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<EncodeStep, ParallelEncodeError> {
        if self.failed {
            return Err(EncodeError::Failed.into());
        }
        let result = check_offer(
            self.options,
            self.limits,
            self.progress,
            self.final_remaining,
            input.len(),
            final_input,
        )
        .map_err(ParallelEncodeError::from)
        .and_then(|()| self.drive(input, output, final_input));
        match result {
            Ok(step) => {
                self.progress.input_bytes += step.read;
                if final_input {
                    self.final_remaining = Some(input.len() - step.read);
                }
                Ok(step)
            }
            Err(reason) => {
                self.failed = true;
                // No scoped worker remains. A terminal writer need not retain failed staging.
                self.batch.clear();
                self.pending = None;
                Err(reason)
            }
        }
    }

    fn drive(&mut self, input: &[u8], output: &mut [u8], final_input: bool) -> Result<EncodeStep, ParallelEncodeError> {
        let (mut read, mut written) = (0, 0);
        let status = loop {
            if let Some(packet) = &mut self.pending {
                let block = &self.batch[self.cursor];
                written += packet.drain(&block.plain, block.candidate(), &mut output[written..]);
                if packet.emitted < packet.len() {
                    break FrameStatus::Output;
                }
                self.pending = None;
                if self.prepared {
                    self.batch[self.cursor].plain.clear();
                    self.cursor += 1;
                    if self.cursor == self.staged {
                        self.cursor = 0;
                        self.staged = 0;
                        self.prepared = false;
                    }
                }
            }
            if self.footer {
                self.batch.clear();
                break FrameStatus::Done;
            }
            if self.prepared {
                self.select_packet()?;
                continue;
            }

            let completed = self.progress.compressed_blocks + self.progress.stored_blocks;
            let available = self.workers.min(self.limits.blocks - completed);
            while self.staged < available && read < input.len() {
                let block = &mut self.batch[self.staged];
                read += block.fill(&input[read..], self.options.block_bytes)?;
                if block.plain.len() == self.options.block_bytes {
                    self.staged += 1;
                }
            }
            let eof = final_input && read == input.len();
            if eof && self.staged < available && !self.batch[self.staged].plain.is_empty() {
                self.staged += 1;
            }
            if self.staged > 0 && (eof || self.staged == available) {
                self.prepare_batch()?;
            } else if read < input.len() {
                return Err(EncodeError::BlockLimit.into());
            } else if eof {
                self.admit(footer(self.options.content_checksum, &self.hash))?;
                self.footer = true;
            } else {
                break FrameStatus::Input;
            }
        };
        Ok(EncodeStep { read, written, status })
    }

    fn admit(&mut self, packet: Packet) -> Result<(), EncodeError> {
        admit_packet(&mut self.progress, self.limits.output_bytes, &packet)?;
        self.pending = Some(packet);
        Ok(())
    }

    fn select_packet(&mut self) -> Result<(), EncodeError> {
        let block = &self.batch[self.cursor];
        if self.options.content_checksum {
            self.hash.update(&block.plain);
        }
        let compressed = block.compressed;
        let payload = compressed.map_or(&block.plain[..], |length| &block.candidate()[..length]);
        self.admit(Packet::block(
            payload,
            compressed.is_some(),
            self.options.block_checksum,
        ))?;
        if compressed.is_some() {
            self.progress.compressed_blocks += 1;
        } else {
            self.progress.stored_blocks += 1;
        }
        Ok(())
    }

    /// Allocate before launching any thread. Scoped workers borrow distinct blocks and are joined
    /// before a packet can be admitted or Rust returns the borrowed transport spans.
    fn prepare_batch(&mut self) -> Result<(), ParallelEncodeError> {
        let batch = &mut self.batch[..self.staged];
        let history = &self.history;
        for block in batch.iter_mut() {
            if block.plain.len() >= 13 && block.scratch.is_none() {
                block.scratch = Some(Scratch::new(block.plain.len())?);
            }
        }
        let (last, other) = batch.split_last_mut().expect("admitted batch");
        thread::scope(|scope| {
            let mut handles = [const { None }; MAX_WORKERS - 1];
            let mut result = Ok(());
            let mut prior = &history[..];
            for (slot, block) in handles.iter_mut().zip(other) {
                // Borrow the preceding plaintext without aliasing the mutable candidate or receipt.
                let Block {
                    plain,
                    scratch,
                    compressed,
                } = block;
                let plain = plain.as_slice();
                let window = prior;
                if self.linked {
                    prior = dictionary_suffix(plain);
                }
                match thread::Builder::new().spawn_scoped(scope, move || {
                    *compressed = scratch.as_mut().and_then(|scratch| scratch.encode(plain, window));
                }) {
                    Ok(worker) => *slot = Some(worker),
                    Err(_) => {
                        result = Err(ParallelEncodeError::Worker);
                        break;
                    }
                }
            }
            if result.is_ok() {
                last.prepare(prior);
            }
            for worker in handles.into_iter().flatten() {
                if worker.join().is_err() {
                    result = Err(ParallelEncodeError::Worker);
                }
            }
            result
        })?;
        // All lanes are joined. Keep only the suffix that the next batch can reference.
        if self.linked && last.plain.len() == self.options.block_bytes {
            let suffix = dictionary_suffix(&last.plain);
            self.history.clear();
            self.history
                .try_reserve_exact(suffix.len())
                .map_err(|_| EncodeError::Scratch)?;
            self.history.extend_from_slice(suffix);
        }
        self.prepared = true;
        Ok(())
    }
}
