//! The whole-member BZip2 protocol shared by C ABI, Node-API and Wasm.

use super::stream::{Decoder, Error, Limits, Need};
use alloc::{vec, vec::Vec};

/// Maximum input or output span.
pub const SPAN: usize = 65536;
/// Eight little-endian u64 limits.
pub const LIMIT_BYTES: usize = 64;
/// Nine little-endian u64 fields describing a successful step.
pub const RECEIPT_BYTES: usize = 72;

/// Own the Rust cursor and one output span. A failed step publishes neither output nor a receipt.
#[derive(Clone, Debug)]
pub struct Streaming {
    decoder: Decoder,
    staging: Vec<u8>,
}

impl Streaming {
    /// Open with limits ordered as source, decoded work, output, block size/count, workspace, steps and output span.
    /// # Errors
    /// Refuses malformed limits or insufficient workspace.
    pub fn new(packed: &[u8]) -> Result<Self, i32> {
        if packed.len() != LIMIT_BYTES {
            return Err(-2);
        }
        let mut limits = [0; 8];
        for (word, bytes) in limits.iter_mut().zip(packed.chunks_exact(8)) {
            *word = u64::from_le_bytes(bytes.try_into().expect("exact word width"));
        }
        let [
            input_bytes,
            decoded_bytes,
            output_bytes,
            block_bytes,
            blocks,
            memory_bytes,
            steps,
            span,
        ] = limits;
        let span = usize::try_from(span).map_err(|_| -2)?;
        if span > SPAN {
            return Err(-2);
        }
        let memory_bytes = usize::try_from(memory_bytes)
            .map_err(|_| -2)?
            .checked_sub(span)
            .ok_or(-10)?;
        let limits = Limits {
            input_bytes,
            decoded_bytes,
            output_bytes,
            block_bytes: u32::try_from(block_bytes).map_err(|_| -2)?,
            blocks: u32::try_from(blocks).map_err(|_| -2)?,
            memory_bytes,
            steps,
        };
        Ok(Self {
            decoder: Decoder::new(limits).map_err(error_status)?,
            staging: vec![0; span],
        })
    }

    /// Step over a finite input and output span. Return verified bytes and the receipt together.
    /// # Errors
    /// Refuses invalid span sizes, invalid source framing and exhausted work.
    pub fn step(
        &mut self,
        input: &[u8],
        capacity: usize,
        final_input: bool,
    ) -> Result<(i32, [u8; RECEIPT_BYTES], &[u8]), i32> {
        if input.len() > SPAN || capacity > self.staging.len() {
            return Err(-2);
        }
        let step = self
            .decoder
            .step(input, &mut self.staging[..capacity], final_input)
            .map_err(error_status)?;
        let progress = self.decoder.progress();
        let (status, block_output) = match step.need {
            Need::Input => (0, 0),
            Need::Output => (1, 0),
            Need::Done => (2, 0),
            Need::Yield => (3, 0),
            Need::Block { bytes } => (4, bytes),
        };
        let words = [
            step.read as u64,
            step.written as u64,
            progress.decoded_bytes,
            progress.steps,
            (self.decoder.workspace_bytes() + self.staging.len()) as u64,
            u64::from(progress.block_bytes),
            u64::from(progress.blocks),
            u64::from(progress.verified_blocks),
            block_output,
        ];
        let mut receipt = [0; RECEIPT_BYTES];
        for (chunk, word) in receipt.chunks_exact_mut(8).zip(words) {
            chunk.copy_from_slice(&word.to_le_bytes());
        }
        Ok((status, receipt, &self.staging[..step.written]))
    }
}

fn error_status(error: Error) -> i32 {
    match error {
        Error::Budget => -10,
        Error::Header => -32,
        Error::Marker => -33,
        Error::Origin => -34,
        Error::Alphabet => -35,
        Error::Selectors => -36,
        Error::Huffman => -37,
        Error::Block(code) => super::ERROR_BASE - code,
        Error::BlockChecksum => -38,
        Error::StreamChecksum => -39,
        Error::Randomized => -40,
        Error::Padding => -41,
        Error::Trailing => -42,
        Error::Truncated => -43,
        Error::FinalInput => -2,
        Error::Failed => -1,
    }
}
