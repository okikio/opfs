extern crate std;

use super::*;
use std::{vec, vec::Vec};

fn write_limits(length: usize) -> EncodeLimits {
    EncodeLimits {
        input_bytes: length,
        output_bytes: length + (length / 255) + 64,
        blocks: length.div_ceil(LEGACY_BLOCK_BYTES),
    }
}

fn read_limits(length: usize, wire: usize) -> FrameLimits {
    FrameLimits {
        input_bytes: wire,
        decoded_bytes: length,
        block_bytes: LEGACY_BLOCK_BYTES,
        blocks: length.div_ceil(LEGACY_BLOCK_BYTES),
    }
}

/// Drive an encoder with caller-owned scratch, splitting both input and output.
fn encode(plain: &[u8], input_chunk: usize, output_chunk: usize) -> Vec<u8> {
    let maximum = LEGACY_BLOCK_BYTES.min(plain.len());
    let mut staging = vec![0; maximum];
    let mut candidate = vec![0; maximum.saturating_sub(1)];
    let mut positions = vec![0; MATCH_SLOTS];
    let mut writer =
        FrameEncoder::new_legacy(write_limits(plain.len()), &mut staging, &mut candidate, &mut positions).unwrap();
    let mut wire = Vec::new();
    let mut output = vec![0; output_chunk];
    let mut read = 0;
    let mut end = input_chunk.min(plain.len());
    loop {
        let step = writer.step(&plain[read..end], &mut output, end == plain.len()).unwrap();
        read += step.read;
        wire.extend_from_slice(&output[..step.written]);
        match step.status {
            FrameStatus::Done => break,
            FrameStatus::Output => assert_eq!(step.written, output.len()),
            FrameStatus::Input => {
                assert_eq!(read, end);
                assert!(end < plain.len());
                end = (end + input_chunk).min(plain.len());
            }
        }
    }
    assert_eq!(read, plain.len());
    assert_eq!(writer.progress().output_bytes, wire.len());
    assert_eq!(writer.progress().compressed_blocks, write_limits(plain.len()).blocks);
    assert_eq!(writer.progress().stored_blocks, 0);
    wire
}

/// Verify exact decoded bytes and completion across separately split spans.
fn decode(wire: &[u8], length: usize, input_chunk: usize, output_chunk: usize) -> Vec<u8> {
    let mut encoded = vec![0; wire.len().min(LEGACY_PACKED_MAXIMUM)];
    let mut decoded = vec![0; length.min(LEGACY_BLOCK_BYTES)];
    let mut reader = FrameDecoder::new_legacy(read_limits(length, wire.len()), &mut encoded, &mut decoded);
    let mut plain = Vec::new();
    let mut output = vec![0; output_chunk];
    let mut read = 0;
    let mut end = input_chunk.min(wire.len());
    loop {
        let step = reader.step(&wire[read..end], &mut output, end == wire.len()).unwrap();
        read += step.read;
        plain.extend_from_slice(&output[..step.written]);
        match step.status {
            FrameStatus::Done => break,
            FrameStatus::Output => assert_eq!(step.written, output.len()),
            FrameStatus::Input => {
                assert_eq!(read, end);
                assert!(end < wire.len());
                end = (end + input_chunk).min(wire.len());
            }
        }
    }
    assert_eq!(read, wire.len());
    assert_eq!(reader.progress().decoded_bytes, length);
    assert_eq!(reader.progress().verified_blocks, 0);
    plain
}

#[test]
fn lz4_legacy_handles_empty_literal_and_linux_end() {
    assert_eq!(encode(&[], 1, 1), LEGACY_MAGIC);
    assert!(decode(&LEGACY_MAGIC, 0, 1, 1).is_empty());

    // Distinct byte positions avoid matches. 525 - 15 is precisely two saturated extension bytes.
    let plain: Vec<u8> = (0..525).map(|index| (index ^ (index >> 8)) as u8).collect();
    let wire = encode(&plain, 17, 1);
    assert_eq!(&wire[..12], &[2, 33, 76, 24, 17, 2, 0, 0, 240, 255, 255, 0]);
    assert_eq!(&wire[12..], plain);
    assert_eq!(decode(&wire, plain.len(), 1, 7), plain);
    let mut linux = wire;
    linux.extend_from_slice(&[0; 4]);
    assert_eq!(decode(&linux, plain.len(), 2, 3), plain);
}

#[test]
fn lz4_legacy_checks_exact_boundary_and_budgets() {
    let wire = [2, 33, 76, 24, 2, 0, 0, 0, 16, 97];
    let mut invalid = wire.to_vec();
    invalid.extend_from_slice(&wire[4..]);
    let mut trailing = wire.to_vec();
    trailing.extend_from_slice(&[0, 0, 0, 0, 1]);
    for (input, block_bytes, expected) in [
        (&wire[..3], 1, FrameError::Truncated),
        (&wire[..6], 1, FrameError::Truncated),
        (&wire[..9], 1, FrameError::Truncated),
        (invalid.as_slice(), 1, FrameError::BlockSize),
        (trailing.as_slice(), 1, FrameError::Trailing),
        (&wire[..], 0, FrameError::Budget),
    ] {
        let limits = FrameLimits {
            block_bytes,
            blocks: 2,
            input_bytes: wire.len() + 32,
            ..read_limits(2, input.len())
        };
        let (mut encoded, mut decoded) = ([0; 2], [0; 1]);
        let mut decoder = FrameDecoder::new_legacy(limits, &mut encoded, &mut decoded);
        assert_eq!(decoder.step(input, &mut [0; 2], true), Err(expected));
        assert_eq!(decoder.step(&[], &mut [], true), Err(FrameError::Failed));
    }
}

#[cfg(not(target_family = "wasm"))]
#[test]
#[ignore = "requires an independently installed lz4 CLI"]
fn lz4_legacy_exchanges_frames_with_reference_cli() {
    use std::{
        io::Write,
        process::{Command, Stdio},
        thread,
    };

    fn cli(args: &[&str], input: &[u8]) -> Vec<u8> {
        let executable = std::env::var_os("OPFS_LZ4").unwrap_or_else(|| "lz4".into());
        let mut child = Command::new(executable)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("run reference lz4");
        let mut pipe = child.stdin.take().expect("reference stdin");
        thread::scope(|scope| {
            let send = scope.spawn(move || pipe.write_all(input));
            let output = child.wait_with_output().expect("read reference lz4 output");
            assert!(
                output.status.success(),
                "{}",
                std::string::String::from_utf8_lossy(&output.stderr)
            );
            send.join()
                .expect("reference stdin thread")
                .expect("write reference input");
            output.stdout
        })
    }

    let mut plain = vec![77; LEGACY_BLOCK_BYTES + 17];
    plain[LEGACY_BLOCK_BYTES..].copy_from_slice(b"ending short tail");
    for input in [&plain[..0], &plain[..5], &plain[..]] {
        let rust = encode(input, 65521, 139);
        assert_eq!(cli(&["-q", "-dc"], &rust), input);
        let reference = cli(&["-q", "-l", "-c"], input);
        assert_eq!(decode(&reference, input.len(), 137, 65521), input);
    }
}

#[test]
fn lz4_legacy_crosses_a_full_block_with_borrowed_scratch() {
    let mut plain = vec![77; LEGACY_BLOCK_BYTES + 17];
    plain[LEGACY_BLOCK_BYTES..].copy_from_slice(b"ending short tail");
    let wire = encode(&plain, 65521, 131);
    assert!(wire.len() < plain.len() / 100);
    assert_eq!(decode(&wire, plain.len(), 167, 65521), plain);
}

#[cfg(feature = "alloc")]
#[test]
fn lz4_legacy_owned_buffers_finish_an_empty_and_short_frame() {
    for plain in [b"".as_slice(), b"short legacy payload"] {
        let mut wire = [0; 128];
        let mut writer = FrameEncoder::owned_legacy(write_limits(plain.len())).unwrap();
        let written = writer.step(plain, &mut wire, true).unwrap();
        assert_eq!(written.status, FrameStatus::Done);
        let mut output = [0; 32];
        let mut reader = FrameDecoder::owned_legacy(read_limits(plain.len(), written.written));
        let decoded = reader.step(&wire[..written.written], &mut output, true).unwrap();
        assert_eq!(decoded.status, FrameStatus::Done);
        assert_eq!(&output[..decoded.written], plain);
    }
}

#[cfg(all(feature = "threads", not(target_family = "wasm"), not(miri)))]
#[test]
fn lz4_legacy_threads_match_serial_full_and_literal_blocks() {
    let mut plain = vec![77; 2 * LEGACY_BLOCK_BYTES + 17];
    let mut random = 0x2f7a_c149u32;
    for byte in &mut plain[LEGACY_BLOCK_BYTES..2 * LEGACY_BLOCK_BYTES] {
        random ^= random << 13;
        random ^= random >> 17;
        random ^= random << 5;
        *byte = random as u8;
    }
    let wire = encode(&plain, 65521, 65521);
    for workers in [1, 2, 4] {
        let mut encoded = vec![0; wire.len()];
        let progress = encode_legacy_frame_parallel(&plain, &mut encoded, write_limits(plain.len()), workers).unwrap();
        assert_eq!(progress.output_bytes, wire.len());
        assert_eq!(progress.compressed_blocks, 3);
        assert_eq!(progress.stored_blocks, 0);
        assert_eq!(encoded, wire);
        let mut decoded = vec![0; plain.len()];
        let progress =
            decode_legacy_frame_parallel(&wire, &mut decoded, read_limits(plain.len(), wire.len()), workers).unwrap();
        assert_eq!(progress.blocks, 3);
        assert_eq!(progress.verified_blocks, 0);
        assert_eq!(decoded, plain);
    }
    let mut short = vec![0; wire.len() - 1];
    assert_eq!(
        encode_legacy_frame_parallel(&plain, &mut short, write_limits(plain.len()), 2),
        Err(EncodeError::OutputLimit.into())
    );
    assert_eq!(
        decode_legacy_frame_parallel(&wire, &mut short, read_limits(plain.len(), wire.len()), 2),
        Err(FrameError::Scratch.into())
    );
}
