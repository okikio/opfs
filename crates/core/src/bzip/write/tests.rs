extern crate std;

use super::*;
use std::{vec, vec::Vec};

// Emitted by the portable writer and decompressed byte-for-byte with native bzip2
// and 7-Zip by tests/fixtures/bzip/check-writer.ts.
const RUN: &str = "425a6831314159265359ba1c56450000008400a0000000a00021008293177245385090ba1c5645";
const MULTI: &str = concat!(
    "425a68313141592653593bbe6e90002aaa81003800200021806064104104104204820820821904104104110c50564994d641ae6dbb",
    "40155540400e00080008601819041041041088208208208609041041044314159265359d5adee7e00555501003800200021806064",
    "10410410422082082082132082082082218a0ac9329acb34f9d350000f940801c00100010c03030002482004000490400c0009208",
    "020bb9229c28480568a4d100",
);

fn hex(wire: &str) -> Vec<u8> {
    wire.as_bytes()
        .chunks_exact(2)
        .map(|pair| u8::from_str_radix(core::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

fn write(
    plain: &[u8],
    first: usize,
    refill: usize,
    chunk: usize,
    limits: EncodeLimits,
) -> (Result<EncodeProgress, EncodeError>, Vec<u8>) {
    let mut writer = Writer::new(limits).unwrap();
    let mut consumed = 0;
    let mut end = first;
    let mut packed = Vec::new();
    let mut output = vec![0xa5; chunk];
    loop {
        let step = match writer.step(&plain[consumed..end], &mut output, end == plain.len()) {
            Ok(step) => step,
            Err(error) => return (Err(error), packed),
        };
        consumed += step.read;
        packed.extend_from_slice(&output[..step.written]);
        assert!(output[step.written..].iter().all(|&byte| byte == 0xa5));
        output.fill(0xa5);
        match step.need {
            EncodeNeed::Input => {
                assert_eq!(consumed, end);
                assert!(end < plain.len());
                end = (end + refill).min(plain.len());
            }
            EncodeNeed::Output | EncodeNeed::Yield => {}
            EncodeNeed::Done => {
                assert_eq!(consumed, plain.len());
                return (Ok(writer.progress()), packed);
            }
        }
    }
}

#[test]
fn bzip_writer_outputs_the_complete_empty_member() {
    let mut writer = Writer::new(EncodeLimits::default()).unwrap();
    let mut out = [0; EMPTY_BYTES];
    let step = writer.step(&[], &mut out, true).unwrap();
    assert_eq!(step.need, EncodeNeed::Done);
    assert_eq!(step.written, EMPTY_BYTES);
    assert_eq!(&out, b"BZh1\x17\x72\x45\x38\x50\x90\0\0\0\0");
    assert_eq!(writer.progress().steps, 112);
}

#[test]
fn bzip_writer_matches_reciprocal_bytes_through_every_two_way_input_split() {
    let plain = [65; 260];
    let expected = hex(RUN);
    let exact = EncodeLimits {
        input_bytes: 260,
        decoded_bytes: 260,
        output_bytes: expected.len() as u64,
        blocks: 1,
        steps: 1178,
        ..EncodeLimits::default()
    };
    for first in 0..=plain.len() {
        let (receipt, packed) = write(&plain, first, plain.len(), 1, exact);
        assert_eq!(packed, expected, "split at {first}");
        assert_eq!(
            receipt.unwrap(),
            EncodeProgress {
                input_bytes: 260,
                output_bytes: expected.len() as u64,
                blocks: 1,
                steps: 1178,
            }
        );
    }
}

#[test]
fn bzip_writer_keeps_bit_continuity_across_four_independent_packets() {
    let plain = b"abc".repeat(70_000);
    let expected = hex(MULTI);
    let (receipt, packed) = write(&plain, 0, 8191, 7, EncodeLimits::default());
    assert_eq!(packed, expected);
    assert_eq!(
        receipt.unwrap(),
        EncodeProgress {
            input_bytes: 210_000,
            output_bytes: expected.len() as u64,
            blocks: 4,
            steps: 11_458_796,
        }
    );
}

#[test]
fn bzip_writer_refuses_short_workspace_and_changed_final_input() {
    let mut writer = Writer::new(EncodeLimits {
        memory_bytes: size_of::<Writer>() + PACKET_BYTES,
        ..EncodeLimits::default()
    })
    .unwrap();
    let mut out = [0xa5; 40];
    assert_eq!(writer.step(b"A", &mut out, true), Err(EncodeError::Budget));
    assert_eq!(out, [0xa5; 40]);
    assert_eq!(writer.progress(), EncodeProgress::default());
    assert_eq!(writer.step(&[], &mut out, true), Err(EncodeError::Failed));

    let mut writer = Writer::new(EncodeLimits::default()).unwrap();
    let step = writer.step(b"A", &mut [], true).unwrap();
    assert_eq!(step.need, EncodeNeed::Output);
    assert_eq!(step.read, 1);
    assert_eq!(writer.step(&[], &mut out, false), Err(EncodeError::FinalInput));
    assert_eq!(writer.step(&[], &mut out, true), Err(EncodeError::Failed));
}

#[test]
fn bzip_writer_keeps_input_output_step_and_block_limits_independent() {
    let plain = [65; 260];
    let defaults = EncodeLimits::default();
    for limits in [
        EncodeLimits {
            input_bytes: 259,
            ..defaults
        },
        EncodeLimits {
            decoded_bytes: 259,
            ..defaults
        },
        EncodeLimits {
            steps: 1177,
            ..defaults
        },
        EncodeLimits { blocks: 0, ..defaults },
        EncodeLimits {
            output_bytes: 38,
            ..defaults
        },
    ] {
        let (receipt, packed) = write(&plain, plain.len(), 1, 5, limits);
        assert_eq!(receipt, Err(EncodeError::Budget), "{limits:?}");
        assert!(hex(RUN).starts_with(&packed));
    }
}

/// The external fixture harness consumes these complete Rust packets and checks
/// them against independently authored plaintext and the portable writer.
#[test]
#[ignore = "exports packets for tests/fixtures/bzip/check-writer.ts --rust"]
fn bzip_writer_interop_payloads() {
    use std::{fmt::Write, string::String};

    let mut state = 50519u32;
    let noise: Vec<u8> = (0..210_000)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect();
    let runs: Vec<u8> = (0..=65_536).map(|index| (index >> 2) as u8).collect();
    for (name, plain) in [
        ("empty", Vec::new()),
        ("run", vec![65; 260]),
        ("periodic", b"abc".repeat(70_000)),
        ("noise", noise),
        ("largest-raw-block-run-expansion", runs),
    ] {
        let (receipt, bytes) = write(&plain, 0, 8191, 2047, EncodeLimits::default());
        let receipt = receipt.unwrap();
        let mut hex = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            write!(hex, "{byte:02x}").unwrap();
        }
        std::println!("BZIP_WRITE {name} {} {} {hex}", receipt.steps, receipt.blocks);
    }
}
