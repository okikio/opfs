//! Bounded complete LZMA-Alone frames over caller-provided slices.

use super::{Counters, DECISIONS, DECODED, Frame, Lzma, OUTPUT, OUTPUT_SIZE, STEPS, SYMBOL_SIZE, Status, Termination};

pub(crate) const MAX_EXACT_DICTIONARY_BYTES: usize = 8 << 20;

/// Why a complete LZMA-Alone frame could not be decoded.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AloneError {
    /// The 13-byte header or its properties are invalid.
    Header,
    /// The literal context profile exceeds the supported lc+lp limit.
    Profile,
    /// The decoded size disagrees with the header or the destination.
    Size,
    /// The end marker or size termination left unread packed bytes.
    Trailing,
    /// Dictionary allocation, range decisions or decoder work exceeded its limit.
    Limit,
    /// The range decoder rejected this frame.
    Kernel(i32),
}

/// Decode one LZMA-Alone frame into an exact-size destination. The default
/// profile admits up to 8 MiB of dictionary, 64 Mi range decisions and 128 Mi
/// decoder steps. An unknown-size header requires an end marker. All packed
/// input must be consumed for either termination mode.
///
/// # Errors
/// Reports invalid framing, a size disagreement, or exhausted work limits.
/// The caller must treat the destination as scratch until the call succeeds.
pub fn decode_alone(input: &[u8], output: &mut [u8]) -> Result<(), AloneError> {
    let (header, packed) = input.split_first_chunk::<13>().ok_or(AloneError::Header)?;
    let dictionary = u32::from_le_bytes(header[1..5].try_into().unwrap()).max(4096) as usize;
    let declared = u64::from_le_bytes(header[5..].try_into().unwrap());
    decode_exact(
        packed,
        output,
        header[0],
        dictionary,
        (declared != u64::MAX).then_some(declared),
    )
}

/// Decode an exact output extent. Only LZMA-Alone with a known size may omit the marker.
pub(crate) fn decode_exact(
    mut packed: &[u8],
    output: &mut [u8],
    properties: u8,
    dictionary: usize,
    optional_marker_size: Option<u64>,
) -> Result<(), AloneError> {
    let contexts = properties % 9 + (properties / 9) % 5;
    if properties >= 225 {
        return Err(AloneError::Header);
    }
    if contexts > 4 {
        return Err(AloneError::Profile);
    }

    if dictionary > MAX_EXACT_DICTIONARY_BYTES {
        return Err(AloneError::Limit);
    }
    let size = output.len() as u64;
    if optional_marker_size.is_some_and(|declared| declared != size) {
        return Err(AloneError::Size);
    }

    let mut decoder = Lzma::new(dictionary).ok_or(AloneError::Limit)?;
    let mut counters = Counters {
        // Reserve the work to initialize the probability model before decoding.
        steps: 1846 + (768 << contexts),
        max_steps: 128 << 20,
        max_decisions: 64 << 20,
        ..Counters::default()
    };
    decoder.properties(properties);
    check(decoder.initialize(packed, &mut counters))?;
    packed = &packed[counters.consumed as usize..];

    let mut frame = Frame {
        size: Some(size),
        optional: optional_marker_size.is_some(),
        exhausted: true,
        ..Frame::default()
    };
    let mut marker = [0];
    let mut written = 0;
    while decoder.termination() == Termination::Pending {
        frame.start_steps = counters.steps;
        let remaining = &mut output[written..];
        counters.decoded_left = remaining.len() as u64;
        counters.output_left = remaining.len() as u64;
        // Give the kernel space to enter its terminal check even when the
        // destination is full. The exact size and zero allowances forbid writes.
        let span = if remaining.is_empty() { &mut marker } else { remaining };
        check(decoder.run(packed, span, &frame, &mut counters))?;
        packed = &packed[counters.consumed as usize..];
        written += counters.written as usize;
    }
    if written != output.len() {
        return Err(AloneError::Size);
    }
    if !packed.is_empty() {
        return Err(AloneError::Trailing);
    }
    Ok(())
}

fn check(status: Status) -> Result<(), AloneError> {
    match status {
        Status::Done => Ok(()),
        Status::Error(STEPS | DECISIONS | DECODED | OUTPUT) => Err(AloneError::Limit),
        Status::Error(SYMBOL_SIZE | OUTPUT_SIZE) => Err(AloneError::Size),
        Status::Error(code) => Err(AloneError::Kernel(code)),
        Status::NeedInput | Status::NeedChunk => Err(AloneError::Kernel(super::ENDED)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lzma_alone_accepts_native_size_termination_only_for_known_size() {
        // liblzma 5.8.4 LZMA1EXT, 4 KiB dictionary, ext_flags = 0.
        // xz --format=lzma -dc independently reproduced all 20 bytes.
        let mut packed = [
            0x5d, 0, 0x10, 0, 0, 0x14, 0, 0, 0, 0, 0, 0, 0, 0, 0x30, 0x9d, 0x4a, 0xd5, 0x93, 0xd5, 0xe0, 0xf6, 0x77,
            0x25, 0xd7, 0x3b, 0x9a, 0xb0, 0x38, 0x45, 0xde, 0xb3, 0xb5, 0x7a, 0x9a, 0xe4, 0xee, 0x8a, 0,
        ];
        let mut output = [0; 20];
        assert_eq!(decode_alone(&packed, &mut output), Ok(()));
        assert_eq!(&output, b"authored XAR oracle\n");

        packed[5..13].fill(0xff);
        assert!(decode_alone(&packed, &mut output).is_err());
    }
}
